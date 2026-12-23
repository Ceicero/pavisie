import { ChannelType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import type { Prisma } from '@pavisie/database';
import { assertPublicHttpUrl, SsrfError } from '@pavisie/core';
import {
  errorEmbed,
  infoEmbed,
  listEmbed,
  resolveTextChannel,
  successEmbed,
  type CommandContext,
  type PluginCommand,
} from '../../sdk';
import {
  EmbedPayloadError,
  isPayloadEmpty,
  sanitizeEmbedPayload,
  type EmbedBuilderPayload,
} from '../../utility/embed-payload';
import { buildAnnouncementEmbed, cancelAnnouncement, type AnnouncementContent } from '../actions';
import { isInThePast, nonBlank } from '../command-input';
import { parseSchedule } from '../schedule';

const data = new SlashCommandBuilder()
  .setName('announce')
  .setDescription('Schedule announcements.')
  .setDMPermission(false)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand((sub) =>
    sub
      .setName('schedule')
      .setDescription('Schedule an announcement.')
      .addChannelOption((opt) =>
        opt
          .setName('channel')
          .setDescription('Channel to post in')
          .setRequired(true)
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      )
      .addStringOption((opt) =>
        opt
          .setName('when')
          .setDescription('A cron expression, an ISO date/time, or a duration like "10m"/"2h"')
          .setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('message')
          .setDescription('Optional plain-text message to send')
          .setRequired(false)
          .setMaxLength(2000),
      )
      .addStringOption((opt) =>
        opt
          .setName('embed_title')
          .setDescription('Optional embed title')
          .setRequired(false)
          .setMaxLength(256),
      )
      .addStringOption((opt) =>
        opt
          .setName('embed_description')
          .setDescription('Optional embed description')
          .setRequired(false)
          .setMaxLength(4000),
      )
      .addStringOption((opt) =>
        opt
          .setName('embed_color')
          .setDescription('Optional embed hex color (e.g. #5865F2)')
          .setRequired(false)
          .setMaxLength(7),
      )
      .addStringOption((opt) =>
        opt
          .setName('embed_footer')
          .setDescription('Optional embed footer text')
          .setRequired(false)
          .setMaxLength(2048),
      )
      .addStringOption((opt) =>
        opt
          .setName('embed_image')
          .setDescription('Optional embed image URL (https://)')
          .setRequired(false)
          .setMaxLength(500),
      ),
  )
  .addSubcommand((sub) => sub.setName('list').setDescription('List scheduled announcements.'))
  .addSubcommand((sub) =>
    sub
      .setName('cancel')
      .setDescription('Cancel a scheduled announcement.')
      .addStringOption((opt) =>
        opt.setName('id').setDescription('Announcement id').setRequired(true).setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('preview')
      .setDescription('Preview a scheduled announcement.')
      .addStringOption((opt) =>
        opt.setName('id').setDescription('Announcement id').setRequired(true).setAutocomplete(true),
      ),
  );

async function handleSchedule(c: CommandContext): Promise<void> {
  const { interaction, ctx, guildId, t } = c;
  const channel = interaction.options.getChannel('channel', true);
  const when = interaction.options.getString('when', true);
  const message = nonBlank(interaction.options.getString('message') ?? '');

  let embed: EmbedBuilderPayload;
  try {
    embed = sanitizeEmbedPayload({
      title: interaction.options.getString('embed_title'),
      description: interaction.options.getString('embed_description'),
      colorHex: interaction.options.getString('embed_color'),
      footer: interaction.options.getString('embed_footer'),
      imageUrl: interaction.options.getString('embed_image'),
    });
  } catch (err) {
    if (err instanceof EmbedPayloadError) {
      await interaction.reply({ embeds: [errorEmbed(err.message)], ephemeral: true });
      return;
    }
    throw err;
  }

  if (embed.imageUrl) {
    try {
      await assertPublicHttpUrl(embed.imageUrl);
    } catch (err) {
      await interaction.reply({
        embeds: [
          errorEmbed(
            t('announce.badImage', {
              reason: err instanceof SsrfError ? err.message : 'That image URL is not allowed.',
            }),
          ),
        ],
        ephemeral: true,
      });
      return;
    }
  }

  const hasEmbed = !isPayloadEmpty(embed);
  if (!message && !hasEmbed) {
    await interaction.reply({ embeds: [errorEmbed(t('announce.emptyMessage'))], ephemeral: true });
    return;
  }

  const host = ctx.services.get('host');
  const timezone = host ? (await host.getGuildConfig(guildId)).timezone : 'UTC';

  const parsed = parseSchedule(when, timezone);
  if (parsed.kind === 'invalid') {
    await interaction.reply({ embeds: [errorEmbed(parsed.reason)], ephemeral: true });
    return;
  }
  if (parsed.kind === 'at' && isInThePast(parsed.runAt)) {
    await interaction.reply({ embeds: [errorEmbed(t('announce.past'))], ephemeral: true });
    return;
  }

  const targetChannel = await resolveTextChannel(interaction.guild, channel.id);
  if (!targetChannel) {
    await interaction.reply({ embeds: [errorEmbed(t('announce.badChannel'))], ephemeral: true });
    return;
  }

  const content: AnnouncementContent = {
    ...(message ? { content: message } : {}),
    ...(hasEmbed ? { embed } : {}),
  };
  let announcementId: string | null = null;
  try {
    const announcement = await ctx.prisma.scheduledAnnouncement.create({
      data: {
        guildId,
        channelId: channel.id,
        content: content as unknown as Prisma.InputJsonValue,
        cron: parsed.kind === 'cron' ? parsed.cron : null,
        runAt: parsed.kind === 'at' ? parsed.runAt : null,
        createdBy: interaction.user.id,
      },
    });
    announcementId = announcement.id;

    const queue = ctx.queue('announcement-run');
    if (parsed.kind === 'cron') {
      await queue.upsertJobScheduler(
        `ann-${announcement.id}`,
        { pattern: parsed.cron, tz: timezone },
        { name: 'announcement-run', data: { announcementId: announcement.id } },
      );
    } else {
      await queue.add(
        'announcement-run',
        { announcementId: announcement.id },
        { jobId: `ann-${announcement.id}`, delay: Math.max(0, parsed.runAt.getTime() - Date.now()) },
      );
    }
  } catch (err) {
    if (announcementId) {
      await ctx.prisma.scheduledAnnouncement.delete({ where: { id: announcementId } }).catch(() => undefined);
    }
    ctx.logger.warn({ err, guildId }, 'community: failed to schedule an announcement');
    await interaction.reply({ embeds: [errorEmbed(t('announce.scheduleFailed'))], ephemeral: true });
    return;
  }

  const when_ =
    parsed.kind === 'cron'
      ? t('announce.scheduledCron', { cron: parsed.cron })
      : t('announce.scheduledAt', { time: parsed.runAt.toISOString() });
  await interaction.reply({
    embeds: [successEmbed(`${t('announce.scheduled', { channel: `<#${channel.id}>` })} ${when_}`)],
    ephemeral: true,
  });
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

/** Short label for list/autocomplete: plain text, embed title/description, `(embed)`, or `(empty)`. */
export function announcementLabel(body: AnnouncementContent | null): string {
  const labeled = firstNonEmpty(body?.content, body?.embed?.title, body?.embed?.description);
  if (labeled) return labeled;
  if (body?.embed && !isPayloadEmpty(body.embed)) return '(embed)';
  return '(empty)';
}

async function handleList(c: CommandContext): Promise<void> {
  const { interaction, ctx, guildId, t } = c;
  const rows = await ctx.prisma.scheduledAnnouncement.findMany({
    where: { guildId },
    orderBy: { createdAt: 'desc' },
    take: 25,
  });
  if (rows.length === 0) {
    await interaction.reply({
      embeds: [infoEmbed(t('announce.listTitle'), t('announce.listEmpty'))],
      ephemeral: true,
    });
    return;
  }
  const lines = rows.map((a) => {
    const body = a.content as unknown as AnnouncementContent | null;
    const label = announcementLabel(body);
    const preview = label.slice(0, 40);
    const schedule = a.cron
      ? `cron \`${a.cron}\``
      : a.runAt
        ? `once at ${a.runAt.toISOString()}`
        : 'unscheduled';
    return `${a.enabled ? '🟢' : '⚪'} **${preview}${label.length > 40 ? '…' : ''}** in <#${a.channelId}> — ${schedule} · \`${a.id}\``;
  });
  await interaction.reply({ embeds: [listEmbed(t('announce.listTitle'), lines)], ephemeral: true });
}

async function handleCancel(c: CommandContext): Promise<void> {
  const { interaction, ctx, guildId, t } = c;
  const id = interaction.options.getString('id', true);
  const announcement = await ctx.prisma.scheduledAnnouncement.findFirst({ where: { id, guildId } });
  if (!announcement) {
    await interaction.reply({ embeds: [errorEmbed(t('announce.notFound'))], ephemeral: true });
    return;
  }
  await cancelAnnouncement(ctx, announcement.id, announcement.cron);
  await interaction.reply({ embeds: [successEmbed(t('announce.cancelled'))], ephemeral: true });
}

async function handlePreview(c: CommandContext): Promise<void> {
  const { interaction, ctx, guildId, t } = c;
  const id = interaction.options.getString('id', true);
  const announcement = await ctx.prisma.scheduledAnnouncement.findFirst({ where: { id, guildId } });
  if (!announcement) {
    await interaction.reply({ embeds: [errorEmbed(t('announce.notFound'))], ephemeral: true });
    return;
  }
  const body = announcement.content as unknown as AnnouncementContent | null;
  const embed = buildAnnouncementEmbed(body?.embed);
  const text = body?.content?.trim() || undefined;
  if (embed) {
    await interaction.reply({
      ...(text ? { content: text } : {}),
      embeds: [embed],
      ephemeral: true,
    });
    return;
  }
  await interaction.reply({
    embeds: [infoEmbed(t('announce.previewTitle'), text ?? '_Empty_')],
    ephemeral: true,
  });
}

export const command: PluginCommand = {
  data,
  requirement: { staffLevel: 'moderator', guildOnly: true },
  async execute(c) {
    const sub = c.interaction.options.getSubcommand(true);
    if (sub === 'schedule') return handleSchedule(c);
    if (sub === 'list') return handleList(c);
    if (sub === 'cancel') return handleCancel(c);
    return handlePreview(c);
  },
  async autocomplete(c) {
    const focused = c.interaction.options.getFocused(true);
    const query = String(focused.value).toLowerCase();
    const rows = await c.ctx.prisma.scheduledAnnouncement.findMany({
      where: { guildId: c.guildId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const matches = rows
      .filter((a) => {
        const label = announcementLabel(a.content as unknown as AnnouncementContent | null);
        return a.id.includes(query) || label.toLowerCase().includes(query);
      })
      .slice(0, 25);
    await c.interaction.respond(
      matches.map((a) => ({
        name: announcementLabel(a.content as unknown as AnnouncementContent | null).slice(0, 100),
        value: a.id,
      })),
    );
  },
};
