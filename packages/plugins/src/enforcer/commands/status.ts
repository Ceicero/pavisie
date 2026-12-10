import type { SlashCommandBuilder } from 'discord.js';
import { assertStaffLevel, discordErrorCode, listEmbed, type CommandContext } from '../../sdk';
import type { EnforcerConfig } from '../manifest';

export function addStatusSubcommand(builder: SlashCommandBuilder): SlashCommandBuilder {
  return builder.addSubcommand((sub) =>
    sub.setName('status').setDescription('Show Enforcer setup status, health, and configuration.'),
  ) as SlashCommandBuilder;
}

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_ROLE = 10011;

type RefState = 'unset' | 'present' | 'missing';

interface RefManager {
  cache: { has(id: string): boolean };
  fetch(id: string): Promise<unknown>;
}

/**
 * Whether a stored role or channel id still exists. A cache miss falls back to a fetch, and only Discord's
 * "unknown" error for that kind of object counts as missing; any other failure (network, permissions, rate
 * limit) is treated as present so the stored mention is still shown.
 */
async function resolveRef(manager: RefManager, id: string | null, unknownCode: number): Promise<RefState> {
  if (!id) return 'unset';
  if (manager.cache.has(id)) return 'present';
  try {
    const found = await manager.fetch(id);
    return found ? 'present' : 'missing';
  } catch (err) {
    return discordErrorCode(err) === unknownCode ? 'missing' : 'present';
  }
}

const NOT_SET = '_Not set — run `/enforcer setup`_';

function describeRef(state: RefState, mention: string, kind: 'role' | 'channel'): string {
  if (state === 'unset') return NOT_SET;
  if (state === 'missing') return `_Configured ${kind} no longer exists — run \`/enforcer setup\`_`;
  return mention;
}

export async function executeStatus(c: CommandContext): Promise<void> {
  assertStaffLevel(c.staffLevel, 'helper', c.t);

  const config = await c.config<EnforcerConfig>();
  const moderationEnabled = await c.ctx.isEnabled(c.guildId, 'moderation');
  const enforcerEnabled = await c.ctx.isEnabled(c.guildId);
  const policyCount = await c.ctx.prisma.enforcerPolicy.count({
    where: { guildId: c.guildId, deletedAt: null, enabled: true },
  });
  const pendingCount = await c.ctx.prisma.enforcerRecord.count({
    where: { guildId: c.guildId, kind: 'FLAG', status: 'PENDING' },
  });

  const guild = c.interaction.guild;
  const [ledgerState, flagState, muteState] = await Promise.all([
    resolveRef(guild.channels, config.ledgerChannelId, UNKNOWN_CHANNEL),
    resolveRef(guild.channels, config.flagChannelId, UNKNOWN_CHANNEL),
    resolveRef(guild.roles, config.muteRoleId, UNKNOWN_ROLE),
  ]);

  const lines = [
    `Enabled: ${enforcerEnabled ? 'Yes' : 'No — run `/plugin enable enforcer`'}`,
    `Moderation plugin: ${moderationEnabled ? 'Enabled ✅' : 'Disabled ❌ — Enforcer decisions cannot execute without it'}`,
    `Message Content intent: ${c.ctx.intentsEnabled.messageContent ? 'Enabled — automatic flagging is active' : 'Disabled — manual flagging only (context menu / `/enforcer flag`)'}`,
    `Ledger channel: ${describeRef(ledgerState, `<#${config.ledgerChannelId}> (${config.ledgerVisibility})`, 'channel')}`,
    `Flag-queue channel: ${describeRef(flagState, `<#${config.flagChannelId}>`, 'channel')}`,
    `Mute role: ${describeRef(muteState, `<@&${config.muteRoleId}>`, 'role')}`,
    `Capture context: ${config.captureContext ? `On (${config.contextBefore} before / ${config.contextAfter} after)` : 'Off — flags carry only a jump link'}`,
    `Auto-flagging: ${config.autoFlagEnabled ? 'On' : 'Off'}`,
    `Exempt staff from auto-flagging: ${config.exemptStaff ? 'Yes' : 'No'}`,
    `AI assist: ${config.aiAssist ? (c.ctx.services.get('ai') ? 'On' : 'On, but the AI plugin is unavailable') : 'Off'}`,
    `Active policies: **${policyCount}**`,
    `Pending flags: **${pendingCount}**`,
    `Allowed decisions: ${config.allowedDecisions.join(', ')}`,
  ];

  await c.interaction.reply({ embeds: [listEmbed(c.t('setup.statusTitle'), lines)], ephemeral: true });
}
