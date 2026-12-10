import { describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { registerPluginLocales, type CommandContext } from '../../sdk';
import { createTestContext } from '../../sdk/testing';
import { executeStatus } from '../commands/status';
import type { EnforcerConfig } from '../manifest';
import en from '../locales/en.json';

const enforcerT = registerPluginLocales('enforcer', { en });

function defaultConfig(overrides: Partial<EnforcerConfig> = {}): EnforcerConfig {
  return {
    ledgerChannelId: 'ledger-1',
    ledgerVisibility: 'staff',
    flagChannelId: 'flag-1',
    muteRoleId: 'muted-1',
    captureContext: true,
    contextBefore: 5,
    contextAfter: 3,
    excerptMaxChars: 300,
    autoFlagEnabled: true,
    exemptStaff: true,
    aiAssist: false,
    dmOnAction: true,
    defaultTimeoutMinutes: 60,
    defaultMuteMinutes: null,
    requireReasonOn: ['kick', 'ban'],
    allowedDecisions: ['warn', 'timeout', 'mute', 'kick', 'ban', 'dismiss'],
    banDeleteMessageSeconds: 0,
    ...overrides,
  };
}

/** How a fake manager answers for one id: in cache, fetched on a miss, or a fetch error. */
type Lookup = 'cached' | 'fetched' | 'empty' | { code: number } | Error;

function fakeManager(lookups: Record<string, Lookup>) {
  const cache = new Set(
    Object.entries(lookups)
      .filter(([, v]) => v === 'cached')
      .map(([id]) => id),
  );
  const fetch = vi.fn(async (id: string) => {
    const l = lookups[id];
    if (l === 'fetched') return { id };
    if (l instanceof Error) throw l;
    if (l && typeof l === 'object') throw Object.assign(new Error('Discord API error'), { code: l.code });
    return null;
  });
  return { cache: { has: (id: string) => cache.has(id) }, fetch };
}

interface StatusOpts {
  config?: Partial<EnforcerConfig>;
  roles?: Record<string, Lookup>;
  channels?: Record<string, Lookup>;
}

function buildContext(opts: StatusOpts = {}) {
  const roles = fakeManager(opts.roles ?? { 'muted-1': 'cached' });
  const channels = fakeManager(opts.channels ?? { 'ledger-1': 'cached', 'flag-1': 'cached' });
  const replies: { embeds?: EmbedBuilder[] }[] = [];
  const interaction = {
    user: { id: 'helper-1' },
    guild: { id: 'g1', roles, channels },
    reply: vi.fn(async (payload: { embeds?: EmbedBuilder[] }) => {
      replies.push(payload);
    }),
  };
  const cfg = defaultConfig(opts.config);
  const { ctx } = createTestContext({ config: cfg });
  const prisma = ctx.prisma as unknown as Record<string, unknown>;
  prisma.enforcerPolicy = { count: vi.fn(async () => 0) };
  prisma.enforcerRecord = { count: vi.fn(async () => 0) };
  const c: CommandContext = {
    interaction: interaction as unknown as ChatInputCommandInteraction<'cached'>,
    ctx,
    guildId: 'g1',
    staffLevel: 'admin',
    locale: 'en-US' as never,
    t: enforcerT,
    config: async <T>() => cfg as T,
  };
  return { c, replies, roles, channels };
}

async function statusLines(opts: StatusOpts = {}) {
  const built = buildContext(opts);
  await executeStatus(built.c);
  const text = built.replies[0]?.embeds?.[0]?.data.description ?? '';
  const line = (label: string) => text.split('\n').find((l) => l.includes(`${label}:`)) ?? '';
  return {
    ...built,
    mute: line('Mute role'),
    ledger: line('Ledger channel'),
    flag: line('Flag-queue channel'),
  };
}

describe('/enforcer status — mute role and channel lines', () => {
  it('shows mentions when the role and channels are in the cache, without fetching', async () => {
    const { mute, ledger, flag, roles, channels } = await statusLines();
    expect(mute).toContain('<@&muted-1>');
    expect(ledger).toContain('<#ledger-1> (staff)');
    expect(flag).toContain('<#flag-1>');
    expect(roles.fetch).not.toHaveBeenCalled();
    expect(channels.fetch).not.toHaveBeenCalled();
  });

  it('does not treat a cache miss as deleted when a fetch finds the role and channels', async () => {
    const { mute, ledger, flag, roles } = await statusLines({
      roles: { 'muted-1': 'fetched' },
      channels: { 'ledger-1': 'fetched', 'flag-1': 'fetched' },
    });
    expect(roles.fetch).toHaveBeenCalledWith('muted-1');
    expect(mute).toContain('<@&muted-1>');
    expect(ledger).toContain('<#ledger-1>');
    expect(flag).toContain('<#flag-1>');
  });

  it('reports an unknown mute role as no longer existing, with no raw mention', async () => {
    const { mute } = await statusLines({ roles: { 'muted-1': { code: 10011 } } });
    expect(mute).toContain('no longer exists');
    expect(mute).not.toContain('<@&');
  });

  it('reports unknown channels as no longer existing, with no raw mention', async () => {
    const { ledger, flag } = await statusLines({
      channels: { 'ledger-1': { code: 10003 }, 'flag-1': { code: 10003 } },
    });
    expect(ledger).toContain('no longer exists');
    expect(ledger).not.toContain('<#');
    expect(flag).toContain('no longer exists');
    expect(flag).not.toContain('<#');
  });

  it('keeps the stored mention when the fetch fails for another reason', async () => {
    const { mute, ledger, flag } = await statusLines({
      roles: { 'muted-1': { code: 50013 } },
      channels: { 'ledger-1': new Error('network down'), 'flag-1': { code: 50001 } },
    });
    expect(mute).toContain('<@&muted-1>');
    expect(ledger).toContain('<#ledger-1>');
    expect(flag).toContain('<#flag-1>');
    expect(`${mute}${ledger}${flag}`).not.toContain('no longer exists');
  });

  it('keeps the stored mention when a fetch returns nothing without throwing', async () => {
    const { mute, ledger, flag } = await statusLines({
      roles: { 'muted-1': 'empty' },
      channels: { 'ledger-1': 'empty', 'flag-1': 'empty' },
    });
    expect(mute).toContain('<@&muted-1>');
    expect(ledger).toContain('<#ledger-1>');
    expect(flag).toContain('<#flag-1>');
    expect(`${mute}${ledger}${flag}`).not.toContain('no longer exists');
  });

  it('shows "Not set — run /enforcer setup" when nothing is configured, without any lookups', async () => {
    const { mute, ledger, flag, roles, channels } = await statusLines({
      config: { muteRoleId: null, ledgerChannelId: null, flagChannelId: null },
    });
    for (const line of [mute, ledger, flag]) expect(line).toContain('Not set — run `/enforcer setup`');
    expect(roles.fetch).not.toHaveBeenCalled();
    expect(channels.fetch).not.toHaveBeenCalled();
  });
});
