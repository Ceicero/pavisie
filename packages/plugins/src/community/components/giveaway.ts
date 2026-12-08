import type { ButtonInteraction } from 'discord.js';
import { errorEmbed, successEmbed, type ComponentHandler } from '../../sdk';
import { evaluateGiveawayEligibility } from '../actions';
import { buildGiveawayComponents, buildGiveawayEmbed } from '../render';
import type { GiveawayEligibilityReason } from '../service';

const REASON_MESSAGE: Record<GiveawayEligibilityReason, string> = {
  ended: 'giveaway.reasonEnded',
  missing_role: 'giveaway.reasonMissingRole',
  account_too_new: 'giveaway.reasonAccountTooNew',
  below_min_level: 'giveaway.reasonBelowMinLevel',
};

const enterButton: ComponentHandler = {
  action: 'gw-enter',
  kind: 'button',
  ownerOnly: false,
  async handler(c) {
    const interaction = c.interaction as ButtonInteraction<'cached'>;
    const [giveawayId] = c.args;
    if (!giveawayId) {
      await interaction.reply({ embeds: [errorEmbed(c.t('giveaway.malformedButton'))], ephemeral: true });
      return;
    }

    const giveaway = await c.ctx.prisma.giveaway.findUnique({ where: { id: giveawayId } });
    if (!giveaway) {
      await interaction.reply({ embeds: [errorEmbed(c.t('giveaway.noLongerExists'))], ephemeral: true });
      return;
    }

    const member = interaction.member;
    const eligibility = await evaluateGiveawayEligibility(c.ctx, giveaway, member);
    if (!eligibility.ok) {
      await interaction.reply({
        embeds: [errorEmbed(c.t(REASON_MESSAGE[eligibility.reason]))],
        ephemeral: true,
      });
      return;
    }

    const existing = await c.ctx.prisma.giveawayEntry.findUnique({
      where: { giveawayId_userId: { giveawayId, userId: interaction.user.id } },
    });
    if (existing) {
      await c.ctx.prisma.giveawayEntry.delete({ where: { id: existing.id } });
      await interaction.reply({ embeds: [successEmbed(c.t('giveaway.left'))], ephemeral: true });
    } else {
      await c.ctx.prisma.giveawayEntry.create({ data: { giveawayId, userId: interaction.user.id } });
      await interaction.reply({
        embeds: [successEmbed(c.t('giveaway.entered'))],
        ephemeral: true,
      });
    }

    const entryCount = await c.ctx.prisma.giveawayEntry.count({ where: { giveawayId } });
    await interaction.message
      .edit({
        embeds: [buildGiveawayEmbed(giveaway, entryCount, c.t)],
        components: buildGiveawayComponents(giveaway.id, c.t, giveaway.ended),
      })
      .catch(() => undefined);
  },
};

export const giveawayComponents: ComponentHandler[] = [enterButton];
