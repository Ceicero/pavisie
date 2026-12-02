import { ChannelType, type Guild } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import type { ModerationCase } from '@pavisie/database';
import type { PluginContext } from '../../sdk';
import { createTestContext } from '../../sdk/testing';
import { buildCaseNotAppliedEmbed } from '../embeds';
import { ModerationServiceImpl } from '../service';
import { BOT_ID, GUILD_ID } from './fakes';

const MODLOG_CHANNEL_ID = '777777777777777777';
const TARGET_ID = '444444444444444444';
const MODERATOR_ID = '555555555555555555';
const DETAIL = 'The mute role could not be added, so the member was not muted. This case was closed.';

function caseRow(overrides: Partial<ModerationCase> = {}): ModerationCase {
  return {
    id: 'case-7',
    guildId: GUILD_ID,
    caseNumber: 7,
    type: 'ROLE_ADD',
    targetId: TARGET_ID,
    moderatorId: MODERATOR_ID,
    reason: 'spam',
    ...overrides,
  } as ModerationCase;
}

interface SentEmbed {
  title?: string;
  description?: string;
  footer?: { text?: string };
  fields?: { name: string; value: string }[];
}

function harness(
  options: {
    modLogChannelId?: string | null;
    sendFails?: boolean;
    loggingFails?: boolean;
    noLogging?: boolean;
  } = {},
) {
  const sent: { embeds: { toJSON(): SentEmbed }[] }[] = [];
  const modLogChannel = {
    id: MODLOG_CHANNEL_ID,
    type: ChannelType.GuildText,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send: async (payload: (typeof sent)[number]) => {
      if (options.sendFails) throw new Error('Missing Access');
      sent.push(payload);
      return {};
    },
  };
  const guild = {
    id: GUILD_ID,
    members: { me: { id: BOT_ID }, fetch: async () => ({ id: BOT_ID }) },
    channels: { fetch: async (id: string) => (id === MODLOG_CHANNEL_ID ? modLogChannel : null) },
  } as unknown as Guild;
  const client = {
    guilds: { fetch: async () => guild, cache: new Map([[GUILD_ID, guild]]) },
    user: { id: BOT_ID },
  } as unknown as PluginContext['client'];
  const warn = vi.fn();
  const { ctx, services } = createTestContext({
    config: {
      modLogChannelId: options.modLogChannelId === undefined ? MODLOG_CHANNEL_ID : options.modLogChannelId,
    },
    overrides: {
      client,
      logger: { warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
    },
  });
  const log = vi.fn(async () => {
    if (options.loggingFails) throw new Error('logging unavailable');
  });
  if (!options.noLogging) services.register('logging', { log } as never);
  return { service: new ModerationServiceImpl(ctx), sent, log, warn, services };
}

describe('ModerationService.reportCaseNotApplied', () => {
  it('posts one "Not applied" embed to the mod log and a logging entry', async () => {
    const { service, sent, log } = harness();

    await service.reportCaseNotApplied(caseRow(), DETAIL);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.embeds).toHaveLength(1);
    const embed = sent[0]!.embeds[0]!.toJSON();
    expect(embed.title).toBe('Case #7 — Not applied');
    expect(embed.description).toContain(DETAIL);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      GUILD_ID,
      'moderation.action',
      expect.objectContaining({ title: 'Case #7 — Not applied', targetId: TARGET_ID }),
    );
  });

  it('sanitizes the detail in the logging entry the same way as in the embed', async () => {
    const { service, log } = harness();
    const detail = 'Failed for @everyone and <@&123456789012345678>\nsee [help](https://example.com)';

    await service.reportCaseNotApplied(caseRow(), detail);

    // `sanitizeEmbedText` strips mentions to a placeholder and leaves links and newlines alone.
    const expected = 'Failed for [mention] and [mention]\nsee [help](https://example.com)';
    expect(log).toHaveBeenCalledWith(
      GUILD_ID,
      'moderation.action',
      expect.objectContaining({ description: expected }),
    );
  });

  it('does not send or throw without a mod-log channel, but still logs', async () => {
    const { service, sent, log } = harness({ modLogChannelId: null });

    await expect(service.reportCaseNotApplied(caseRow(), DETAIL)).resolves.toBeUndefined();

    expect(sent).toHaveLength(0);
    expect(log).toHaveBeenCalledWith(
      GUILD_ID,
      'moderation.action',
      expect.objectContaining({ title: 'Case #7 — Not applied' }),
    );
  });

  it('never throws when both the channel send and the logging call fail, and warns instead', async () => {
    const { service, sent, log, warn } = harness({ sendFails: true, loggingFails: true });

    await expect(service.reportCaseNotApplied(caseRow(), DETAIL)).resolves.toBeUndefined();

    expect(sent).toHaveLength(0);
    expect(log).toHaveBeenCalledTimes(1); // a failed mod-log post does not skip the logging entry
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('never throws when logging.log and the logger both throw synchronously', async () => {
    const { service, services, warn } = harness({ sendFails: true, noLogging: true });
    services.register('logging', {
      log: () => {
        throw new Error('sync logging failure');
      },
    } as never);
    warn.mockImplementation(() => {
      throw new Error('logger down');
    });

    await expect(service.reportCaseNotApplied(caseRow(), DETAIL)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('resolves when the logging plugin is not registered', async () => {
    const { service, sent } = harness({ noLogging: true });

    await expect(service.reportCaseNotApplied(caseRow(), DETAIL)).resolves.toBeUndefined();

    expect(sent).toHaveLength(1);
  });
});

describe('buildCaseNotAppliedEmbed', () => {
  it('neutralises mentions in the detail', () => {
    const embed = buildCaseNotAppliedEmbed(
      caseRow(),
      'Failed for @everyone and <@&123456789012345678>',
    ).toJSON();

    expect(embed.description).not.toMatch(/@everyone/);
    expect(embed.description).not.toContain('<@&123456789012345678>');
    expect(embed.description).toContain('Failed for');
  });

  it('carries the case number and the user id', () => {
    const embed = buildCaseNotAppliedEmbed(caseRow(), DETAIL).toJSON();

    expect(embed.title).toBe('Case #7 — Not applied');
    expect(embed.footer?.text).toContain('Case #7');
    expect((embed.fields ?? []).map((f) => f.value).join('\n')).toContain(TARGET_ID);
  });
});
