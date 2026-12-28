import {
  ChannelType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  time,
  TimestampStyles,
  type CategoryChannel,
  type Guild,
  type GuildBasedChannel,
} from 'discord.js';
import { AppError } from '@pavisie/core';
import {
  channelMention,
  errorEmbed,
  infoEmbed,
  listEmbed,
  successEmbed,
  type CommandContext,
  type PluginCommand,
} from '../../sdk';
import {
  botHasChannelPermission,
  channelPresence,
  isMissingChannelPermission,
  nonBlank,
} from '../command-input';
import type { CommunityConfig } from '../manifest';
import { guildTimezone, refreshGuildStats, statsLastKey } from '../jobs/stats-refresh';
import {
  checkTemplateTokens,
  collectCounts,
  nextRefreshAllowedAt,
  renderStatsName,
  STATS_TOKENS,
} from '../stats-channels';

const MAX_STATS_CHANNELS = 10;
const REFRESH_COOLDOWN_MS = 60_000;

const data = new SlashCommandBuilder()
  .setName('statschannel')
  .setDescription('Server-stats counter channels (member/bot/boost counts in the channel list).')
  .setDMPermission(false)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
  .addSubcommand((sub) =>
    sub
      .setName('create')
      .setDescription('Create a locked voice channel (or category) that shows a live server count.')
      .addStringOption((opt) =>
        opt
          .setName('template')
          .setDescription(
            'Template, e.g. "Members: {members}" ({members} {humans} {bots} {boosts} {roles} {channels} {date})',
          )
          .setRequired(true)
          .setMaxLength(90),
      )
      .addChannelOption((opt) =>
        opt
          .setName('category')
          .setDescription('Category to create the voice channel under')
          .setRequired(false)
          .addChannelTypes(ChannelType.GuildCategory),
      )
      .addStringOption((opt) =>
        opt
          .setName('kind')
          .setDescription('What to create (default: voice)')
          .setRequired(false)
          .addChoices({ name: 'voice', value: 'voice' }, { name: 'category', value: 'category' }),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('add')
      .setDescription('Attach an existing channel as a stats counter.')
      .addChannelOption((opt) =>
        opt
          .setName('channel')
          .setDescription('Channel to rename with the template')
          .setRequired(true)
          .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildCategory, ChannelType.GuildText),
      )
      .addStringOption((opt) =>
        opt
          .setName('template')
          .setDescription(
            'Name template — tokens: {members} {humans} {bots} {boosts} {roles} {channels} {date}',
          )
          .setRequired(true)
          .setMaxLength(90),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('remove')
      .setDescription('Stop updating a stats channel (the channel itself is not deleted).')
      .addChannelOption((opt) =>
        opt.setName('channel').setDescription('The stats channel to detach').setRequired(true),
      ),
  )
  .addSubcommand((sub) => sub.setName('list').setDescription('List the configured stats channels.'))
  .addSubcommand((sub) =>
    sub.setName('refresh').setDescription('Refresh every stats channel now (at most once per 5 minutes).'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('interval')
      .setDescription('Set how often stats channels refresh automatically.')
      .addIntegerOption((opt) =>
        opt
          .setName('minutes')
          .setDescription('Minutes between automatic refreshes (10-1440)')
          .setRequired(true)
          .setMinValue(10)
          .setMaxValue(1440),
      ),
  );

/**
 * Validates a template. Replies with the specific error and returns `null` when it is unusable; otherwise the
 * trimmed template to store.
 */
async function validateTemplate(c: CommandContext, template: string): Promise<string | null> {
  const trimmed = nonBlank(template);
  if (!trimmed) {
    await c.interaction.reply({ embeds: [errorEmbed(c.t('statschannel.emptyTemplate'))], ephemeral: true });
    return null;
  }
  const check = checkTemplateTokens(trimmed);
  if (check.ok) return trimmed;
  const message = check.wantsOnline
    ? c.t('statschannel.onlineNotSupported')
    : c.t('statschannel.badToken', {
        tokens: check.unknown.map((tk) => `{${tk}}`).join(', '),
        known: STATS_TOKENS.map((tk) => `{${tk}}`).join(' '),
      });
  await c.interaction.reply({ embeds: [errorEmbed(message)], ephemeral: true });
  return null;
}

async function currentCounts(c: CommandContext, guild: Guild) {
  const tz = await guildTimezone(c.ctx, c.guildId);
  return collectCounts(guild, tz, { guildMembersIntent: c.ctx.intentsEnabled.guildMembers });
}

function humansNote(c: CommandContext): string {
  return c.ctx.intentsEnabled.guildMembers ? '' : `\n${c.t('statschannel.humansNote')}`;
}

function isConfigCacheStale(err: unknown): err is AppError {
  return err instanceof AppError && err.code === 'config_cache_stale';
}

async function saveConfig(
  c: CommandContext,
  patch: Partial<CommunityConfig>,
): Promise<{ ok: true; staleNote: string } | { ok: false }> {
  try {
    await c.ctx.setConfig<CommunityConfig>(c.guildId, patch, { id: c.interaction.user.id, source: 'bot' });
    return { ok: true, staleNote: '' };
  } catch (err) {
    if (isConfigCacheStale(err)) {
      c.ctx.logger.warn(
        { err, guildId: c.guildId },
        'community: stats channel config saved, but cache invalidation failed',
      );
      return { ok: true, staleNote: err.message ? `\n${err.message}` : '' };
    }
    c.ctx.logger.warn({ err, guildId: c.guildId }, 'community: failed to save stats channel config');
    await c.interaction.reply({ embeds: [errorEmbed(c.t('statschannel.configFailed'))], ephemeral: true });
    return { ok: false };
  }
}

async function handleCreate(c: CommandContext): Promise<void> {
  const { interaction, ctx, guildId, t } = c;
  const template = await validateTemplate(c, interaction.options.getString('template', true));
  if (!template) return;
  const category = interaction.options.getChannel('category') as CategoryChannel | null;
  const kind = interaction.options.getString('kind') ?? 'voice';

  const cfg = await c.config<CommunityConfig>();
  if (cfg.statsChannels.length >= MAX_STATS_CHANNELS) {
    await interaction.reply({
      embeds: [errorEmbed(t('statschannel.limit', { max: MAX_STATS_CHANNELS }))],
      ephemeral: true,
    });
    return;
  }

  const guild = interaction.guild;
  const counts = await currentCounts(c, guild);
  const name = renderStatsName(template, counts);

  let created: GuildBasedChannel;
  try {
    if (kind === 'category') {
      created = await guild.channels.create({
        name,
        type: ChannelType.GuildCategory,
        reason: 'Server stats counter',
      });
    } else {
      created = await guild.channels.create({
        name,
        type: ChannelType.GuildVoice,
        parent: category?.id ?? null,
        reason: 'Server stats counter',
        // Visible to everyone, joinable by no one — the channel is just a label in the channel list.
        permissionOverwrites: [{ id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }],
      });
    }
  } catch (err) {
    ctx.logger.warn(
      { guildId, err: err instanceof Error ? err.message : String(err) },
      'community: /statschannel create failed to create the channel',
    );
    const key = isMissingChannelPermission(err)
      ? 'statschannel.createFailed'
      : 'statschannel.createFailedOther';
    await interaction.reply({ embeds: [errorEmbed(t(key))], ephemeral: true });
    return;
  }

  let staleNote = '';
  try {
    await ctx.setConfig<CommunityConfig>(
      guildId,
      { statsChannels: [...cfg.statsChannels, { channelId: created.id, template }] },
      { id: interaction.user.id, source: 'bot' },
    );
  } catch (err) {
    if (isConfigCacheStale(err)) {
      ctx.logger.warn({ err, guildId }, 'community: stats channel saved, but cache invalidation failed');
      staleNote = err.message ? `\n${err.message}` : '';
    } else {
      if (typeof created.delete === 'function') {
        await created.delete('Rolling back a stats channel that was not saved').catch(() => undefined);
      }
      ctx.logger.warn({ err, guildId }, 'community: failed to save a new stats channel');
      await interaction.reply({ embeds: [errorEmbed(t('statschannel.saveFailed'))], ephemeral: true });
      return;
    }
  }

  await interaction.reply({
    embeds: [
      successEmbed(
        t('statschannel.created', { channel: channelMention(created.id) }) + humansNote(c) + staleNote,
      ),
    ],
    ephemeral: true,
  });
}

async function handleAdd(c: CommandContext): Promise<void> {
  const { interaction, t } = c;
  const channel = interaction.options.getChannel('channel', true);
  const template = await validateTemplate(c, interaction.options.getString('template', true));
  if (!template) return;

  if ((await channelPresence(interaction.guild, channel.id)) === 'gone') {
    await interaction.reply({ embeds: [errorEmbed(t('statschannel.channelGone'))], ephemeral: true });
    return;
  }
  const me = interaction.guild.members?.me ?? null;
  if (botHasChannelPermission(channel, me, PermissionFlagsBits.ManageChannels) === false) {
    await interaction.reply({
      embeds: [errorEmbed(t('statschannel.cantManage', { channel: channelMention(channel.id) }))],
      ephemeral: true,
    });
    return;
  }

  const cfg = await c.config<CommunityConfig>();
  if (cfg.statsChannels.some((entry) => entry.channelId === channel.id)) {
    await interaction.reply({
      embeds: [errorEmbed(t('statschannel.alreadyAdded', { channel: channelMention(channel.id) }))],
      ephemeral: true,
    });
    return;
  }
  if (cfg.statsChannels.length >= MAX_STATS_CHANNELS) {
    await interaction.reply({
      embeds: [errorEmbed(t('statschannel.limit', { max: MAX_STATS_CHANNELS }))],
      ephemeral: true,
    });
    return;
  }

  const saved = await saveConfig(c, {
    statsChannels: [...cfg.statsChannels, { channelId: channel.id, template }],
  });
  if (!saved.ok) return;

  const counts = await currentCounts(c, interaction.guild);
  await interaction.reply({
    embeds: [
      successEmbed(
        t('statschannel.added', {
          channel: channelMention(channel.id),
          name: renderStatsName(template, counts),
        }) +
          humansNote(c) +
          saved.staleNote,
      ),
    ],
    ephemeral: true,
  });
}

async function handleRemove(c: CommandContext): Promise<void> {
  const { interaction, t } = c;
  const channel = interaction.options.getChannel('channel', true);
  const cfg = await c.config<CommunityConfig>();
  if (!cfg.statsChannels.some((entry) => entry.channelId === channel.id)) {
    await interaction.reply({
      embeds: [errorEmbed(t('statschannel.notTracked', { channel: channelMention(channel.id) }))],
      ephemeral: true,
    });
    return;
  }
  const saved = await saveConfig(c, {
    statsChannels: cfg.statsChannels.filter((entry) => entry.channelId !== channel.id),
  });
  if (!saved.ok) return;
  await interaction.reply({
    embeds: [
      successEmbed(t('statschannel.removed', { channel: channelMention(channel.id) }) + saved.staleNote),
    ],
    ephemeral: true,
  });
}

async function handleList(c: CommandContext): Promise<void> {
  const { interaction, ctx, guildId, t } = c;
  const cfg = await c.config<CommunityConfig>();
  if (cfg.statsChannels.length === 0) {
    await interaction.reply({
      embeds: [infoEmbed(t('statschannel.listTitle'), t('statschannel.listEmpty'))],
      ephemeral: true,
    });
    return;
  }
  const counts = await currentCounts(c, interaction.guild);
  const lastIso = await ctx.redis.get(statsLastKey(guildId));
  const last = lastIso ? new Date(lastIso) : null;
  const lines: string[] = [];
  for (const entry of cfg.statsChannels) {
    const mention = channelMention(entry.channelId);
    const presence = await channelPresence(interaction.guild, entry.channelId);
    if (presence === 'gone') {
      lines.push(t('statschannel.channelMissing', { channel: mention }));
      continue;
    }
    lines.push(`${mention} — \`${entry.template}\` → **${renderStatsName(entry.template, counts)}**`);
  }
  lines.push(
    t('statschannel.lastRefresh', {
      when:
        last && !Number.isNaN(last.getTime())
          ? time(last, TimestampStyles.RelativeTime)
          : t('statschannel.never'),
      minutes: cfg.statsRefreshMinutes,
    }),
  );
  await interaction.reply({ embeds: [listEmbed(t('statschannel.listTitle'), lines)], ephemeral: true });
}

async function handleRefresh(c: CommandContext): Promise<void> {
  const { interaction, ctx, guildId, t } = c;
  const cfg = await c.config<CommunityConfig>();
  if (cfg.statsChannels.length === 0) {
    await interaction.reply({
      embeds: [infoEmbed(t('statschannel.listTitle'), t('statschannel.listEmpty'))],
      ephemeral: true,
    });
    return;
  }

  const now = new Date();
  const lastIso = await ctx.redis.get(statsLastKey(guildId));
  const last = lastIso ? new Date(lastIso) : null;
  const allowedAt = nextRefreshAllowedAt(last && !Number.isNaN(last.getTime()) ? last : null, now);
  if (allowedAt.getTime() > now.getTime()) {
    await interaction.reply({
      embeds: [
        errorEmbed(t('statschannel.tooSoon', { when: time(allowedAt, TimestampStyles.RelativeTime) })),
      ],
      ephemeral: true,
    });
    return;
  }

  const limit = await ctx.rateLimiter.consume(
    `community:statschannel-refresh:${guildId}`,
    1,
    REFRESH_COOLDOWN_MS,
  );
  if (!limit.allowed) {
    const retryAt = new Date(now.getTime() + limit.resetMs);
    await interaction.reply({
      embeds: [errorEmbed(t('statschannel.tooSoon', { when: time(retryAt, TimestampStyles.RelativeTime) }))],
      ephemeral: true,
    });
    return;
  }

  await interaction.deferReply({ ephemeral: true });
  // renameStatsChannel applies the per-channel Redis budget and does not wait on Discord 429 retries.
  const result = await refreshGuildStats(ctx, interaction.guild, cfg, now);
  const summary = t('statschannel.refreshed', {
    renamed: result.renamed,
    unchanged: result.unchanged,
    dropped: result.dropped,
  });
  const embed = result.missingPermission
    ? errorEmbed(`${summary}\n${t('statschannel.missingPermission')}`)
    : successEmbed(summary + humansNote(c));
  await interaction.editReply({ embeds: [embed] });
}

async function handleInterval(c: CommandContext): Promise<void> {
  const { interaction, t } = c;
  const minutes = interaction.options.getInteger('minutes', true);
  const saved = await saveConfig(c, { statsRefreshMinutes: minutes });
  if (!saved.ok) return;
  await interaction.reply({
    embeds: [successEmbed(t('statschannel.intervalSet', { minutes }) + saved.staleNote)],
    ephemeral: true,
  });
}

export const command: PluginCommand = {
  data,
  requirement: {
    guildOnly: true,
    staffLevel: 'admin',
    botPermissions: [PermissionFlagsBits.ManageChannels],
  },
  async execute(c) {
    const sub = c.interaction.options.getSubcommand(true);
    if (sub === 'create') return handleCreate(c);
    if (sub === 'add') return handleAdd(c);
    if (sub === 'remove') return handleRemove(c);
    if (sub === 'list') return handleList(c);
    if (sub === 'refresh') return handleRefresh(c);
    return handleInterval(c);
  },
};
