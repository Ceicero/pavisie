import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction, EmbedBuilder, Guild } from 'discord.js';
import type { ScheduledAnnouncement } from '@pavisie/database';
import { createTestContext, type PrismaStubOverrides, type RecordedPrismaCall } from '../../sdk/testing';
import type { CommandContext, PluginContext } from '../../sdk';
import { command as announceCommand } from '../commands/announce';
import { buildAnnouncementEmbed, runAnnouncement, type AnnouncementContent } from '../actions';
import { configSchema } from '../manifest';
import en from '../locales/en.json';

// `assertPublicHttpUrl` does a real DNS lookup for hostnames — mock it so a valid https image URL
// does not depend on outbound network access (same pattern as translate-adapters.test.ts).
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]) },
  lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));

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
    for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
  }
  return out;
}

const GUILD_ID = 'guild-1';
const CHANNEL_ID = 'ch1';

type OptValue = string | number | boolean | null;

interface ReplyPayload {
  content?: string;
  embeds?: EmbedBuilder[];
  ephemeral?: boolean;
}

function replyText(replies: ReplyPayload[]): string {
  return replies[0]?.embeds?.[0]?.data.description ?? replies[0]?.content ?? '';
}

function created(calls: RecordedPrismaCall[], model: string): boolean {
  return calls.some((call) => call.model === model && call.method === 'create');
}

function textGuild() {
  const channel = {
    id: CHANNEL_ID,
    name: 'general',
    type: 0,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send: vi.fn(async (_payload: unknown) => ({ id: 'msg1' })),
  };
  const guild = {
    id: GUILD_ID,
    name: 'Test',
    channels: { fetch: async (id: string) => (id === CHANNEL_ID ? channel : null) },
    members: { me: { id: 'bot' } },
  };
  return { guild, channel };
}

function commandHarness(opts: {
  sub: string;
  values?: Record<string, OptValue>;
  prismaOverrides?: PrismaStubOverrides;
}) {
  const replies: ReplyPayload[] = [];
  const { guild } = textGuild();
  const { ctx, prismaCalls } = createTestContext({
    config: configSchema.parse({}),
    prismaOverrides: opts.prismaOverrides,
    overrides: {
      queue: () =>
        ({
          add: async () => undefined,
          upsertJobScheduler: async () => undefined,
        }) as unknown as ReturnType<PluginContext['queue']>,
    },
  });
  const values = opts.values ?? {};
  const interaction = {
    user: { id: 'user-1' },
    guild,
    channelId: CHANNEL_ID,
    options: {
      getSubcommand: () => opts.sub,
      getString: (name: string) => (typeof values[name] === 'string' ? values[name] : null),
      getInteger: (name: string) => (typeof values[name] === 'number' ? values[name] : null),
      getBoolean: (name: string) => (typeof values[name] === 'boolean' ? values[name] : null),
      getChannel: () => ({ id: CHANNEL_ID }),
      getRole: () => null,
    },
    reply: vi.fn(async (payload: ReplyPayload) => {
      replies.push(payload);
    }),
    respond: vi.fn(async () => undefined),
  };
  const c: CommandContext = {
    interaction: interaction as unknown as ChatInputCommandInteraction<'cached'>,
    ctx,
    guildId: GUILD_ID,
    staffLevel: 'admin',
    locale: 'en-US' as never,
    t: realT,
    config: async <T>() => configSchema.parse({}) as T,
  };
  return { c, replies, prismaCalls, interaction };
}

function createdContent(calls: RecordedPrismaCall[]): AnnouncementContent | undefined {
  const create = calls.find((call) => call.model === 'scheduledAnnouncement' && call.method === 'create');
  const data = (create?.args[0] as { data?: { content?: AnnouncementContent } } | undefined)?.data;
  return data?.content;
}

function announcementRow(
  content: AnnouncementContent | Record<string, unknown>,
  partial: Partial<ScheduledAnnouncement> = {},
): ScheduledAnnouncement {
  return {
    id: 'ann1',
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    content,
    cron: null,
    runAt: new Date('2026-06-01T12:00:00Z'),
    enabled: true,
    lastRunAt: null,
    createdBy: 'host',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...partial,
  } as ScheduledAnnouncement;
}

function runHarness(row: ScheduledAnnouncement) {
  const { guild, channel } = textGuild();
  const updates: { data?: { lastRunAt?: Date; enabled?: boolean } }[] = [];
  const { ctx } = createTestContext({
    prismaOverrides: {
      scheduledAnnouncement: {
        findUnique: async () => row,
        update: async (args: unknown) => {
          updates.push(args as { data?: { lastRunAt?: Date; enabled?: boolean } });
          return row;
        },
      },
    },
  });
  ctx.client = {
    guilds: { cache: new Map([[guild.id, guild]]), fetch: async () => guild },
  } as unknown as PluginContext['client'];
  return { ctx, channel, updates, guild: guild as unknown as Guild };
}

describe('/announce schedule embed options', () => {
  it('makes message optional and adds the five embed string options', () => {
    const json = announceCommand.data.toJSON();
    const schedule = json.options?.find((opt) => opt.name === 'schedule');
    expect(schedule && 'options' in schedule ? schedule.options : undefined).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'message',
          description: 'Optional plain-text message to send',
          required: false,
          max_length: 2000,
        }),
        expect.objectContaining({
          name: 'embed_title',
          description: 'Optional embed title',
          required: false,
          max_length: 256,
        }),
        expect.objectContaining({
          name: 'embed_description',
          description: 'Optional embed description',
          required: false,
          max_length: 4000,
        }),
        expect.objectContaining({
          name: 'embed_color',
          description: 'Optional embed hex color (e.g. #5865F2)',
          required: false,
          max_length: 7,
        }),
        expect.objectContaining({
          name: 'embed_footer',
          description: 'Optional embed footer text',
          required: false,
          max_length: 2048,
        }),
        expect.objectContaining({
          name: 'embed_image',
          description: 'Optional embed image URL (https://)',
          required: false,
          max_length: 500,
        }),
      ]),
    );
  });

  it('stores an embed-only announcement', async () => {
    const { c, replies, prismaCalls } = commandHarness({
      sub: 'schedule',
      values: {
        when: '2h',
        embed_title: 'Server news',
        embed_description: 'Doors open at 8.',
        embed_color: '#5865F2',
      },
      prismaOverrides: {
        scheduledAnnouncement: { create: async () => ({ id: 'a1' }) },
      },
    });
    await announceCommand.execute(c);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(created(prismaCalls, 'scheduledAnnouncement')).toBe(true);
    expect(createdContent(prismaCalls)).toEqual({
      embed: {
        title: 'Server news',
        description: 'Doors open at 8.',
        colorHex: '#5865F2',
        imageUrl: undefined,
        footer: undefined,
      },
    });
  });

  it('stores a text + embed announcement', async () => {
    const { c, prismaCalls } = commandHarness({
      sub: 'schedule',
      values: {
        when: '2h',
        message: 'Heads up',
        embed_title: 'Patch notes',
        embed_footer: 'Staff',
      },
      prismaOverrides: {
        scheduledAnnouncement: { create: async () => ({ id: 'a1' }) },
      },
    });
    await announceCommand.execute(c);
    expect(createdContent(prismaCalls)).toEqual({
      content: 'Heads up',
      embed: {
        title: 'Patch notes',
        description: undefined,
        colorHex: undefined,
        imageUrl: undefined,
        footer: 'Staff',
      },
    });
  });

  it('stores a valid https embed image URL', async () => {
    const { c, prismaCalls } = commandHarness({
      sub: 'schedule',
      values: {
        when: '2h',
        embed_title: 'Poster',
        embed_image: 'https://example.com/banner.png',
      },
      prismaOverrides: {
        scheduledAnnouncement: { create: async () => ({ id: 'a1' }) },
      },
    });
    await announceCommand.execute(c);
    expect(createdContent(prismaCalls)?.embed?.imageUrl).toBe('https://example.com/banner.png');
  });

  it('rejects an invalid hex color with an error embed and creates no row', async () => {
    const { c, replies, prismaCalls } = commandHarness({
      sub: 'schedule',
      values: { when: '2h', embed_title: 'News', embed_color: 'not-a-color' },
    });
    await announceCommand.execute(c);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(replyText(replies)).toContain('not a valid hex color');
    expect(created(prismaCalls, 'scheduledAnnouncement')).toBe(false);
  });

  it('rejects a private image URL with announce.badImage and creates no row', async () => {
    const { c, replies, prismaCalls } = commandHarness({
      sub: 'schedule',
      values: {
        when: '2h',
        embed_title: 'News',
        embed_image: 'https://127.0.0.1/secret.png',
      },
    });
    await announceCommand.execute(c);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(replyText(replies)).toContain(
      realT('announce.badImage', { reason: 'Requests to private/internal IP addresses are not allowed.' }),
    );
    expect(created(prismaCalls, 'scheduledAnnouncement')).toBe(false);
  });

  it('rejects an invalid image URL with announce.badImage', async () => {
    const { c, replies, prismaCalls } = commandHarness({
      sub: 'schedule',
      values: { when: '2h', embed_title: 'News', embed_image: 'not-a-url' },
    });
    await announceCommand.execute(c);
    expect(replyText(replies)).toContain(realT('announce.badImage', { reason: 'Invalid URL.' }));
    expect(created(prismaCalls, 'scheduledAnnouncement')).toBe(false);
  });

  it('rejects neither message nor embed with announce.emptyMessage and creates no row', async () => {
    const { c, replies, prismaCalls } = commandHarness({
      sub: 'schedule',
      values: { when: '2h', message: '   ' },
    });
    await announceCommand.execute(c);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(replyText(replies)).toContain(realT('announce.emptyMessage'));
    expect(realT('announce.emptyMessage')).toBe('Provide a message or at least one embed field.');
    expect(created(prismaCalls, 'scheduledAnnouncement')).toBe(false);
  });
});

describe('/announce preview', () => {
  it('previews an embed-only announcement with the built embed', async () => {
    const row = announcementRow({
      embed: { title: 'Server news', description: 'Doors open at 8.', colorHex: '#5865F2' },
    });
    const { c, replies } = commandHarness({
      sub: 'preview',
      values: { id: row.id },
      prismaOverrides: { scheduledAnnouncement: { findFirst: async () => row } },
    });
    await announceCommand.execute(c);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(replies[0]?.content).toBeUndefined();
    expect(replies[0]?.embeds).toHaveLength(1);
    expect(replies[0]?.embeds?.[0]?.data.title).toBe('Server news');
    expect(replies[0]?.embeds?.[0]?.data.description).toBe('Doors open at 8.');
    expect(replies[0]?.embeds?.[0]?.data.color).toBe(0x5865f2);
  });

  it('previews text + embed together', async () => {
    const row = announcementRow({
      content: 'Heads up',
      embed: { title: 'Patch notes', footer: 'Staff' },
    });
    const { c, replies } = commandHarness({
      sub: 'preview',
      values: { id: row.id },
      prismaOverrides: { scheduledAnnouncement: { findFirst: async () => row } },
    });
    await announceCommand.execute(c);
    expect(replies[0]?.content).toBe('Heads up');
    expect(replies[0]?.embeds?.[0]?.data.title).toBe('Patch notes');
    expect(replies[0]?.embeds?.[0]?.data.footer?.text).toBe('Staff');
  });

  it('keeps the legacy text-only preview embed', async () => {
    const row = announcementRow({ content: 'Gates open at 8.' });
    const { c, replies } = commandHarness({
      sub: 'preview',
      values: { id: row.id },
      prismaOverrides: { scheduledAnnouncement: { findFirst: async () => row } },
    });
    await announceCommand.execute(c);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(replies[0]?.embeds?.[0]?.data.title).toBe(realT('announce.previewTitle'));
    expect(replies[0]?.embeds?.[0]?.data.description).toBe('Gates open at 8.');
  });
});

describe('/announce list', () => {
  it('labels embed-only announcements by title, then description, then (embed)', async () => {
    const rows = [
      announcementRow({ embed: { title: 'Title only' } }, { id: 'ann-title' }),
      announcementRow({ embed: { description: 'Description only' } }, { id: 'ann-desc' }),
      announcementRow({ embed: { imageUrl: 'https://example.com/x.png' } }, { id: 'ann-image' }),
    ];
    const { c, replies } = commandHarness({
      sub: 'list',
      prismaOverrides: { scheduledAnnouncement: { findMany: async () => rows } },
    });
    await announceCommand.execute(c);
    const text = replyText(replies);
    expect(text).toContain('Title only');
    expect(text).toContain('Description only');
    expect(text).toContain('(embed)');
    expect(text).not.toContain('(empty)');
  });
});

describe('buildAnnouncementEmbed', () => {
  it('returns undefined for missing, non-object, empty, and color-only payloads', () => {
    expect(buildAnnouncementEmbed(undefined)).toBeUndefined();
    expect(buildAnnouncementEmbed(null)).toBeUndefined();
    expect(buildAnnouncementEmbed('nope' as never)).toBeUndefined();
    expect(buildAnnouncementEmbed({})).toBeUndefined();
    expect(buildAnnouncementEmbed({ colorHex: '#5865F2' })).toBeUndefined();
  });

  it('builds a sanitized embed and ignores a malformed stored color', () => {
    const embed = buildAnnouncementEmbed({
      title: '  Hello @everyone  ',
      description: 'Body',
      footer: 'Foot',
      imageUrl: '  https://example.com/x.png  ',
      colorHex: 'not-a-color',
    });
    expect(embed?.data.title).toBe('Hello [mention]');
    expect(embed?.data.description).toBe('Body');
    expect(embed?.data.footer?.text).toBe('Foot');
    expect(embed?.data.image?.url).toBe('https://example.com/x.png');
    expect(embed?.data.color).toBeUndefined();
  });
});

describe('runAnnouncement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends a legacy text-only announcement', async () => {
    const row = announcementRow({ content: 'Gates open at 8.' });
    const { ctx, channel } = runHarness(row);
    await runAnnouncement(ctx, row.id);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.send).toHaveBeenCalledWith({
      content: 'Gates open at 8.',
      allowedMentions: { parse: ['users', 'roles'] },
    });
  });

  it('sends an embed-only announcement', async () => {
    const row = announcementRow({ embed: { title: 'Server news', description: 'Doors open at 8.' } });
    const { ctx, channel } = runHarness(row);
    await runAnnouncement(ctx, row.id);
    expect(channel.send).toHaveBeenCalledTimes(1);
    const payload = channel.send.mock.calls[0]?.[0] as {
      content?: string;
      embeds?: EmbedBuilder[];
      allowedMentions?: { parse?: string[] };
    };
    expect(payload.content).toBeUndefined();
    expect(payload.embeds).toHaveLength(1);
    expect(payload.embeds?.[0]?.data.title).toBe('Server news');
    expect(payload.allowedMentions).toEqual({ parse: ['users', 'roles'] });
  });

  it('sends text + embed together', async () => {
    const row = announcementRow({
      content: 'Heads up',
      embed: { title: 'Patch notes', colorHex: '#5865F2' },
    });
    const { ctx, channel } = runHarness(row);
    await runAnnouncement(ctx, row.id);
    const payload = channel.send.mock.calls[0]?.[0] as {
      content?: string;
      embeds?: EmbedBuilder[];
    };
    expect(payload.content).toBe('Heads up');
    expect(payload.embeds?.[0]?.data.title).toBe('Patch notes');
    expect(payload.embeds?.[0]?.data.color).toBe(0x5865f2);
  });

  it('skips cleanly when the stored row has neither non-empty content nor a non-empty embed', async () => {
    const row = announcementRow({ content: '   ', embed: { colorHex: '#5865F2' } });
    const { ctx, channel, updates } = runHarness(row);
    await runAnnouncement(ctx, row.id);
    expect(channel.send).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });
});
