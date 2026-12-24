import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApplicationCommandOptionType,
  type ChatInputCommandInteraction,
  type EmbedBuilder,
} from 'discord.js';
import RedisMock from 'ioredis-mock';
import type Redis from 'ioredis';
import { PermissionError, redisKey, t as coreT } from '@pavisie/core';
import type { StaffLevel } from '@pavisie/types';
import { createTestContext, type TestContextOverrides } from '../../sdk/testing';
import type { CommandContext } from '../../sdk';
import { command as tagCommand } from '../commands/tag';
import { configSchema } from '../manifest';
import en from '../locales/en.json';

/** Looks a dotted key up in the plugin's real `en.json` with `{var}` interpolation (same stand-in used by
 * community/__tests__/statschannel-command.test.ts and ai/__tests__/mod-assist.test.ts). */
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

const GUILD_ID = 'guild-1';

const tagRow = {
  id: 'tag1',
  guildId: GUILD_ID,
  name: 'rules',
  content: 'Read the rules',
  embed: null,
  triggerMode: 'NONE',
  trigger: null as string | null,
  triggerChannelIds: [] as string[],
  staffOnly: false,
  uses: 0,
  createdBy: 'staff1',
  updatedBy: null as string | null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

interface TriggerOptions {
  mode: string;
  phrase?: string | null;
  channelId?: string | null;
}

function buildTriggerContext(tag: typeof tagRow, opts: TriggerOptions, overrides: TestContextOverrides = {}) {
  const replies: { embeds?: EmbedBuilder[]; ephemeral?: boolean }[] = [];
  const updates: unknown[] = [];

  const interaction = {
    user: { id: 'admin-1' },
    guild: { id: GUILD_ID },
    options: {
      getSubcommand: () => 'trigger',
      getString: (name: string, _required?: boolean) => {
        if (name === 'name') return tag.name;
        if (name === 'mode') return opts.mode;
        if (name === 'phrase') return opts.phrase ?? null;
        return null;
      },
      getChannel: (name: string) => (name === 'channel' && opts.channelId ? { id: opts.channelId } : null),
    },
    reply: vi.fn(async (payload: { embeds?: EmbedBuilder[]; ephemeral?: boolean }) => {
      replies.push(payload);
    }),
  };

  const cfg = configSchema.parse({ tags: { enabled: true, triggersEnabled: true } });
  const { ctx } = createTestContext({
    config: cfg,
    ...overrides,
    prismaOverrides: {
      tag: {
        findUnique: async () => tag,
        update: async (args: unknown) => {
          updates.push(args);
          return { ...tag };
        },
      },
      ...overrides.prismaOverrides,
    },
  });

  const c: CommandContext = {
    interaction: interaction as unknown as ChatInputCommandInteraction<'cached'>,
    ctx,
    guildId: GUILD_ID,
    staffLevel: 'admin',
    locale: 'en-US' as never,
    t: realT,
    config: async <T>() => cfg as T,
  };

  return { c, replies, updates };
}

function firstReplyText(replies: { embeds?: EmbedBuilder[] }[]): string {
  return replies[0]?.embeds?.[0]?.data.description ?? '';
}

/** Plugin bundle first, then core — the same fallback `registerPluginLocales` uses for `c.t`. */
function commandT(key: string, vars?: Record<string, string | number>): string {
  const viaPlugin = realT(key, vars);
  if (viaPlugin !== key) return viaPlugin;
  return coreT(key, vars);
}

function showCooldownKey(guildId: string, userId: string): string {
  return redisKey('cooldown', `tag-show:${guildId}:${userId}`);
}

interface ShowReply {
  content?: string;
  embeds?: EmbedBuilder[];
  ephemeral?: boolean;
}

function buildShowContext(opts: {
  guildId?: string;
  userId?: string;
  staffLevel?: StaffLevel;
  /** `null` looks the tag up as missing. Defaults to the public `rules` tag. */
  tag?: typeof tagRow | null;
  tagsEnabled?: boolean;
  redis?: Redis;
  /** `/tag show` `args` option. `undefined` means the option was omitted. */
  args?: string | null;
}) {
  const guildId = opts.guildId ?? GUILD_ID;
  const userId = opts.userId ?? 'member-1';
  const replies: ShowReply[] = [];
  const updates: unknown[] = [];
  const audits: unknown[] = [];
  const tag = opts.tag === undefined ? { ...tagRow, guildId } : opts.tag;
  const cfg = configSchema.parse({ tags: { enabled: opts.tagsEnabled ?? true, triggersEnabled: true } });

  const interaction = {
    user: { id: userId, username: 'ada', tag: 'ada' },
    guild: { id: guildId, name: 'Test', memberCount: 3 },
    replied: false,
    deferred: false,
    options: {
      getSubcommand: () => 'show',
      getString: (name: string, required?: boolean) => {
        if (name === 'name') return tag?.name ?? 'rules';
        if (name === 'args') return opts.args === undefined ? null : opts.args;
        if (required) throw new Error(`missing string ${name}`);
        return null;
      },
      getBoolean: () => null,
    },
    reply: vi.fn(async (payload: ShowReply) => {
      replies.push(payload);
    }),
  };

  const { ctx } = createTestContext({
    config: cfg,
    prismaOverrides: {
      tag: {
        findUnique: async () => tag,
        update: async (args: unknown) => {
          updates.push(args);
          return { ...(tag ?? tagRow), guildId };
        },
      },
    },
    overrides: {
      ...(opts.redis ? { redis: opts.redis } : {}),
      audit: async (entry) => {
        audits.push(entry);
      },
    },
  });

  const c: CommandContext = {
    interaction: interaction as unknown as ChatInputCommandInteraction<'cached'>,
    ctx,
    guildId,
    staffLevel: opts.staffLevel ?? 'member',
    locale: 'en-US' as never,
    t: commandT,
    config: async <T>() => cfg as T,
  };

  return { c, replies, updates, audits, redis: ctx.redis };
}

function expectTagPosted(replies: ShowReply[], updates: unknown[]): void {
  expect(replies).toHaveLength(1);
  expect(replies[0]?.content).toBe('Read the rules');
  expect(replies[0]?.ephemeral).toBe(false);
  expect(updates).toEqual([{ where: { id: 'tag1' }, data: { uses: { increment: 1 } } }]);
}

function expectCooldownBlocked(replies: ShowReply[], updates: unknown[], audits: unknown[]): void {
  expect(replies).toHaveLength(1);
  expect(replies[0]?.ephemeral).toBe(true);
  expect(replies[0]?.content).toBeUndefined();
  expect(updates).toHaveLength(0);
  expect(audits).toHaveLength(0);
  const description = firstReplyText(replies);
  const seconds = Number(/Try again in (\d+)s/.exec(description)?.[1]);
  expect(description).toBe(`❌ ${coreT('errors.cooldown', { seconds })}`);
  expect(description).not.toContain('Read the rules');
}

describe('/tag trigger — staff-only guard', () => {
  it('refuses to set a trigger on a staff-only tag, with a localized error, and never writes', async () => {
    const staffOnlyTag = { ...tagRow, staffOnly: true };
    const { c, replies, updates } = buildTriggerContext(staffOnlyTag, {
      mode: 'CONTAINS',
      phrase: 'how do i verify',
    });

    await tagCommand.execute(c);

    expect(updates).toHaveLength(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(firstReplyText(replies)).toContain(realT('tag.staffOnlyNoTrigger', { name: 'rules' }));
  });

  it('still allows clearing a trigger (mode: NONE) on a staff-only tag', async () => {
    const staffOnlyTag = { ...tagRow, staffOnly: true, triggerMode: 'CONTAINS', trigger: 'old' };
    const { c, replies, updates } = buildTriggerContext(staffOnlyTag, { mode: 'NONE' });

    await tagCommand.execute(c);

    expect(updates).toHaveLength(1);
    expect(firstReplyText(replies)).toContain(realT('tag.triggerCleared', { name: 'rules' }));
  });

  it('sets a trigger normally on a tag that is not staff-only', async () => {
    const { c, replies, updates } = buildTriggerContext(tagRow, {
      mode: 'CONTAINS',
      phrase: 'how do i verify',
    });

    await tagCommand.execute(c);

    expect(updates).toHaveLength(1);
    expect((updates[0] as { data: { triggerMode: string } }).data.triggerMode).toBe('CONTAINS');
    expect(replies[0]?.ephemeral).toBe(true);
  });
});

describe('/tag show — per-user cooldown', () => {
  // ioredis-mock shares one in-memory dataset across instances, so each case starts from an empty store.
  beforeEach(async () => {
    await new RedisMock().flushall();
  });

  it('posts the first show and blocks a second by the same user in the same guild', async () => {
    const first = buildShowContext({ userId: 'member-repeat', guildId: GUILD_ID });
    await tagCommand.execute(first.c);
    expectTagPosted(first.replies, first.updates);
    expect(await first.redis.exists(showCooldownKey(GUILD_ID, 'member-repeat'))).toBe(1);

    const second = buildShowContext({
      userId: 'member-repeat',
      guildId: GUILD_ID,
      redis: first.redis,
    });
    await tagCommand.execute(second.c);
    expectCooldownBlocked(second.replies, second.updates, second.audits);
  });

  it('does not block a different user in the same guild', async () => {
    const first = buildShowContext({ userId: 'member-a', guildId: GUILD_ID });
    await tagCommand.execute(first.c);
    const other = buildShowContext({ userId: 'member-b', guildId: GUILD_ID, redis: first.redis });
    await tagCommand.execute(other.c);

    expectTagPosted(first.replies, first.updates);
    expectTagPosted(other.replies, other.updates);
  });

  it('does not block the same user in a different guild', async () => {
    const first = buildShowContext({ userId: 'member-guild', guildId: 'guild-a' });
    await tagCommand.execute(first.c);
    const otherGuild = buildShowContext({
      userId: 'member-guild',
      guildId: 'guild-b',
      redis: first.redis,
    });
    await tagCommand.execute(otherGuild.c);

    expectTagPosted(first.replies, first.updates);
    expectTagPosted(otherGuild.replies, otherGuild.updates);
    expect(await first.redis.exists(showCooldownKey('guild-a', 'member-guild'))).toBe(1);
    expect(await first.redis.exists(showCooldownKey('guild-b', 'member-guild'))).toBe(1);
  });

  it.each(['helper', 'moderator', 'admin', 'owner'] as const)(
    'does not apply the cooldown to %s staff',
    async (staffLevel) => {
      const userId = `staff-${staffLevel}`;
      const first = buildShowContext({ userId, staffLevel });
      await tagCommand.execute(first.c);
      const second = buildShowContext({ userId, staffLevel, redis: first.redis });
      await tagCommand.execute(second.c);

      expectTagPosted(first.replies, first.updates);
      expectTagPosted(second.replies, second.updates);
      expect(await first.redis.exists(showCooldownKey(GUILD_ID, userId))).toBe(0);
    },
  );

  it('does not consume the cooldown when the tag does not exist', async () => {
    const userId = 'member-missing';
    const missing = buildShowContext({ userId, tag: null });
    await tagCommand.execute(missing.c);

    expect(missing.replies).toHaveLength(1);
    expect(missing.replies[0]?.ephemeral).toBe(true);
    expect(firstReplyText(missing.replies)).toContain(realT('tag.notFound', { name: 'rules' }));
    expect(missing.updates).toHaveLength(0);
    expect(missing.audits).toHaveLength(0);
    expect(await missing.redis.exists(showCooldownKey(GUILD_ID, userId))).toBe(0);

    const found = buildShowContext({ userId, redis: missing.redis });
    await tagCommand.execute(found.c);
    expectTagPosted(found.replies, found.updates);
  });

  it('does not consume the cooldown when tags are disabled', async () => {
    const userId = 'member-disabled';
    const disabled = buildShowContext({ userId, tagsEnabled: false });
    await tagCommand.execute(disabled.c);

    expect(disabled.replies).toHaveLength(1);
    expect(disabled.replies[0]?.ephemeral).toBe(true);
    expect(firstReplyText(disabled.replies)).toContain(realT('tag.disabled'));
    expect(disabled.updates).toHaveLength(0);
    expect(await disabled.redis.exists(showCooldownKey(GUILD_ID, userId))).toBe(0);

    const enabled = buildShowContext({ userId, redis: disabled.redis });
    await tagCommand.execute(enabled.c);
    expectTagPosted(enabled.replies, enabled.updates);
  });
});

describe('/tag show — {args} substitution', () => {
  beforeEach(async () => {
    await new RedisMock().flushall();
  });

  it('registers an optional args string option capped at 500 characters', () => {
    const json = tagCommand.data.toJSON();
    const options = 'options' in json ? json.options : undefined;
    const show = options?.find((option) => option.name === 'show');
    const args =
      show && 'options' in show ? show.options?.find((option) => option.name === 'args') : undefined;
    expect(args).toMatchObject({
      type: ApplicationCommandOptionType.String,
      required: false,
      max_length: 500,
    });
  });

  it('passes the args option through to rendering', async () => {
    const echoTag = { ...tagRow, name: 'echo', content: 'said {args}' };
    const shown = buildShowContext({ userId: 'member-args', tag: echoTag, args: 'hello there' });
    await tagCommand.execute(shown.c);

    expect(shown.replies).toHaveLength(1);
    expect(shown.replies[0]?.content).toBe('said hello there');
    expect(shown.replies[0]?.ephemeral).toBe(false);
    expect(shown.updates).toEqual([{ where: { id: 'tag1' }, data: { uses: { increment: 1 } } }]);
  });

  it('replies ephemerally when an {args}-only tag renders empty and does not increment uses', async () => {
    const emptyTag = { ...tagRow, name: 'echo', content: '{args}', embed: null };
    const shown = buildShowContext({ userId: 'member-empty-args', tag: emptyTag });
    await tagCommand.execute(shown.c);

    expect(shown.replies).toHaveLength(1);
    expect(shown.replies[0]?.ephemeral).toBe(true);
    expect(shown.replies[0]?.content).toBeUndefined();
    expect(shown.replies[0]?.embeds?.[0]?.data.description).toContain(realT('tag.emptyRendered'));
    expect(shown.updates).toHaveLength(0);
  });
});

describe('/tag show — random variants', () => {
  beforeEach(async () => {
    await new RedisMock().flushall();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('posts the selected random variant without the ||| delimiter', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.9);
    try {
      const multiTag = { ...tagRow, name: 'greet', content: 'hello there|||welcome back' };
      const shown = buildShowContext({ userId: 'member-random', tag: multiTag });
      await tagCommand.execute(shown.c);

      expect(shown.replies).toHaveLength(1);
      expect(shown.replies[0]?.content).toBe('welcome back');
      expect(shown.replies[0]?.content).not.toContain('|||');
      expect(shown.replies[0]?.ephemeral).toBe(false);
      expect(shown.updates).toEqual([{ where: { id: 'tag1' }, data: { uses: { increment: 1 } } }]);
    } finally {
      randomSpy.mockRestore();
    }
  });
});

interface CooldownSetCall {
  guildId: string;
  patch: unknown;
  actor: { id: string; source: 'bot' | 'dashboard' | 'system' };
}

function buildCooldownContext(opts: { seconds?: number | null; staffLevel?: StaffLevel } = {}) {
  const replies: { embeds?: EmbedBuilder[]; ephemeral?: boolean }[] = [];
  const setConfigCalls: CooldownSetCall[] = [];
  const cfg = configSchema.parse({
    tags: { enabled: true, triggersEnabled: true, maxTags: 40, triggerCooldownSeconds: 20 },
  });

  const interaction = {
    user: { id: 'admin-1' },
    guild: { id: GUILD_ID },
    options: {
      getSubcommand: () => 'cooldown',
      getInteger: (name: string, required?: boolean) => {
        if (name !== 'seconds') {
          if (required) throw new Error(`missing integer ${name}`);
          return null;
        }
        if (opts.seconds === undefined) {
          if (required) throw new Error('missing integer seconds');
          return null;
        }
        return opts.seconds;
      },
    },
    reply: vi.fn(async (payload: { embeds?: EmbedBuilder[]; ephemeral?: boolean }) => {
      replies.push(payload);
    }),
  };

  const { ctx } = createTestContext({
    config: cfg,
    overrides: {
      setConfig: async <T>(
        guildId: string,
        patch: Partial<T>,
        actor: { id: string; source: 'bot' | 'dashboard' | 'system' },
      ) => {
        setConfigCalls.push({ guildId, patch, actor });
        return { ...cfg, ...patch } as T;
      },
    },
  });

  const c: CommandContext = {
    interaction: interaction as unknown as ChatInputCommandInteraction<'cached'>,
    ctx,
    guildId: GUILD_ID,
    staffLevel: opts.staffLevel ?? 'admin',
    locale: 'en-US' as never,
    t: realT,
    config: async <T>() => cfg as T,
  };

  return { c, replies, setConfigCalls, cfg };
}

describe('/tag cooldown', () => {
  it('registers a required seconds option from 1 to 3600', () => {
    const json = tagCommand.data.toJSON();
    const options = 'options' in json ? json.options : undefined;
    const cooldown = options?.find((option) => option.name === 'cooldown');
    expect(cooldown?.type).toBe(ApplicationCommandOptionType.Subcommand);
    const seconds =
      cooldown && 'options' in cooldown
        ? cooldown.options?.find((option) => option.name === 'seconds')
        : undefined;
    expect(seconds).toMatchObject({
      type: ApplicationCommandOptionType.Integer,
      required: true,
      min_value: 1,
      max_value: 3600,
    });
  });

  it.each([1, 45, 3600])(
    'saves %s seconds into the existing tags config and confirms it',
    async (seconds) => {
      const { c, replies, setConfigCalls, cfg } = buildCooldownContext({ seconds });

      await tagCommand.execute(c);

      expect(setConfigCalls).toEqual([
        {
          guildId: GUILD_ID,
          patch: { tags: { ...cfg.tags, triggerCooldownSeconds: seconds } },
          actor: { id: 'admin-1', source: 'bot' },
        },
      ]);
      expect(setConfigCalls[0]?.patch).toMatchObject({
        tags: { enabled: true, triggersEnabled: true, maxTags: 40, triggerCooldownSeconds: seconds },
      });
      expect(replies).toHaveLength(1);
      expect(replies[0]?.ephemeral).toBe(true);
      expect(firstReplyText(replies)).toContain(realT('tag.cooldownSet', { seconds }));
    },
  );

  it.each([0, -1, 3601, 1.5])('rejects %s without saving', async (seconds) => {
    const { c, replies, setConfigCalls } = buildCooldownContext({ seconds });

    await tagCommand.execute(c);

    expect(setConfigCalls).toHaveLength(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(firstReplyText(replies)).toContain(realT('tag.badCooldown', { min: 1, max: 3600 }));
    expect(firstReplyText(replies)).not.toContain(realT('tag.cooldownSet', { seconds }));
  });

  it.each(['member', 'helper', 'moderator'] as const)('rejects %s before saving', async (staffLevel) => {
    const { c, replies, setConfigCalls } = buildCooldownContext({ seconds: 30, staffLevel });

    await expect(tagCommand.execute(c)).rejects.toBeInstanceOf(PermissionError);
    expect(setConfigCalls).toHaveLength(0);
    expect(replies).toHaveLength(0);
  });
});
