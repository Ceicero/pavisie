import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ModalBuilder,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChannelSelectMenuInteraction,
  type EmbedBuilder,
  type Guild,
  type MessageMentionOptions,
  type ModalSubmitInteraction,
  type User,
} from 'discord.js';
import { assertPublicHttpUrl, EMBED_LIMITS, sanitizeEmbedText, SsrfError, truncate } from '@pavisie/core';
import { tagTemplateVars } from '../../community/tags';
import { renderTemplate, type TemplateVars } from '../../roles/engine';
import {
  assertBotPermissions,
  brandEmbed,
  buildCustomId,
  errorEmbed,
  PendingStore,
  type ComponentContext,
  type ComponentHandler,
} from '../../sdk';
import { buildEmbedModal } from '../commands/embed';
import {
  embedPayloadFromJson,
  EmbedPayloadError,
  isPayloadEmpty,
  parseColorHex,
  sanitizeEmbedPayload,
  type EmbedBuilderPayload,
} from '../embed-payload';

const PENDING_TTL_SECONDS = 600;

/** No user, role, or everyone pings. `{mention}` still renders; this is what stops it from notifying anyone. */
const BLOCK_ALL_PINGS: MessageMentionOptions = { parse: [] };

/** Stands in for the invoker's own `{mention}` while `sanitizeEmbedText` strips every other mention. */
const MENTION_SENTINEL = '\uE000pavisie-mention\uE001';

/**
 * Fills `{user}`, `{user.tag}`, `{user.id}`, `{server}`, `{memberCount}`, and `{mention}` for the person
 * running the command. The stored draft is left untouched so Edit still shows the tokens; this runs only
 * when building the preview or the message that is sent. Unknown tokens stay literal. Mention-stripping and
 * truncation run on the rendered text, so a username or server name cannot smuggle `@everyone` or exceed
 * Discord's limits. The invoker's own `{mention}` is kept as a real mention.
 */
function renderForDelivery(payload: EmbedBuilderPayload, user: User, guild: Guild): EmbedBuilderPayload {
  const vars = tagTemplateVars(user, guild);
  return {
    ...payload,
    title: renderField(payload.title, vars, EMBED_LIMITS.title),
    description: renderField(payload.description, vars, EMBED_LIMITS.description),
    footer: renderField(payload.footer, vars, EMBED_LIMITS.footer),
  };
}

function renderField(template: string | undefined, vars: TemplateVars, max: number): string | undefined {
  if (!template) return undefined;
  const rendered = renderTemplate(template, vars);
  const ownMention = /\{mention\}/.test(template) ? String(vars.mention) : undefined;
  const shielded =
    ownMention === undefined
      ? rendered
      : rendered.replace(/<@[!&]?\d+>|@everyone|@here/g, (match) =>
          match === ownMention ? MENTION_SENTINEL : match,
        );
  const stripped = sanitizeEmbedText(shielded, Number.MAX_SAFE_INTEGER);
  const restored = ownMention === undefined ? stripped : stripped.split(MENTION_SENTINEL).join(ownMention);
  const trimmed = restored.trim();
  if (!trimmed) return undefined;
  return truncate(trimmed, max);
}

function buildPreviewEmbed(payload: EmbedBuilderPayload): EmbedBuilder {
  const embed = brandEmbed();
  if (payload.title) embed.setTitle(payload.title);
  if (payload.description) embed.setDescription(payload.description);
  if (payload.footer) embed.setFooter({ text: payload.footer });
  if (payload.imageUrl) embed.setImage(payload.imageUrl);
  const color = parseColorHex(payload.colorHex);
  if (color !== undefined) embed.setColor(color);
  return embed;
}

function buildPreviewComponents(ownerId: string, pendingId: string) {
  const channelSelect = new ChannelSelectMenuBuilder()
    .setCustomId(buildCustomId('utility', 'embed-channel', ownerId, pendingId))
    .setPlaceholder('Send to channel…')
    .setChannelTypes(
      ChannelType.GuildText,
      ChannelType.GuildAnnouncement,
      ChannelType.PublicThread,
      ChannelType.PrivateThread,
      ChannelType.AnnouncementThread,
    );

  const editButton = new ButtonBuilder()
    .setCustomId(buildCustomId('utility', 'embed-edit', ownerId, pendingId))
    .setLabel('Edit')
    .setStyle(ButtonStyle.Secondary);
  const importButton = new ButtonBuilder()
    .setCustomId(buildCustomId('utility', 'embed-import', ownerId, pendingId))
    .setLabel('Import JSON')
    .setStyle(ButtonStyle.Secondary);

  return [
    new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(channelSelect),
    new ActionRowBuilder<ButtonBuilder>().addComponents(editButton, importButton),
  ];
}

async function validateImageUrl(imageUrl: string | undefined): Promise<void> {
  if (!imageUrl) return;
  try {
    await assertPublicHttpUrl(imageUrl);
  } catch (err) {
    const message = err instanceof SsrfError ? err.message : 'That image URL is not allowed.';
    throw new EmbedPayloadError(`Image URL rejected: ${message}`);
  }
}

/** Shared by the "create" and "import" modal submit handlers: sanitize + validate, store, and reply with the preview. */
async function finishModalSubmit(
  c: ComponentContext,
  ownerId: string,
  rawPayload: EmbedBuilderPayload,
): Promise<void> {
  const interaction = c.interaction as unknown as ModalSubmitInteraction<'cached'>;

  let payload: EmbedBuilderPayload;
  try {
    payload = sanitizeEmbedPayload(rawPayload);
    await validateImageUrl(payload.imageUrl);
  } catch (err) {
    const message = err instanceof EmbedPayloadError ? err.message : 'Could not build that embed.';
    await interaction.reply({ embeds: [errorEmbed(message)], ephemeral: true });
    return;
  }

  if (isPayloadEmpty(payload)) {
    await interaction.reply({ embeds: [errorEmbed(c.t('embed.emptyPayload'))], ephemeral: true });
    return;
  }

  const pendingStore = new PendingStore(c.ctx.redis);
  const pendingId = await pendingStore.put(payload, PENDING_TTL_SECONDS);

  await interaction.reply(
    previewMessage(c, ownerId, pendingId, payload, interaction.user, interaction.guild),
  );
}

function previewMessage(
  c: ComponentContext,
  ownerId: string,
  pendingId: string,
  payload: EmbedBuilderPayload,
  user: User,
  guild: Guild,
) {
  return {
    content: c.t('embed.variables'),
    embeds: [buildPreviewEmbed(renderForDelivery(payload, user, guild))],
    components: buildPreviewComponents(ownerId, pendingId),
    allowedMentions: BLOCK_ALL_PINGS,
    ephemeral: true,
  };
}

const createOrEditModalHandler: ComponentHandler = {
  action: 'embed-modal',
  kind: 'modal',
  ownerOnly: true,
  async handler(c) {
    const interaction = c.interaction as unknown as ModalSubmitInteraction<'cached'>;
    const [ownerId] = c.args;

    const raw: EmbedBuilderPayload = {
      title: interaction.fields.getTextInputValue('title') || undefined,
      description: interaction.fields.getTextInputValue('description') || undefined,
      colorHex: interaction.fields.getTextInputValue('colorHex') || undefined,
      imageUrl: interaction.fields.getTextInputValue('imageUrl') || undefined,
      footer: interaction.fields.getTextInputValue('footer') || undefined,
    };

    await finishModalSubmit(c, ownerId as string, raw);
  },
};

const importModalHandler: ComponentHandler = {
  action: 'embed-import-modal',
  kind: 'modal',
  ownerOnly: true,
  async handler(c) {
    const interaction = c.interaction as unknown as ModalSubmitInteraction<'cached'>;
    const [ownerId] = c.args;
    const jsonText = interaction.fields.getTextInputValue('json');

    let payload: EmbedBuilderPayload;
    try {
      payload = embedPayloadFromJson(jsonText);
      await validateImageUrl(payload.imageUrl);
    } catch (err) {
      const message = err instanceof EmbedPayloadError ? err.message : 'Could not import that JSON.';
      await interaction.reply({ embeds: [errorEmbed(message)], ephemeral: true });
      return;
    }

    if (isPayloadEmpty(payload)) {
      await interaction.reply({ embeds: [errorEmbed(c.t('embed.invalidJson'))], ephemeral: true });
      return;
    }

    const pendingStore = new PendingStore(c.ctx.redis);
    const pendingId = await pendingStore.put(payload, PENDING_TTL_SECONDS);

    await interaction.reply(
      previewMessage(c, ownerId as string, pendingId, payload, interaction.user, interaction.guild),
    );
  },
};

const editButtonHandler: ComponentHandler = {
  action: 'embed-edit',
  kind: 'button',
  ownerOnly: true,
  async handler(c) {
    const interaction = c.interaction as unknown as ButtonInteraction<'cached'>;
    const [ownerId, pendingId] = c.args;

    const pendingStore = new PendingStore(c.ctx.redis);
    const payload = pendingId ? await pendingStore.peek<EmbedBuilderPayload>(pendingId) : null;
    if (!payload) {
      await interaction.update({ content: c.t('embed.expired'), embeds: [], components: [] });
      return;
    }

    await interaction.showModal(buildEmbedModal(ownerId as string, pendingId as string, payload));
  },
};

const importButtonHandler: ComponentHandler = {
  action: 'embed-import',
  kind: 'button',
  ownerOnly: true,
  async handler(c) {
    const interaction = c.interaction as unknown as ButtonInteraction<'cached'>;
    const [ownerId, pendingId] = c.args;

    const modal = new ModalBuilder()
      .setCustomId(
        buildCustomId('utility', 'embed-import-modal', ownerId as string, (pendingId as string) ?? 'new'),
      )
      .setTitle('Import embed JSON');

    const jsonInput = new TextInputBuilder()
      .setCustomId('json')
      .setLabel('Embed JSON')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setPlaceholder(
        '{ "title": "...", "description": "...", "color": 5793266, "image": { "url": "..." }, "footer": { "text": "..." } }',
      )
      .setMaxLength(4000);

    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(jsonInput));

    await interaction.showModal(modal);
  },
};

const channelSelectHandler: ComponentHandler = {
  action: 'embed-channel',
  kind: 'select',
  ownerOnly: true,
  async handler(c) {
    const interaction = c.interaction as unknown as ChannelSelectMenuInteraction<'cached'>;
    const [, pendingId] = c.args;

    const pendingStore = new PendingStore(c.ctx.redis);
    const payload = pendingId ? await pendingStore.peek<EmbedBuilderPayload>(pendingId) : null;
    if (!payload) {
      await interaction.update({ content: c.t('embed.expired'), embeds: [], components: [] });
      return;
    }

    const embed = buildPreviewEmbed(renderForDelivery(payload, interaction.user, interaction.guild));
    const channelId = interaction.values[0];
    const channel = await interaction.guild.channels.fetch(channelId).catch(() => null);

    if (!channel || !channel.isTextBased()) {
      await interaction.update({
        content: 'That channel is not a text channel I can send to.',
        embeds: [embed],
        components: interaction.message.components,
        allowedMentions: BLOCK_ALL_PINGS,
      });
      return;
    }

    try {
      assertBotPermissions(
        channel,
        [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks],
        c.t,
      );
    } catch {
      await interaction.update({
        content: `I'm missing permissions to send in <#${channelId}>.`,
        embeds: [embed],
        components: interaction.message.components,
        allowedMentions: BLOCK_ALL_PINGS,
      });
      return;
    }

    await channel.send({ embeds: [embed], allowedMentions: BLOCK_ALL_PINGS });
    c.ctx.logger.info(
      { guildId: c.guildId, channelId, userId: interaction.user.id },
      'utility: embed builder sent a message',
    );

    await interaction.update({
      content: `Sent to <#${channelId}>.`,
      embeds: [embed],
      components: [],
      allowedMentions: BLOCK_ALL_PINGS,
    });
  },
};

export const embedBuilderComponents: ComponentHandler[] = [
  createOrEditModalHandler,
  importModalHandler,
  editButtonHandler,
  importButtonHandler,
  channelSelectHandler,
];
