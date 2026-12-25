import {
  ActionRowBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import {
  assertStaffLevel,
  buildCustomId,
  errorEmbed,
  infoEmbed,
  listEmbed,
  successEmbed,
  type AutocompleteContext,
  type CommandContext,
  type PluginCommand,
} from '../../sdk';
import { openEmbedPreview } from '../components/embed-builder';
import type { UtilityConfig } from '../manifest';
import { findSavedEmbed, normalizeSavedEmbedName, removeSavedEmbed, type SavedEmbed } from '../saved-embeds';

const LIST_PREVIEW_MAX = 60;

const data = new SlashCommandBuilder()
  .setName('embed')
  .setDescription('Build a rich embed and preview it before sending.')
  .setDMPermission(false)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
  .addSubcommand((sub) => sub.setName('builder').setDescription('Open the embed builder.'))
  .addSubcommand((sub) => sub.setName('list').setDescription('List saved embeds on this server.'))
  .addSubcommand((sub) =>
    sub
      .setName('load')
      .setDescription('Load a saved embed to preview, edit, or send.')
      .addStringOption((opt) =>
        opt
          .setName('name')
          .setDescription('Saved embed name')
          .setRequired(true)
          .setAutocomplete(true)
          .setMaxLength(32),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('delete')
      .setDescription('Delete a saved embed.')
      .addStringOption((opt) =>
        opt
          .setName('name')
          .setDescription('Saved embed name')
          .setRequired(true)
          .setAutocomplete(true)
          .setMaxLength(32),
      ),
  );

/** Builds the (re-usable) create/edit modal. `pendingId` is `'new'` for a fresh build, or an existing pending id when editing. */
export function buildEmbedModal(
  ownerId: string,
  pendingId: string,
  prefill?: { title?: string; description?: string; colorHex?: string; imageUrl?: string; footer?: string },
): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(buildCustomId('utility', 'embed-modal', ownerId, pendingId))
    .setTitle('Embed builder');

  const titleInput = new TextInputBuilder()
    .setCustomId('title')
    .setLabel('Title')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(256);
  if (prefill?.title) titleInput.setValue(prefill.title);

  const descriptionInput = new TextInputBuilder()
    .setCustomId('description')
    .setLabel('Description')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(4000);
  if (prefill?.description) descriptionInput.setValue(prefill.description);

  const colorInput = new TextInputBuilder()
    .setCustomId('colorHex')
    .setLabel('Color (hex, e.g. #5865F2)')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(7);
  if (prefill?.colorHex) colorInput.setValue(prefill.colorHex);

  const imageInput = new TextInputBuilder()
    .setCustomId('imageUrl')
    .setLabel('Image URL')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(500);
  if (prefill?.imageUrl) imageInput.setValue(prefill.imageUrl);

  const footerInput = new TextInputBuilder()
    .setCustomId('footer')
    .setLabel('Footer text')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(2048);
  if (prefill?.footer) footerInput.setValue(prefill.footer);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(titleInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(descriptionInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(colorInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(imageInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(footerInput),
  );

  return modal;
}

function requireStaffIfConfigured(c: CommandContext, config: UtilityConfig): void {
  if (config.embedBuilderStaffOnly) {
    assertStaffLevel(c.staffLevel, 'helper', c.t);
  }
}

function savedEmbedPreview(embed: SavedEmbed): string {
  const raw = embed.title || embed.description || embed.footer || embed.imageUrl || '';
  if (raw.length <= LIST_PREVIEW_MAX) return raw;
  return `${raw.slice(0, LIST_PREVIEW_MAX - 1)}…`;
}

function listLine(embed: SavedEmbed): string {
  const preview = savedEmbedPreview(embed);
  return preview ? `\`${embed.name}\` — ${preview}` : `\`${embed.name}\``;
}

function payloadFromSaved(embed: SavedEmbed) {
  return {
    title: embed.title,
    description: embed.description,
    colorHex: embed.colorHex,
    imageUrl: embed.imageUrl,
    footer: embed.footer,
  };
}

async function handleBuilder(c: CommandContext): Promise<void> {
  await c.interaction.showModal(buildEmbedModal(c.interaction.user.id, 'new'));
}

async function handleList(c: CommandContext, config: UtilityConfig): Promise<void> {
  if (config.savedEmbeds.length === 0) {
    await c.interaction.reply({
      embeds: [infoEmbed(c.t('embed.listTitle', { count: 0 }), c.t('embed.listEmpty'))],
      ephemeral: true,
    });
    return;
  }

  const lines = config.savedEmbeds.map(listLine);
  await c.interaction.reply({
    embeds: [listEmbed(c.t('embed.listTitle', { count: config.savedEmbeds.length }), lines)],
    ephemeral: true,
  });
}

async function handleLoad(c: CommandContext, config: UtilityConfig): Promise<void> {
  const rawName = c.interaction.options.getString('name', true);
  const saved = findSavedEmbed(config.savedEmbeds, rawName);
  if (!saved) {
    await c.interaction.reply({
      embeds: [errorEmbed(c.t('embed.notFound', { name: normalizeSavedEmbedName(rawName) }))],
      ephemeral: true,
    });
    return;
  }
  await openEmbedPreview(c, payloadFromSaved(saved));
}

async function handleDelete(c: CommandContext, config: UtilityConfig): Promise<void> {
  const rawName = c.interaction.options.getString('name', true);
  const normalized = normalizeSavedEmbedName(rawName);
  const { removed, next } = removeSavedEmbed(config.savedEmbeds, rawName);
  if (!removed) {
    await c.interaction.reply({
      embeds: [errorEmbed(c.t('embed.notFound', { name: normalized }))],
      ephemeral: true,
    });
    return;
  }

  await c.ctx.setConfig<UtilityConfig>(
    c.guildId,
    { savedEmbeds: next },
    { id: c.interaction.user.id, source: 'bot' },
  );
  await c.interaction.reply({
    embeds: [successEmbed(c.t('embed.deleted', { name: normalized }))],
    ephemeral: true,
  });
}

async function handleAutocomplete(c: AutocompleteContext): Promise<void> {
  const focused = c.interaction.options.getFocused(true);
  if (focused.name !== 'name') {
    await c.interaction.respond([]);
    return;
  }

  const query = String(focused.value).toLowerCase();
  const config = await c.config<UtilityConfig>();
  const matches = config.savedEmbeds
    .filter(
      (embed) =>
        embed.name.includes(query) || (embed.title ? embed.title.toLowerCase().includes(query) : false),
    )
    .slice(0, 25);
  await c.interaction.respond(matches.map((embed) => ({ name: embed.name, value: embed.name })));
}

export const command: PluginCommand = {
  data,
  requirement: { discordPermissions: [PermissionFlagsBits.ManageMessages], guildOnly: true },
  async execute(c) {
    const config = await c.config<UtilityConfig>();
    requireStaffIfConfigured(c, config);

    const sub = c.interaction.options.getSubcommand(true);
    if (sub === 'builder') return handleBuilder(c);
    if (sub === 'list') return handleList(c, config);
    if (sub === 'load') return handleLoad(c, config);
    if (sub === 'delete') return handleDelete(c, config);

    await c.interaction.reply({ embeds: [errorEmbed(c.t('errors.unknownSubcommand'))], ephemeral: true });
  },
  async autocomplete(c) {
    await handleAutocomplete(c);
  },
};
