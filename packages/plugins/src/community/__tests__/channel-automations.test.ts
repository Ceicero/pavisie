import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelType, MessageFlagsBitField } from 'discord.js';
import { registerPluginLocales } from '../../sdk';
import { createTestContext } from '../../sdk/testing';
import en from '../locales/en.json';
import { configSchema, type AutoThreadRule } from '../manifest';
import {
  autoPublishBudgetKey,
  autoPublishCountKey,
  autoPublishWarnedKey,
  autoThreadWarnedKey,
  findAutoThreadRule,
  isCrosspostLimitError,
  isMissingPermissionsError,
  renderThreadName,
  shouldAutoPublish,
  shouldAutoThread,
  utcDayKey,
} from '../channel-automations';
import { channelAutomationsHandler } from '../events/channel-automations';
import { stickyOwnMessageKey } from '../sticky-keys';

const BOT_ID = 'bot1';

/** Proves a log title/description was resolved from a catalog key (and its vars), not a hardcoded string. */
function stubT(key: string, vars?: Record<string, string | number>): string {
  return `T:${key}:${JSON.stringify(vars ?? {})}`;
}

/** Production translator: plugin bundle first, then core, with `{name}` interpolation. */
const communityT = registerPluginLocales('community', { en });

function attachLog(services: ReturnType<typeof createTestContext>['services']) {
  const log = vi.fn<(guildId: string, kind: string, payload: unknown) => Promise<void>>(
    async () => undefined,
  );
  services.register('logging', { log } as unknown as NonNullable<ReturnType<typeof services.get<'logging'>>>);
  return log;
}

function publishCandidate(over: Partial<Parameters<typeof shouldAutoPublish>[0]> = {}) {
  return {
    channelId: 'c1',
    channelType: ChannelType.GuildAnnouncement,
    authorIsBot: false,
    authorId: 'u1',
    botUserId: BOT_ID,
    flagsCrossposted: false,
    ...over,
  };
}

function rule(over: Partial<AutoThreadRule> = {}): AutoThreadRule {
  return {
    channelId: 'c1',
    nameTemplate: '{user} — {date}',
    archiveMinutes: 1440,
    requireAttachment: false,
    starterMessage: null,
    ...over,
  };
}

describe('configSchema defaults', () => {
  it('parses empty config into empty auto-publish/auto-thread settings', () => {
    const cfg = configSchema.parse({});
    expect(cfg.autoPublish).toEqual({ channelIds: [], includeBots: false });
    expect(cfg.autoThreads).toEqual([]);
  });

  it('applies rule defaults and rejects invalid archive durations', () => {
    const cfg = configSchema.parse({ autoThreads: [{ channelId: 'c1' }] });
    expect(cfg.autoThreads[0]).toEqual(rule());
    expect(() => configSchema.parse({ autoThreads: [{ channelId: 'c1', archiveMinutes: 30 }] })).toThrow();
  });
});

describe('shouldAutoPublish', () => {
  const cfg = { channelIds: ['c1'], includeBots: false };

  it('publishes a human message in a listed announcement channel', () => {
    expect(shouldAutoPublish(publishCandidate(), cfg)).toBe(true);
  });

  it('ignores non-announcement channels and unlisted channels', () => {
    expect(shouldAutoPublish(publishCandidate({ channelType: ChannelType.GuildText }), cfg)).toBe(false);
    expect(shouldAutoPublish(publishCandidate({ channelId: 'other' }), cfg)).toBe(false);
  });

  it('skips messages that are already crossposted', () => {
    expect(shouldAutoPublish(publishCandidate({ flagsCrossposted: true }), cfg)).toBe(false);
  });

  it('skips other bots unless includeBots, but always allows this bot', () => {
    expect(shouldAutoPublish(publishCandidate({ authorIsBot: true, authorId: 'otherbot' }), cfg)).toBe(false);
    expect(
      shouldAutoPublish(publishCandidate({ authorIsBot: true, authorId: 'otherbot' }), {
        ...cfg,
        includeBots: true,
      }),
    ).toBe(true);
    expect(shouldAutoPublish(publishCandidate({ authorIsBot: true, authorId: BOT_ID }), cfg)).toBe(true);
  });
});

describe('findAutoThreadRule', () => {
  it('finds the rule by channel id', () => {
    const rules = [rule({ channelId: 'a' }), rule({ channelId: 'b' })];
    expect(findAutoThreadRule('b', rules)?.channelId).toBe('b');
    expect(findAutoThreadRule('zzz', rules)).toBeUndefined();
  });
});

describe('renderThreadName', () => {
  const vars = { user: 'Ada', 'user.tag': 'ada#0001', server: 'Lab', date: '2026-08-18' };

  it('substitutes known tokens and leaves unknown tokens literal', () => {
    expect(renderThreadName('{user} — {date}', vars)).toBe('Ada — 2026-08-18');
    expect(renderThreadName('{user.tag} in {server} {nope}', vars)).toBe('ada#0001 in Lab {nope}');
  });

  it('truncates the rendered name to 100 characters', () => {
    const name = renderThreadName(`${'x'.repeat(98)} {user}`, vars);
    expect(name.endsWith('…')).toBe(true);
    expect(name.length).toBe(100);
  });

  it('never returns an empty name', () => {
    expect(renderThreadName('   ', vars)).toBe('Thread');
  });
});

describe('shouldAutoThread', () => {
  it('skips bots and messages that already have a thread', () => {
    expect(
      shouldAutoThread(
        { hasAttachmentOrEmbed: true, authorIsBot: true, isThreadStarterAlready: false },
        rule(),
      ),
    ).toBe(false);
    expect(
      shouldAutoThread(
        { hasAttachmentOrEmbed: true, authorIsBot: false, isThreadStarterAlready: true },
        rule(),
      ),
    ).toBe(false);
  });

  it('honours requireAttachment', () => {
    const r = rule({ requireAttachment: true });
    expect(
      shouldAutoThread({ hasAttachmentOrEmbed: false, authorIsBot: false, isThreadStarterAlready: false }, r),
    ).toBe(false);
    expect(
      shouldAutoThread({ hasAttachmentOrEmbed: true, authorIsBot: false, isThreadStarterAlready: false }, r),
    ).toBe(true);
    expect(
      shouldAutoThread(
        { hasAttachmentOrEmbed: false, authorIsBot: false, isThreadStarterAlready: false },
        rule(),
      ),
    ).toBe(true);
  });
});

describe('error classifiers', () => {
  it('recognises 50013 and crosspost/rate-limit errors', () => {
    expect(isMissingPermissionsError({ code: 50013 })).toBe(true);
    expect(isMissingPermissionsError({ code: 10008 })).toBe(false);
    expect(isCrosspostLimitError({ status: 429 })).toBe(true);
    expect(isCrosspostLimitError(new Error('You are being rate limited.'))).toBe(true);
    expect(isCrosspostLimitError(new Error('Unknown Message'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// messageCreate handler
// ---------------------------------------------------------------------------

interface FakeMessageOptions {
  id?: string;
  channelId?: string;
  channelType?: ChannelType;
  authorBot?: boolean;
  authorId?: string;
  attachments?: number;
  hasThread?: boolean;
  crosspost?: () => Promise<unknown>;
  startThread?: (opts: unknown) => Promise<{ send: (payload: unknown) => Promise<unknown> }>;
}

type HandlerMessage = Parameters<typeof channelAutomationsHandler.handler>[1];

function fakeMessage(o: FakeMessageOptions = {}): HandlerMessage {
  const attachments = new Map<string, unknown>();
  for (let i = 0; i < (o.attachments ?? 0); i++) attachments.set(`a${i}`, {});
  return {
    id: o.id ?? 'm1',
    guildId: 'g1',
    guild: { id: 'g1', name: 'Lab' },
    channelId: o.channelId ?? 'c1',
    channel: { type: o.channelType ?? ChannelType.GuildAnnouncement },
    system: false,
    inGuild: () => true,
    author: {
      bot: o.authorBot ?? false,
      id: o.authorId ?? 'u1',
      username: 'ada',
      displayName: 'Ada',
      tag: 'ada#0001',
    },
    member: { displayName: 'Ada' },
    client: { user: { id: BOT_ID } },
    flags: new MessageFlagsBitField(0),
    attachments,
    embeds: [],
    hasThread: o.hasThread ?? false,
    createdAt: new Date('2026-08-18T12:00:00Z'),
    crosspost: o.crosspost ?? (async () => undefined),
    startThread: o.startThread ?? (async () => ({ send: async () => undefined })),
  } as unknown as HandlerMessage;
}

describe('channelAutomationsHandler', () => {
  // ioredis-mock instances share one in-memory store, so clear it between tests.
  beforeEach(async () => {
    await createTestContext().redis.flushall();
  });

  it('crossposts a human message in a listed announcement channel and bumps the daily counter', async () => {
    const { ctx, redis } = createTestContext({
      config: { autoPublish: { channelIds: ['c1'], includeBots: false }, autoThreads: [] },
    });
    const crosspost = vi.fn(async () => undefined);
    await channelAutomationsHandler.handler(ctx, fakeMessage({ crosspost }));
    expect(crosspost).toHaveBeenCalledTimes(1);
    expect(await redis.get(autoPublishCountKey('g1', utcDayKey()))).toBe('1');
  });

  it('leaves messages in unlisted channels alone', async () => {
    const { ctx } = createTestContext({
      config: { autoPublish: { channelIds: ['c1'], includeBots: false }, autoThreads: [] },
    });
    const crosspost = vi.fn(async () => undefined);
    await channelAutomationsHandler.handler(ctx, fakeMessage({ channelId: 'c9', crosspost }));
    expect(crosspost).not.toHaveBeenCalled();
  });

  it('on 50013 logs once per hour per channel (warned key set), never throws', async () => {
    const { ctx, redis, services } = createTestContext({
      config: { autoPublish: { channelIds: ['c1'], includeBots: false }, autoThreads: [] },
    });
    ctx.t = stubT;
    const log = attachLog(services);
    const crosspost = vi.fn(async () => {
      throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
    });

    await channelAutomationsHandler.handler(ctx, fakeMessage({ crosspost }));
    await channelAutomationsHandler.handler(ctx, fakeMessage({ crosspost }));

    expect(crosspost).toHaveBeenCalledTimes(2);
    expect(await redis.get(autoPublishWarnedKey('c1'))).toBe('1');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[1]).toBe('bot.error');
    expect(log.mock.calls[0]?.[2]).toEqual({
      channelId: 'c1',
      title: stubT('logs.autoPublishSkippedTitle'),
      description: stubT('logs.autoPublishNoPermission', { channel: '<#c1>' }),
    });
    expect(await redis.get(autoPublishCountKey('g1', utcDayKey()))).toBeNull();
  });

  it('pauses auto-publish after 10 crossposts in the hour: the 11th message skips crosspost and warns once (B4)', async () => {
    const { ctx, redis, services } = createTestContext({
      config: { autoPublish: { channelIds: ['c1'], includeBots: false }, autoThreads: [] },
    });
    ctx.t = stubT;
    const log = attachLog(services);
    const crosspost = vi.fn(async () => undefined);

    for (let i = 0; i < 10; i++) {
      await channelAutomationsHandler.handler(ctx, fakeMessage({ id: `m${i}`, crosspost }));
    }
    expect(crosspost).toHaveBeenCalledTimes(10);
    expect(log).not.toHaveBeenCalled();

    // 11th message in the window: crosspost is skipped and the pause is reported once.
    await channelAutomationsHandler.handler(ctx, fakeMessage({ id: 'm10', crosspost }));
    expect(crosspost).toHaveBeenCalledTimes(10);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[2]).toEqual({
      channelId: 'c1',
      title: stubT('logs.autoPublishPausedTitle'),
      description: stubT('logs.autoPublishHourlyLimit', { channel: '<#c1>' }),
    });
    expect(await redis.get(autoPublishWarnedKey('c1'))).toBe('1');
    expect(Number(await redis.get(autoPublishBudgetKey('c1')))).toBe(11);

    // A 12th message within the same warn window skips crosspost too, but doesn't log again.
    await channelAutomationsHandler.handler(ctx, fakeMessage({ id: 'm11', crosspost }));
    expect(crosspost).toHaveBeenCalledTimes(10);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("never crossposts the bot's own sticky repost, even in a channel that also has auto-publish enabled (B5)", async () => {
    const { ctx, redis } = createTestContext({
      config: { autoPublish: { channelIds: ['c1'], includeBots: false }, autoThreads: [] },
    });
    await redis.set(stickyOwnMessageKey('sticky-repost-1'), '1', 'EX', 600);
    const crosspost = vi.fn(async () => undefined);

    await channelAutomationsHandler.handler(
      ctx,
      fakeMessage({ id: 'sticky-repost-1', authorBot: true, authorId: BOT_ID, crosspost }),
    );

    expect(crosspost).not.toHaveBeenCalled();
  });

  it("still crossposts the bot's own ordinary announcement (not marked as a sticky repost)", async () => {
    const { ctx } = createTestContext({
      config: { autoPublish: { channelIds: ['c1'], includeBots: false }, autoThreads: [] },
    });
    const crosspost = vi.fn(async () => undefined);

    await channelAutomationsHandler.handler(
      ctx,
      fakeMessage({ id: 'normal-announcement', authorBot: true, authorId: BOT_ID, crosspost }),
    );

    expect(crosspost).toHaveBeenCalledTimes(1);
  });

  it('starts a thread from the template and posts the starter message', async () => {
    const { ctx } = createTestContext({
      config: {
        autoPublish: { channelIds: [], includeBots: false },
        autoThreads: [
          rule({ channelId: 'c2', nameTemplate: '{user} · {date}', starterMessage: 'Hi {user}!' }),
        ],
      },
    });
    const send = vi.fn(async () => undefined);
    const startThread = vi.fn(async () => ({ send }));
    await channelAutomationsHandler.handler(
      ctx,
      fakeMessage({ channelId: 'c2', channelType: ChannelType.GuildText, startThread }),
    );
    expect(startThread).toHaveBeenCalledWith({
      name: 'Ada · 2026-08-18',
      autoArchiveDuration: 1440,
      reason: 'Auto-thread',
    });
    expect(send).toHaveBeenCalledWith({ content: 'Hi Ada!', allowedMentions: { parse: [] } });
  });

  it('does not thread bot posts, text-only posts under requireAttachment, or posts that already have a thread', async () => {
    const { ctx } = createTestContext({
      config: {
        autoPublish: { channelIds: [], includeBots: false },
        autoThreads: [rule({ channelId: 'c2', requireAttachment: true })],
      },
    });
    const startThread = vi.fn(async () => ({ send: async () => undefined }));
    const base = { channelId: 'c2', channelType: ChannelType.GuildText, startThread };
    await channelAutomationsHandler.handler(ctx, fakeMessage({ ...base, authorBot: true, attachments: 1 }));
    await channelAutomationsHandler.handler(ctx, fakeMessage({ ...base, attachments: 0 }));
    await channelAutomationsHandler.handler(ctx, fakeMessage({ ...base, attachments: 1, hasThread: true }));
    expect(startThread).not.toHaveBeenCalled();
    await channelAutomationsHandler.handler(ctx, fakeMessage({ ...base, attachments: 1 }));
    expect(startThread).toHaveBeenCalledTimes(1);
  });

  it('warns once per hour when thread creation fails', async () => {
    const { ctx, redis, services } = createTestContext({
      config: {
        autoPublish: { channelIds: [], includeBots: false },
        autoThreads: [rule({ channelId: 'c2' })],
      },
    });
    ctx.t = stubT;
    const log = attachLog(services);
    const startThread = vi.fn(async () => {
      throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
    });
    const msg = () => fakeMessage({ channelId: 'c2', channelType: ChannelType.GuildText, startThread });
    await expect(channelAutomationsHandler.handler(ctx, msg())).resolves.toBeUndefined();
    await expect(channelAutomationsHandler.handler(ctx, msg())).resolves.toBeUndefined();
    expect(await redis.get(autoThreadWarnedKey('c2'))).toBe('1');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[1]).toBe('bot.error');
    expect(log.mock.calls[0]?.[2]).toEqual({
      channelId: 'c2',
      title: stubT('logs.autoThreadFailedTitle'),
      description: stubT('logs.autoThreadNoPermission', { channel: '<#c2>' }),
    });
  });

  it('does nothing when neither automation is configured', async () => {
    const { ctx } = createTestContext({ config: configSchema.parse({}) });
    const crosspost = vi.fn(async () => undefined);
    await channelAutomationsHandler.handler(ctx, fakeMessage({ crosspost }));
    expect(crosspost).not.toHaveBeenCalled();
  });

  it('logs a crosspost-limit pause from the catalog keys', async () => {
    const { ctx, services } = createTestContext({
      config: { autoPublish: { channelIds: ['c1'], includeBots: false }, autoThreads: [] },
    });
    ctx.t = stubT;
    const log = attachLog(services);
    await channelAutomationsHandler.handler(
      ctx,
      fakeMessage({
        crosspost: async () => {
          throw Object.assign(new Error('slow down'), { status: 429 });
        },
      }),
    );
    expect(log.mock.calls[0]?.[2]).toEqual({
      channelId: 'c1',
      title: stubT('logs.autoPublishPausedTitle'),
      description: stubT('logs.autoPublishLimitBatch', { channel: '<#c1>' }),
    });
  });

  it('logs a generic auto-publish failure from the catalog keys', async () => {
    const { ctx, services } = createTestContext({
      config: { autoPublish: { channelIds: ['c1'], includeBots: false }, autoThreads: [] },
    });
    ctx.t = stubT;
    const log = attachLog(services);
    await channelAutomationsHandler.handler(
      ctx,
      fakeMessage({
        crosspost: async () => {
          throw new Error('nope');
        },
      }),
    );
    expect(log.mock.calls[0]?.[2]).toEqual({
      channelId: 'c1',
      title: stubT('logs.autoPublishFailedTitle'),
      description: stubT('logs.autoPublishFailed', { channel: '<#c1>', error: 'nope' }),
    });
  });

  it('logs a generic auto-thread failure from the catalog keys', async () => {
    const { ctx, services } = createTestContext({
      config: {
        autoPublish: { channelIds: [], includeBots: false },
        autoThreads: [rule({ channelId: 'c2' })],
      },
    });
    ctx.t = stubT;
    const log = attachLog(services);
    await channelAutomationsHandler.handler(
      ctx,
      fakeMessage({
        channelId: 'c2',
        channelType: ChannelType.GuildText,
        startThread: async () => {
          throw new Error('nope');
        },
      }),
    );
    expect(log.mock.calls[0]?.[2]).toEqual({
      channelId: 'c2',
      title: stubT('logs.autoThreadFailedTitle'),
      description: stubT('logs.autoThreadFailed', { channel: '<#c2>', error: 'nope' }),
    });
  });

  it('resolves auto-publish and auto-thread log copy to the original English strings', async () => {
    const { ctx, services } = createTestContext({
      config: { autoPublish: { channelIds: ['c1'], includeBots: false }, autoThreads: [] },
    });
    ctx.t = communityT;
    const log = attachLog(services);
    await channelAutomationsHandler.handler(
      ctx,
      fakeMessage({
        crosspost: async () => {
          throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
        },
      }),
    );
    expect(log.mock.calls[0]?.[2]).toEqual({
      channelId: 'c1',
      title: 'Auto-publish skipped',
      description:
        "I can't publish other members' messages in <#c1> — I need the Manage Messages permission there. Only my own announcements are published until then.",
    });

    const channel = '<#c1>';
    const error = 'nope';
    expect(communityT('logs.autoPublishPausedTitle')).toBe('Auto-publish paused');
    expect(communityT('logs.autoPublishSkippedTitle')).toBe('Auto-publish skipped');
    expect(communityT('logs.autoPublishFailedTitle')).toBe('Auto-publish failed');
    expect(communityT('logs.autoThreadFailedTitle')).toBe('Auto-thread failed');
    expect(communityT('logs.autoPublishHourlyLimit', { channel })).toBe(
      `Discord allows 10 published messages per hour in this channel; ${channel} hit that limit, so this message was not published automatically. It can still be published manually, and auto-publish resumes next hour.`,
    );
    expect(communityT('logs.autoPublishLimitBatch', { channel })).toBe(
      `Discord limits publishing to 10 messages per hour per announcement channel; ${channel} hit that limit, so some messages were not published. They can still be published manually.`,
    );
    expect(communityT('logs.autoPublishNoPermission', { channel })).toBe(
      `I can't publish other members' messages in ${channel} — I need the Manage Messages permission there. Only my own announcements are published until then.`,
    );
    expect(communityT('logs.autoPublishFailed', { channel, error })).toBe(
      `Publishing a message in ${channel} failed: ${error}`,
    );
    expect(communityT('logs.autoThreadNoPermission', { channel })).toBe(
      `I couldn't create a thread in ${channel} — I need Create Public Threads (and Send Messages in Threads) there.`,
    );
    expect(communityT('logs.autoThreadFailed', { channel, error })).toBe(
      `Creating a thread in ${channel} failed: ${error}`,
    );
  });
});
