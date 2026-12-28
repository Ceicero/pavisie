import { describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { AppError } from '@pavisie/core';
import { createTestContext } from '../../sdk/testing';
import type { CommandContext } from '../../sdk';
import { command as statsChannelCommand } from '../commands/statschannel';
import { configSchema } from '../manifest';
import en from '../locales/en.json';

const STALE_CACHE_MESSAGE = 'Your change was saved, but it may take up to 5 minutes to take effect.';

function staleCacheError(): AppError {
  return new AppError('config_cache_stale', STALE_CACHE_MESSAGE, { status: 503, expose: true });
}

/** Looks a dotted key up in the plugin's real `en.json` with `{var}` interpolation (same stand-in as ai/__tests__/mod-assist.test.ts). */
function realT(key: string, vars?: Record<string, string | number>): string {
  const parts = key.split('.');
  let node: unknown = en;
  for (const part of parts) {
    if (node && typeof node === 'object' && part in (node as Record<string, unknown>)) {
      node = (node as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  if (typeof node !== 'string') return key;
  let out = node;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.replaceAll(`{${k}}`, String(v));
    }
  }
  return out;
}

interface FakeOptions {
  sub: string;
  template?: string;
  channelId?: string;
  kind?: string | null;
  minutes?: number;
  setConfigError?: unknown;
}

function buildCommandContext(opts: FakeOptions, statsChannels: { channelId: string; template: string }[]) {
  const replies: { embeds?: EmbedBuilder[]; ephemeral?: boolean }[] = [];
  const createdChannels: unknown[] = [];
  const setConfigCalls: unknown[] = [];
  const deleted = vi.fn(async () => undefined);
  const targetChannel = opts.channelId ? { id: opts.channelId } : null;

  const guild = {
    id: 'guild-1',
    memberCount: 10,
    members: { cache: { filter: () => ({ size: 1 }), size: 10 }, me: { id: 'bot-1' } },
    premiumSubscriptionCount: 0,
    roles: { cache: { size: 2 }, everyone: { id: 'guild-1' } },
    channels: {
      cache: {
        size: 3,
        get: (id: string) => (targetChannel && id === targetChannel.id ? targetChannel : undefined),
      },
      create: vi.fn(async (payload: unknown) => {
        createdChannels.push(payload);
        return { id: 'new-channel', name: 'x', delete: deleted };
      }),
    },
  };

  const interaction = {
    user: { id: 'admin-1' },
    guild,
    options: {
      getSubcommand: () => opts.sub,
      getString: (name: string) => {
        if (name === 'template') return opts.template ?? null;
        if (name === 'kind') return opts.kind ?? null;
        return null;
      },
      getChannel: (name: string) => (name === 'channel' ? targetChannel : null),
      getInteger: (name: string) => (name === 'minutes' ? (opts.minutes ?? null) : null),
    },
    reply: vi.fn(async (payload: { embeds?: EmbedBuilder[]; ephemeral?: boolean }) => {
      replies.push(payload);
    }),
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
  };

  const cfg = configSchema.parse({ statsChannels });
  const { ctx } = createTestContext({
    config: cfg,
    overrides: {
      setConfig: async <T>(_guildId: string, patch: Partial<T>) => {
        setConfigCalls.push(patch);
        if (opts.setConfigError) throw opts.setConfigError;
        return { ...cfg, ...patch } as T;
      },
    },
  });

  const c: CommandContext = {
    interaction: interaction as unknown as ChatInputCommandInteraction<'cached'>,
    ctx,
    guildId: 'guild-1',
    staffLevel: 'admin',
    locale: 'en-US' as never,
    t: realT,
    config: async <T>() => cfg as T,
  };

  return { c, replies, createdChannels, setConfigCalls, deleted };
}

function firstReplyText(replies: { embeds?: EmbedBuilder[] }[]): string {
  return replies[0]?.embeds?.[0]?.data.description ?? '';
}

describe('/statschannel', () => {
  it('rejects {online} with the Presence-intent explanation and creates nothing', async () => {
    const { c, replies, createdChannels } = buildCommandContext(
      { sub: 'create', template: 'Online: {online}' },
      [],
    );
    await statsChannelCommand.execute(c);
    expect(createdChannels).toHaveLength(0);
    expect(firstReplyText(replies)).toContain('Presence privileged intent');
    expect(replies[0]?.ephemeral).toBe(true);
  });

  it('rejects unknown tokens naming them', async () => {
    const { c, replies, createdChannels } = buildCommandContext(
      { sub: 'create', template: 'Members: {memebrs}' },
      [],
    );
    await statsChannelCommand.execute(c);
    expect(createdChannels).toHaveLength(0);
    expect(firstReplyText(replies)).toContain('{memebrs}');
    expect(firstReplyText(replies)).toContain('{members}');
  });

  it('refuses an 11th entry with the limit error', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({
      channelId: `c${i}`,
      template: 'Members: {members}',
    }));
    const { c, replies, createdChannels } = buildCommandContext(
      { sub: 'create', template: 'Bots: {bots}' },
      ten,
    );
    await statsChannelCommand.execute(c);
    expect(createdChannels).toHaveLength(0);
    expect(firstReplyText(replies)).toContain(realT('statschannel.limit', { max: 10 }));
  });

  it('creates a locked voice channel named from the rendered template and stores it in config', async () => {
    const { c, replies, createdChannels, setConfigCalls } = buildCommandContext(
      { sub: 'create', template: 'Members: {members}' },
      [],
    );
    await statsChannelCommand.execute(c);
    expect(createdChannels).toHaveLength(1);
    const payload = createdChannels[0] as { name: string; type: number; permissionOverwrites: unknown[] };
    expect(payload.name).toBe('Members: 10');
    expect(payload.type).toBe(2); // GuildVoice
    expect(payload.permissionOverwrites).toHaveLength(1);
    expect(setConfigCalls[0]).toEqual({
      statsChannels: [{ channelId: 'new-channel', template: 'Members: {members}' }],
    });
    expect(firstReplyText(replies)).toContain('<#new-channel>');
  });

  it('remove only touches config (never deletes the channel)', async () => {
    const { c, replies, setConfigCalls } = buildCommandContext({ sub: 'remove', channelId: 'c1' }, [
      { channelId: 'c1', template: 'Members: {members}' },
    ]);
    await statsChannelCommand.execute(c);
    expect(setConfigCalls[0]).toEqual({ statsChannels: [] });
    expect(firstReplyText(replies)).toContain('was not deleted');
  });

  it('is admin-only and requires Manage Channels from the bot', () => {
    expect(statsChannelCommand.requirement?.staffLevel).toBe('admin');
    expect(statsChannelCommand.requirement?.botPermissions).toHaveLength(1);
    expect(statsChannelCommand.data.name).toBe('statschannel');
  });

  it('keeps a newly created stats channel when the save succeeds but cache invalidation fails', async () => {
    const { c, replies, deleted } = buildCommandContext(
      { sub: 'create', template: 'Members: {members}', setConfigError: staleCacheError() },
      [],
    );
    await statsChannelCommand.execute(c);
    expect(deleted).not.toHaveBeenCalled();
    expect(replies[0]?.embeds?.[0]?.data.color).toBe(0x22c55e);
    expect(firstReplyText(replies)).toContain('<#new-channel>');
    expect(firstReplyText(replies)).toContain(STALE_CACHE_MESSAGE);
    expect(firstReplyText(replies)).not.toContain(realT('statschannel.saveFailed'));
  });

  it('rolls back a newly created stats channel when saving config fails for a real error', async () => {
    const { c, replies, deleted } = buildCommandContext(
      { sub: 'create', template: 'Members: {members}', setConfigError: new Error('db down') },
      [],
    );
    await statsChannelCommand.execute(c);
    expect(deleted).toHaveBeenCalledTimes(1);
    expect(firstReplyText(replies)).toContain(realT('statschannel.saveFailed'));
  });

  it('reports a stale cache after adding a stats channel instead of a save failure', async () => {
    const { c, replies } = buildCommandContext(
      {
        sub: 'add',
        channelId: 'ch-add',
        template: 'Members: {members}',
        setConfigError: staleCacheError(),
      },
      [],
    );
    await statsChannelCommand.execute(c);
    expect(replies[0]?.embeds?.[0]?.data.color).toBe(0x22c55e);
    expect(firstReplyText(replies)).toContain(
      realT('statschannel.added', { channel: '<#ch-add>', name: 'Members: 10' }),
    );
    expect(firstReplyText(replies)).toContain(STALE_CACHE_MESSAGE);
    expect(firstReplyText(replies)).not.toContain(realT('statschannel.configFailed'));
  });

  it('reports a stale cache after removing a stats channel instead of a save failure', async () => {
    const { c, replies } = buildCommandContext(
      { sub: 'remove', channelId: 'c1', setConfigError: staleCacheError() },
      [{ channelId: 'c1', template: 'Members: {members}' }],
    );
    await statsChannelCommand.execute(c);
    expect(replies[0]?.embeds?.[0]?.data.color).toBe(0x22c55e);
    expect(firstReplyText(replies)).toContain(realT('statschannel.removed', { channel: '<#c1>' }));
    expect(firstReplyText(replies)).toContain(STALE_CACHE_MESSAGE);
    expect(firstReplyText(replies)).not.toContain(realT('statschannel.configFailed'));
  });

  it('reports a stale cache after setting the refresh interval instead of a save failure', async () => {
    const { c, replies } = buildCommandContext(
      { sub: 'interval', minutes: 30, setConfigError: staleCacheError() },
      [],
    );
    await statsChannelCommand.execute(c);
    expect(replies[0]?.embeds?.[0]?.data.color).toBe(0x22c55e);
    expect(firstReplyText(replies)).toContain(realT('statschannel.intervalSet', { minutes: 30 }));
    expect(firstReplyText(replies)).toContain(STALE_CACHE_MESSAGE);
    expect(firstReplyText(replies)).not.toContain(realT('statschannel.configFailed'));
  });

  it('still reports configFailed when saveConfig hits a real error', async () => {
    const { c, replies } = buildCommandContext(
      { sub: 'remove', channelId: 'c1', setConfigError: new Error('db down') },
      [{ channelId: 'c1', template: 'Members: {members}' }],
    );
    await statsChannelCommand.execute(c);
    expect(firstReplyText(replies)).toContain(realT('statschannel.configFailed'));
    expect(firstReplyText(replies)).not.toContain(realT('statschannel.removed', { channel: '<#c1>' }));
  });
});
