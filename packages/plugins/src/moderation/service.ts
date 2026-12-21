import { randomUUID } from 'node:crypto';
import {
  ChannelType,
  PermissionFlagsBits,
  type EmbedBuilder,
  type Guild,
  type GuildMember,
  type GuildTextBasedChannel,
  type User,
} from 'discord.js';
import {
  AppError,
  AuditAction,
  EMBED_LIMITS,
  NotFoundError,
  PermissionError,
  ValidationError,
  redisKey,
  sanitizeEmbedText,
} from '@pavisie/core';
import { discordErrorCode } from '../sdk/discord-errors';
import {
  nextCaseNumber,
  withNextCaseNumber,
  writeAudit,
  type WriteAuditInput,
  type ModerationAppeal,
  type ModerationCase,
  type ModerationCaseType,
  type ModerationNote,
  type ModerationWarning,
} from '@pavisie/database';
import {
  buildCustomId,
  resolveTextChannel,
  safeDm,
  type CreateModerationCaseInput,
  type ExportCasesOptions,
  type ExportCasesResult,
  type ListCasesInput,
  type ListCasesResult,
  type ModerationService,
  type OpenAppealInput,
  type OpenAppealResult,
  type PluginContext,
  type TimeoutInput,
  type WarnInput,
} from '../sdk';
import { toCsv } from './csv';
import { evaluateEscalation } from './escalation';
import { toInputJsonValue } from './json';
import {
  buildAppealDecisionEmbed,
  buildAppealEmbed,
  buildCaseDmEmbed,
  buildCaseLogEmbed,
  buildCaseNotAppliedEmbed,
  caseTypeLabel,
} from './embeds';
import type { EscalationRule, ModerationConfig } from './manifest';
import { filterMessagesForPurge, type PurgeCandidateMessage } from './purge';

// In-flight lock only (not the "already applied" record — that's the durable `effectsAppliedAt` DB column) —
// just long enough to keep two overlapping `appeal-sync` ticks from racing on the same appeal.
/**
 * Long enough for a DM, a member fetch and a timeout lift even when discord.js is queueing behind a 429. The
 * lease also carries an owner token, so an expired holder can never delete the next holder's lease.
 */
const APPEAL_SYNC_LOCK_TTL_MS = 5 * 60_000;

/** Deletes a lease only if it still holds the caller's token. */
const RELEASE_LEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

/**
 * Per-(guild, member) ban lease. `ban()` applies the Discord ban before it records the case, so a temp-ban expiry that
 * looks for a newer case in that gap would lift the brand-new ban. Both sides hold this lease across their span (two
 * Discord round trips plus a DB write at most), so the expiry either sees the new case or runs before the ban starts.
 */
// 30s (as the warn-escalation and enforcer decide locks) covers a DM, two Discord calls and a DB write with room for a
// rate-limit wait. A holder slower than that can lose it: release is compare-and-delete, so it never removes the next
// holder's lease, and the temp-ban expiry calls `lease.renew()` right before it unbans, so it never lifts a ban on a
// lease it no longer holds. `ban()` renews after its Discord ban too: if its lease lapsed during the DM or the ban call
// (e.g. a long rate-limit wait), an expiry may have taken it and lifted the new ban, so it takes the lease again and
// re-applies the ban before writing the case (see `reapplyBanAfterLostLease`).
const BAN_LEASE_TTL_MS = 30_000;
/** Extends the lease only if `ARGV[1]` (the caller's owner token) still holds it. Returns 1 if renewed, else 0. */
const RENEW_LEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0
`;
/** A moderator's ban waits this long for an in-flight expiry lift (one Discord call) rather than failing. */
const BAN_LEASE_WAIT_MS = 3_000;
const BAN_LEASE_RETRY_MS = 100;
/** Discord's "Unknown Ban": the user is not banned in this guild. */
const UNKNOWN_BAN = 10026;

/** Handed to the `withBanLease` callback. */
export interface BanLease {
  /** False when `failOpen` ran the callback without a lease (Redis errored), so `renew()` says nothing. */
  readonly held: boolean;
  /**
   * Confirms this caller still holds the lease (owner token unchanged) and, if so, resets its TTL. Resolves `false`
   * when the lease has expired or another holder now has it. Rejects if Redis errors. When `failOpen` ran the callback
   * without a lease, always resolves `false`.
   */
  renew(): Promise<boolean>;
}

/** What `settleBanLease` needs to finish a ban whose lease may have lapsed. */
export interface BanLeaseSettleOptions<T> {
  guildId: string;
  targetId: string;
  /** Applies the ban again, without deleting messages a second time. */
  reapply: () => Promise<unknown>;
  /** Whether the member is banned now; `null` when that could not be read. */
  isBanned: () => Promise<boolean | null>;
  /** The guild's highest case number before the ban started. */
  sinceCaseNumber: number;
  /** Writes the case. */
  record: () => Promise<T>;
}

export interface BanLeaseOptions {
  /** How long to keep retrying a held lease before giving up. Default 0: fail at once and let the caller retry. */
  waitMs?: number;
  /**
   * When Redis itself errors, run unleased (logged) instead of failing. For moderator actions that must not depend on
   * Redis. This side is then unprotected, but the expiry side fails closed (and BullMQ needs Redis to run it at all).
   */
  failOpen?: boolean;
}

// `warn()` serializes insert-then-count-then-escalate per (guildId, targetId) — see `acquireWarnEscalationLock`'s
// doc comment. Unlike the enforcer decide lock (`enforcer/service.ts`), which rejects a second concurrent decider
// outright, a second concurrent warn must still succeed — it just waits its turn — so this retries on contention
// instead of failing on the first NX miss. TTL matches the enforcer decide lock's 30s (the locked span can
// include a full escalated Discord action — timeout/kick/ban — plus its own case creation and DM, not just the
// warning insert+count).
const WARN_ESCALATION_LOCK_TTL_MS = 30_000;
const WARN_ESCALATION_LOCK_RETRY_MS = 20;
const WARN_ESCALATION_LOCK_MAX_ATTEMPTS = 50; // ~1s worst-case wait before degrading to unlocked.

/** What `runEscalation` fired, surfaced from `warn()` so a caller (the Enforcer plugin) can bookkeep it too. */
export interface EscalationOutcome {
  rule: EscalationRule;
  case: ModerationCase;
}

/** Minimal shape used to build a DM before a kick/ban/softban actually happens (see `sendCaseDmToUser` callers). */
type PreDmCase = Pick<ModerationCase, 'type' | 'reason' | 'caseNumber'>;

/** A guild text channel that carries its own permission overwrites (i.e. everything except threads). */
type ManageableChannel = Extract<GuildTextBasedChannel, { permissionOverwrites: unknown }>;

/** What the bot needs to rewrite a channel's overwrites (`lock`/`unlock`) — notably *not* SendMessages. */
const OVERWRITE_REQUIRED_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ManageRoles,
] as const;

/** What the bot needs to change a channel's own settings (`slowmode`). */
const CHANNEL_SETTINGS_REQUIRED_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ManageChannels,
] as const;

/** Exactly the allow bits `lock()` grants the bot — used to recognise (and only then remove) its own overwrite. */
const BOT_LOCK_ALLOW_BITS = PermissionFlagsBits.SendMessages | PermissionFlagsBits.SendMessagesInThreads;

/** Case types whose affected user is worth DMing (excludes channel-level/administrative/self-explanatory types). */
const DM_ELIGIBLE_TYPES = new Set<ModerationCaseType>([
  'WARN',
  'TIMEOUT',
  'UNTIMEOUT',
  'KICK',
  'BAN',
  'UNBAN',
  'SOFTBAN',
  'QUARANTINE',
]);

export interface KickInput {
  guildId: string;
  targetId: string;
  moderatorId: string;
  reason?: string;
  evidenceUrls?: string[];
  source: CreateModerationCaseInput['source'];
  dmUser?: boolean;
}

export interface BanInput extends KickInput {
  deleteMessageSeconds?: number;
  durationMs?: number;
}

export type SoftbanInput = BanInput;

export interface UnbanInput {
  guildId: string;
  targetId: string;
  moderatorId: string;
  reason?: string;
  source: CreateModerationCaseInput['source'];
}

export interface UnbanOptions {
  /**
   * Set only by a caller already running inside `withBanLease` for this member (the temp-ban expiry). Every other
   * unban takes the lease itself, so it cannot land between a ban's Discord call and its case write.
   */
  callerHoldsBanLease?: boolean;
}

/** Error code `unban()` throws when Discord lifted the ban but the UNBAN case is still waiting to be written. */
export const UNBAN_RECORD_PENDING = 'unban_record_pending';

/** A `record-unban` job: an unban Discord has already applied, whose case and audit row could not be written. */
export interface RecordUnbanJobData {
  /** The id the UNBAN case gets, chosen before the first write, so no number of retries can record it twice. */
  caseId: string;
  /** ISO time the ban was lifted on Discord. */
  liftedAt: string;
  guildId: string;
  targetId: string;
  moderatorId: string;
  reason?: string;
  source: CreateModerationCaseInput['source'];
}

/** Marks a case the `record-unban` job wrote after the fact. */
const RECORDED_LATE = { recordedLate: true } as const;

function isRecordedLate(metadata: unknown): boolean {
  return (metadata as { recordedLate?: unknown } | null)?.recordedLate === true;
}

/** Lets a caller fix the case's identity up front instead of taking the database defaults. */
interface CreateCaseOptions {
  id?: string;
  createdAt?: Date;
}

export interface PurgeInput {
  guildId: string;
  channelId: string;
  moderatorId: string;
  count: number;
  userId?: string;
  contains?: string;
  reason?: string;
  source: CreateModerationCaseInput['source'];
}

export interface PurgeResult {
  case: ModerationCase;
  deletedCount: number;
}

export interface ChannelActionInput {
  guildId: string;
  channelId: string;
  moderatorId: string;
  reason?: string;
  source: CreateModerationCaseInput['source'];
}

export interface SlowmodeInput extends ChannelActionInput {
  seconds: number | null;
}

export interface NickInput {
  guildId: string;
  targetId: string;
  moderatorId: string;
  nickname: string | null;
  reason?: string;
  source: CreateModerationCaseInput['source'];
}

export interface RoleActionInput {
  guildId: string;
  targetId: string;
  roleId: string;
  moderatorId: string;
  reason?: string;
  source: CreateModerationCaseInput['source'];
  remove?: boolean;
}

export interface AddNoteInput {
  guildId: string;
  userId: string;
  authorId: string;
  content: string;
}

export interface ListWarningsInput {
  guildId: string;
  /** Omit to list active warnings guild-wide (`/mod warnings` with no user given). */
  userId?: string;
  activeOnly?: boolean;
}

export interface DecideAppealInput {
  guildId: string;
  appealId: string;
  accept: boolean;
  reviewerId: string;
  decisionNote?: string;
}

/**
 * Business logic for the `moderation` plugin (SPEC.md §B). Every Discord side effect is best-effort and never
 * throws out past the record it's attached to — a failed mod-log post or DM never rolls back or masks the case
 * itself (the database row is the source of truth).
 */
export class ModerationServiceImpl implements ModerationService {
  constructor(private readonly ctx: PluginContext) {}

  // ---------------------------------------------------------------------
  // Config helpers
  // ---------------------------------------------------------------------

  private async getModConfig(guildId: string): Promise<ModerationConfig> {
    return this.ctx.getConfig<ModerationConfig>(guildId);
  }

  /** Reads the core `GuildConfig` via the host service (registered by every bot process before any plugin loads). */
  private async getCoreGuildConfig(guildId: string) {
    const host = this.ctx.services.get('host');
    if (!host) {
      const fallback: {
        modLogChannelId: string | null;
        appealsChannelId: string | null;
        staffChannelId: string | null;
        dmOnModeration: boolean;
      } = { modLogChannelId: null, appealsChannelId: null, staffChannelId: null, dmOnModeration: true };
      return fallback;
    }
    return host.getGuildConfig(guildId);
  }

  private async resolveModLogChannelId(guildId: string): Promise<string | null> {
    const [config, guildConfig] = await Promise.all([
      this.getModConfig(guildId),
      this.getCoreGuildConfig(guildId),
    ]);
    return config.modLogChannelId ?? guildConfig.modLogChannelId;
  }

  private async resolveAppealsChannelId(guildId: string): Promise<string | null> {
    const [config, guildConfig] = await Promise.all([
      this.getModConfig(guildId),
      this.getCoreGuildConfig(guildId),
    ]);
    return config.appealsChannelId ?? guildConfig.appealsChannelId ?? guildConfig.staffChannelId;
  }

  /** DM gating per ARCHITECTURE.md §7.5: both the core "DM on moderation" toggle and this plugin's own toggle must allow it. */
  private async dmAllowed(guildId: string): Promise<boolean> {
    const [config, guildConfig] = await Promise.all([
      this.getModConfig(guildId),
      this.getCoreGuildConfig(guildId),
    ]);
    return config.dmOnAction && guildConfig.dmOnModeration;
  }

  private async fetchGuild(guildId: string): Promise<Guild> {
    try {
      return await this.ctx.client.guilds.fetch(guildId);
    } catch {
      throw new NotFoundError('The bot is not in that server (or the server id is invalid).');
    }
  }

  private async fetchMember(guild: Guild, userId: string): Promise<GuildMember> {
    try {
      return await guild.members.fetch(userId);
    } catch {
      throw new NotFoundError('That user is not a member of this server.');
    }
  }

  private async fetchUser(userId: string): Promise<User | null> {
    try {
      return await this.ctx.client.users.fetch(userId);
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------
  // Mod-log + DM
  // ---------------------------------------------------------------------

  private async postModLog(row: ModerationCase): Promise<void> {
    await this.postModLogEmbed(row.guildId, buildCaseLogEmbed(row));
  }

  private async postModLogEmbed(guildId: string, embed: EmbedBuilder): Promise<void> {
    const channelId = await this.resolveModLogChannelId(guildId);
    if (!channelId) return;
    const guild = await this.fetchGuild(guildId);
    const channel = await resolveTextChannel(guild, channelId);
    if (!channel) return;
    await channel.send({ embeds: [embed] });
  }

  /**
   * `createCase` posts the case to the mod log and the logging plugin before the caller applies the action on
   * Discord (the Enforcer's mute records its case first so a crash can never leave an unrecorded mute). When
   * that action then fails, both channels would otherwise keep showing a mute that never happened. This posts
   * a follow-up to each, pointing back at the case number. Best-effort, like the original posts: it never throws.
   */
  async reportCaseNotApplied(row: ModerationCase, detail: string): Promise<void> {
    try {
      await this.postModLogEmbed(row.guildId, buildCaseNotAppliedEmbed(row, detail));
    } catch (err) {
      this.warnQuietly(
        { err: String(err), caseId: row.id },
        'moderation: failed to post not-applied mod-log embed',
      );
    }

    try {
      const logging = this.ctx.services.get('logging');
      if (logging) {
        await logging.log(row.guildId, 'moderation.action', {
          actorId: row.moderatorId,
          targetId: row.targetId,
          title: `Case #${row.caseNumber} — Not applied`,
          description: sanitizeEmbedText(detail, EMBED_LIMITS.description),
          fields: [{ name: 'Type', value: row.type, inline: true }],
        });
      }
    } catch (err) {
      this.warnQuietly({ err: String(err), caseId: row.id }, 'moderation: logging.log failed');
    }
  }

  private warnQuietly(context: Record<string, unknown>, message: string): void {
    try {
      this.ctx.logger.warn(context, message);
    } catch {
      // A failing logger must not turn a best-effort notice into an error.
    }
  }

  /** Sends a case DM to a live `User` object (must be fetched before removing them from the guild, for kick/ban). */
  private async sendCaseDmToUser(user: User, row: PreDmCase, guildName: string): Promise<boolean> {
    const result = await safeDm(user, { embeds: [buildCaseDmEmbed(row, guildName)] });
    if (!result.sent) {
      this.ctx.logger.info(
        { userId: user.id, caseNumber: row.caseNumber, error: result.error },
        'moderation: DM notification failed (not fatal)',
      );
    }
    return result.sent;
  }

  private async maybeDmForCase(row: ModerationCase): Promise<boolean> {
    if (!DM_ELIGIBLE_TYPES.has(row.type)) return false;
    if (!(await this.dmAllowed(row.guildId))) return false;
    const user = await this.fetchUser(row.targetId);
    if (!user) return false;
    const guild = this.ctx.client.guilds.cache.get(row.guildId);
    return this.sendCaseDmToUser(user, row, guild?.name ?? 'the server');
  }

  // ---------------------------------------------------------------------
  // ServiceMap.moderation contract
  // ---------------------------------------------------------------------

  async createCase(
    input: CreateModerationCaseInput,
    options: CreateCaseOptions = {},
  ): Promise<ModerationCase> {
    const expiresAt = input.durationMs ? new Date(Date.now() + input.durationMs) : null;

    // The case and its audit row are written in ONE transaction: a case can never exist without exactly one
    // audit row, nor an audit row without its case. Everything after this (mod-log post, logging, DM, expiry
    // job) is best-effort and can fail without touching the record.
    const row = await withNextCaseNumber(this.ctx.prisma, input.guildId, (caseNumber) =>
      this.ctx.prisma.$transaction(async (tx) => {
        const created = await tx.moderationCase.create({
          data: {
            ...(options.id ? { id: options.id } : {}),
            ...(options.createdAt ? { createdAt: options.createdAt } : {}),
            guildId: input.guildId,
            caseNumber,
            type: input.type,
            targetId: input.targetId,
            moderatorId: input.moderatorId,
            reason: input.reason?.trim() || null,
            evidenceUrls: input.evidenceUrls ?? [],
            durationMs: input.durationMs ?? null,
            expiresAt,
            source: input.source,
            metadata: toInputJsonValue(input.metadata ?? {}),
          },
        });
        await writeAudit(tx, {
          guildId: created.guildId,
          actorId: created.moderatorId,
          actorType: input.source === 'BOT' ? 'user' : 'system',
          action: AuditAction.ModerationCaseCreate,
          targetType: 'moderation_case',
          targetId: created.id,
          after: { type: created.type, targetId: created.targetId, caseNumber: created.caseNumber },
          reason: created.reason ?? undefined,
          source: auditSourceFor(input.source),
        });
        return created;
      }),
    );

    // ROLE_ADD cases with a duration (e.g. the `enforcer` plugin's timed MUTE) are not otherwise scheduled by
    // any caller — `timeout()`/`ban()` schedule their own expiry explicitly, but a generic `createCase` caller
    // has no other way to get a timed role removed automatically. `scheduleExpiry` is a no-op when
    // `durationMs` is unset, and BullMQ dedupes on `jobId: case-<id>` so this can never double-schedule.
    if (row.type === 'ROLE_ADD' && row.durationMs) {
      await this.scheduleExpiry(row);
    }

    await this.postModLog(row).catch((err: unknown) =>
      this.ctx.logger.warn({ err: String(err), caseId: row.id }, 'moderation: failed to post mod-log embed'),
    );

    const logging = this.ctx.services.get('logging');
    if (logging) {
      await logging
        .log(row.guildId, 'moderation.action', {
          actorId: row.moderatorId,
          targetId: row.targetId,
          title: `Case #${row.caseNumber} — ${caseTypeLabel(row.type)}`,
          description: row.reason ?? undefined,
          fields: [{ name: 'Type', value: row.type, inline: true }],
        })
        .catch((err: unknown) =>
          this.ctx.logger.warn({ err: String(err) }, 'moderation: logging.log failed'),
        );
    }

    this.ctx.events.emit('moderation.caseCreated', {
      guildId: row.guildId,
      caseId: row.id,
      caseNumber: row.caseNumber,
      type: row.type,
      targetId: row.targetId,
      moderatorId: row.moderatorId,
      reason: row.reason ?? undefined,
    });

    let dmSent = false;
    if (input.dmUser !== false) {
      // Reads config before DMing; a config read failing here must not turn a recorded case into an error.
      dmSent = await this.maybeDmForCase(row).catch((err: unknown) => {
        this.ctx.logger.warn({ err: String(err), caseId: row.id }, 'moderation: case DM failed (not fatal)');
        return false;
      });
    }
    if (dmSent !== row.dmSent) {
      await this.ctx.prisma.moderationCase
        .update({ where: { id: row.id }, data: { dmSent } })
        .catch(() => undefined);
    }

    return { ...row, dmSent };
  }

  /**
   * Records the case (and its audit row) for an action Discord has ALREADY applied. If that write fails, the
   * action happened with no record, so this logs everything needed to reconstruct it before rethrowing.
   */
  private async recordAppliedAction(
    input: CreateModerationCaseInput,
    options: CreateCaseOptions = {},
  ): Promise<ModerationCase> {
    try {
      return await this.createCase(input, options);
    } catch (err) {
      this.ctx.logger.error(
        {
          err: String(err),
          guildId: input.guildId,
          type: input.type,
          targetId: input.targetId,
          moderatorId: input.moderatorId,
          source: input.source,
        },
        'moderation: action was applied on Discord but its case and audit row could not be written',
      );
      throw err;
    }
  }

  /**
   * The interface's declared return type stays plain `ModerationCase` (`ServiceMap.moderation.warn` in
   * sdk/services.ts) — this widened return type is a covariant override: still fully assignable back to that
   * interface, but lets the Enforcer plugin (which calls this through `ctx.services.get('moderation')`, typed
   * as the interface) read the optional `escalation` field via its own local mirror of `EscalationOutcome`
   * rather than a blind cast. See `enforcer/service.ts`'s `WarnEscalationOutcome`.
   */
  async warn(input: WarnInput): Promise<ModerationCase & { escalation?: EscalationOutcome }> {
    const row = await this.createCase({
      guildId: input.guildId,
      type: 'WARN',
      targetId: input.targetId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      source: input.source,
      dmUser: input.dmUser,
    });

    const escalation = await this.insertWarningAndEscalate(input, row.id);
    return escalation ? { ...row, escalation } : row;
  }

  /**
   * BUG FIX: inserting the warning row, counting active warnings, and evaluating the escalation ladder must
   * happen as one serialized sequence per (guild, user) — otherwise two concurrent `/mod warn` calls can both
   * insert before either counts, so both then see the same post-both total and a rung strictly between the
   * old and new counts never fires at all (`evaluateEscalation` only matches an EXACT count). A short-lived Redis
   * lock (`acquireWarnEscalationLock`, same NX/PX + try/finally convention as the Enforcer's decide lock in
   * `enforcer/service.ts`) makes the sequence atomic across concurrent callers; once serialized, the count
   * advances one at a time and exact-match escalation is correct again.
   */
  private async insertWarningAndEscalate(
    input: WarnInput,
    caseId: string,
  ): Promise<EscalationOutcome | null> {
    const lockKey = await this.acquireWarnEscalationLock(input.guildId, input.targetId);
    let rule: EscalationRule | null;
    try {
      await this.ctx.prisma.moderationWarning.create({
        data: {
          guildId: input.guildId,
          userId: input.targetId,
          caseId,
          moderatorId: input.moderatorId,
          reason: input.reason?.trim() || null,
        },
      });

      // The WARN case (and its audit row) is already recorded. If choosing the rung fails, skip escalation for
      // this warning rather than reporting the warn as failed: a moderator retrying a "failed" warn would record
      // the same warning twice.
      rule = await this.selectEscalation(input.guildId, input.targetId).catch((err: unknown) => {
        this.ctx.logger.error(
          { err: String(err), guildId: input.guildId, targetId: input.targetId, caseId },
          'moderation: could not evaluate the escalation ladder; warning recorded without escalation',
        );
        return null;
      });
    } finally {
      if (lockKey) await this.ctx.redis.del(lockKey).catch(() => undefined);
    }

    // Deliberately outside the lock: only choosing the rung has to be serialized. Carrying out the punishment
    // means a Discord round trip plus a DM, which can take seconds — holding the lock across that would make
    // every other warn for this member wait it out, and any that gave up waiting would count unserialized and
    // reintroduce the skipped-rung bug this lock exists to prevent.
    if (!rule) return null;
    return this.executeEscalation(rule, input.guildId, input.targetId, input.moderatorId, input.source);
  }

  private warnEscalationLockKey(guildId: string, userId: string): string {
    return redisKey('moderation', 'warn-escalation-lock', guildId, userId);
  }

  /**
   * Acquires the per-(guild, user) warn-escalation lock, retrying on contention rather than failing on the
   * first miss — unlike the enforcer decide lock, a second concurrent warn must still succeed, just after the
   * first finishes its insert-count-escalate sequence. Returns `null` (degrading safely: the warning is still
   * recorded, escalation just isn't guaranteed race-free for this call) if the lock can't be acquired within
   * the retry budget — a genuine Redis error, or contention that outlasts it — rather than blocking the warn
   * forever or dropping it.
   */
  private async acquireWarnEscalationLock(guildId: string, userId: string): Promise<string | null> {
    const lockKey = this.warnEscalationLockKey(guildId, userId);
    const holder = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    for (let attempt = 0; attempt < WARN_ESCALATION_LOCK_MAX_ATTEMPTS; attempt++) {
      try {
        const acquired = await this.ctx.redis.set(lockKey, holder, 'PX', WARN_ESCALATION_LOCK_TTL_MS, 'NX');
        if (acquired === 'OK') return lockKey;
      } catch (err) {
        this.ctx.logger.warn(
          { err: String(err), guildId, userId },
          'moderation: warn-escalation lock acquisition errored — proceeding unlocked',
        );
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, WARN_ESCALATION_LOCK_RETRY_MS));
    }
    this.ctx.logger.warn(
      { guildId, userId },
      'moderation: warn-escalation lock contended past the retry budget — proceeding unlocked',
    );
    return null;
  }

  /** The rung this warning lands on, if any. Counting and evaluating must run under the warn-escalation lock. */
  private async selectEscalation(guildId: string, targetId: string): Promise<EscalationRule | null> {
    const activeCount = await this.ctx.prisma.moderationWarning.count({
      where: { guildId, userId: targetId, active: true },
    });
    const config = await this.getModConfig(guildId);
    return evaluateEscalation(activeCount, config.escalations);
  }

  /** Carries out an escalation rung. Runs unlocked; a failure is logged and never fails the warning itself. */
  private async executeEscalation(
    rule: EscalationRule,
    guildId: string,
    targetId: string,
    moderatorId: string,
    source: CreateModerationCaseInput['source'],
  ): Promise<EscalationOutcome | null> {
    const reason = `Automatic escalation: reached ${rule.warnings} active warning(s).`;
    try {
      let escalatedCase: ModerationCase | null = null;
      if (rule.action === 'timeout' && rule.durationMs) {
        escalatedCase = await this.timeout({
          guildId,
          targetId,
          moderatorId,
          durationMs: rule.durationMs,
          reason,
          source,
        });
      } else if (rule.action === 'kick') {
        escalatedCase = await this.kick({ guildId, targetId, moderatorId, reason, source });
      } else if (rule.action === 'ban') {
        escalatedCase = await this.ban({
          guildId,
          targetId,
          moderatorId,
          reason,
          source,
          durationMs: rule.durationMs,
        });
      }
      return escalatedCase ? { rule, case: escalatedCase } : null;
    } catch (err) {
      this.ctx.logger.error(
        { err: String(err), guildId, targetId, rule },
        'moderation: automatic escalation action failed',
      );
      return null;
    }
  }

  async timeout(input: TimeoutInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const member = await this.fetchMember(guild, input.targetId);
    await member.timeout(input.durationMs, input.reason);

    const row = await this.recordAppliedAction({
      guildId: input.guildId,
      type: 'TIMEOUT',
      targetId: input.targetId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      durationMs: input.durationMs,
      source: input.source,
      dmUser: input.dmUser,
    });

    await this.scheduleExpiry(row);
    return row;
  }

  async untimeout(input: {
    guildId: string;
    targetId: string;
    moderatorId: string;
    reason?: string;
    source: CreateModerationCaseInput['source'];
    dmUser?: boolean;
  }): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const member = await this.fetchMember(guild, input.targetId);
    await member.timeout(null, input.reason);
    // Discord has already applied this. Marking the older case expired is bookkeeping and must not stop the
    // new case from being recorded.
    await this.markExpiredForActiveTimeout(input.guildId, input.targetId).catch((err: unknown) =>
      this.ctx.logger.warn(
        { err: String(err), guildId: input.guildId, targetId: input.targetId },
        'moderation: could not mark the earlier case expired',
      ),
    );

    return this.recordAppliedAction({
      guildId: input.guildId,
      type: 'UNTIMEOUT',
      targetId: input.targetId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      source: input.source,
      dmUser: input.dmUser,
    });
  }

  private async markExpiredForActiveTimeout(guildId: string, targetId: string): Promise<void> {
    await this.ctx.prisma.moderationCase.updateMany({
      where: { guildId, targetId, type: 'TIMEOUT', expiredAt: null, deletedAt: null },
      data: { expiredAt: new Date() },
    });
  }

  private async scheduleExpiry(row: ModerationCase): Promise<void> {
    if (!row.durationMs) return;
    try {
      await this.ctx
        .queue('expire')
        // BullMQ rejects a custom job id containing `:` unless it has exactly three segments
        // (`Job.validateOptions`), so every jobId in this repo uses `-` as the separator.
        .add(
          'expire',
          { caseId: row.id },
          {
            jobId: `case-${row.id}`,
            delay: row.durationMs,
            attempts: 5,
            backoff: { type: 'exponential', delay: 30_000 },
          },
        );
    } catch (err) {
      this.ctx.logger.error(
        { err: String(err), caseId: row.id },
        'moderation: failed to schedule expiry job',
      );
    }
  }

  getCase(guildId: string, caseNumber: number): Promise<ModerationCase | null> {
    return this.ctx.prisma.moderationCase.findUnique({
      where: { guildId_caseNumber: { guildId, caseNumber } },
    });
  }

  getCaseByNumber(guildId: string, caseNumber: number): Promise<ModerationCase | null> {
    return this.getCase(guildId, caseNumber);
  }

  async listCases(input: ListCasesInput): Promise<ListCasesResult> {
    const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
    const offset = decodeOffsetCursor(input.cursor);

    const rows = await this.ctx.prisma.moderationCase.findMany({
      where: {
        guildId: input.guildId,
        deletedAt: null,
        ...(input.targetId ? { targetId: input.targetId } : {}),
        ...(input.moderatorId ? { moderatorId: input.moderatorId } : {}),
        ...(input.type ? { type: input.type } : {}),
      },
      orderBy: { caseNumber: 'desc' },
      skip: offset,
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    return { items, nextCursor: hasMore ? encodeOffsetCursor(offset + limit) : null };
  }

  async exportCases(guildId: string, opts?: ExportCasesOptions): Promise<ExportCasesResult> {
    const rows = await this.ctx.prisma.moderationCase.findMany({
      where: { guildId, deletedAt: null, ...(opts?.since ? { createdAt: { gte: opts.since } } : {}) },
      orderBy: { caseNumber: 'desc' },
      take: 10_000,
    });

    const csv = toCsv(
      rows.map((row) => ({
        caseNumber: row.caseNumber,
        type: row.type,
        targetId: row.targetId,
        moderatorId: row.moderatorId,
        reason: row.reason ?? '',
        durationMs: row.durationMs ?? '',
        source: row.source,
        createdAt: row.createdAt.toISOString(),
      })),
      ['caseNumber', 'type', 'targetId', 'moderatorId', 'reason', 'durationMs', 'source', 'createdAt'],
    );

    return { csv, count: rows.length };
  }

  // ---------------------------------------------------------------------
  // Kick / ban / softban / unban
  // ---------------------------------------------------------------------

  async kick(input: KickInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const member = await this.fetchMember(guild, input.targetId);
    const user = member.user;

    let dmSent = false;
    if (input.dmUser !== false && (await this.dmAllowed(input.guildId))) {
      const hintedCaseNumber = await nextCaseNumber(this.ctx.prisma, input.guildId);
      dmSent = await this.sendCaseDmToUser(
        user,
        { type: 'KICK', caseNumber: hintedCaseNumber, reason: input.reason ?? null },
        guild.name,
      );
    }

    await member.kick(input.reason);

    const row = await this.recordAppliedAction({
      guildId: input.guildId,
      type: 'KICK',
      targetId: input.targetId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      evidenceUrls: input.evidenceUrls,
      source: input.source,
      dmUser: false,
    });

    return dmSent ? this.markDmSent(row) : row;
  }

  private async markDmSent(row: ModerationCase): Promise<ModerationCase> {
    await this.ctx.prisma.moderationCase
      .update({ where: { id: row.id }, data: { dmSent: true } })
      .catch(() => undefined);
    return { ...row, dmSent: true };
  }

  async ban(input: BanInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const user = (await this.fetchUser(input.targetId)) ?? undefined;

    let dmSent = false;
    // The latest case number before the ban, so a re-apply can tell whether an unban was recorded after it started.
    const sinceCaseNumber = await this.latestCaseNumber(input.guildId);
    // The lease covers the DM, the Discord ban and the case write, so a concurrent temp-ban expiry cannot look
    // between the ban and its case, and a ban that gives up on a busy lease has not already told the user.
    const row = await this.withBanLease(
      input.guildId,
      input.targetId,
      async (lease) => {
        if (user && input.dmUser !== false && (await this.dmAllowed(input.guildId))) {
          const hintedCaseNumber = await nextCaseNumber(this.ctx.prisma, input.guildId);
          dmSent = await this.sendCaseDmToUser(
            user,
            { type: 'BAN', caseNumber: hintedCaseNumber, reason: input.reason ?? null },
            guild.name,
          );
        }

        await guild.bans.create(input.targetId, {
          reason: input.reason,
          deleteMessageSeconds: input.deleteMessageSeconds ?? 0,
        });

        const record = () =>
          this.recordAppliedAction({
            guildId: input.guildId,
            type: 'BAN',
            targetId: input.targetId,
            moderatorId: input.moderatorId,
            reason: input.reason,
            evidenceUrls: input.evidenceUrls,
            durationMs: input.durationMs,
            source: input.source,
            dmUser: false,
          });

        return this.settleBanLease(lease, {
          guildId: input.guildId,
          targetId: input.targetId,
          reapply: () => guild.bans.create(input.targetId, { reason: input.reason, deleteMessageSeconds: 0 }),
          isBanned: () => this.memberIsBanned(guild, input.targetId),
          sinceCaseNumber,
          record,
        });
      },
      { waitMs: BAN_LEASE_WAIT_MS, failOpen: true },
    );

    if (input.durationMs) {
      await this.scheduleExpiry(row);
    }

    return dmSent ? this.markDmSent(row) : row;
  }

  /**
   * After `ban()`'s Discord ban: true if its lease is still held (TTL reset for the case write), or if there is no
   * lease to check (fail-open) or Redis errored on the renew, both of which keep `ban()`'s fail-open policy.
   */
  private async banLeaseStillHeld(lease: BanLease, guildId: string, targetId: string): Promise<boolean> {
    if (!lease.held) return true;
    try {
      return await lease.renew();
    } catch (err) {
      this.ctx.logger.warn(
        { err: String(err), guildId, targetId },
        'moderation: could not renew the ban lease after the Discord ban; recording the case anyway',
      );
      return true;
    }
  }

  /** The highest case number in the guild right now (0 when there are none, or when it cannot be read). */
  private async latestCaseNumber(guildId: string): Promise<number> {
    try {
      const result = await this.ctx.prisma.moderationCase.aggregate({
        where: { guildId },
        _max: { caseNumber: true },
      });
      return result._max.caseNumber ?? 0;
    } catch {
      return 0;
    }
  }

  /**
   * Whether the member is currently banned. `false` only when Discord says so (Unknown Ban); any other failure to
   * read the ban list is `null`, which callers treat as "unknown" and fail open.
   */
  private async memberIsBanned(guild: Guild, targetId: string): Promise<boolean | null> {
    try {
      await guild.bans.fetch(targetId);
      return true;
    } catch (err) {
      if (discordErrorCode(err) === UNKNOWN_BAN) return false;
      this.ctx.logger.warn(
        { err: String(err), guildId: guild.id, targetId },
        'moderation: could not check whether the member is banned; continuing as if they were',
      );
      return null;
    }
  }

  /**
   * Whether the ban should be put back after its lease lapsed. It should not when a moderator unbanned the member
   * meanwhile: a newer UNBAN case that did not come from the automatic temp-ban expiry, or the member is not banned
   * and no automatic expiry recorded an unban. An automatic expiry lifting the ban is exactly what the re-apply is
   * for, so it never blocks it. Fails open (re-apply) when the case table cannot be read.
   */
  private async shouldReapplyBan(
    guildId: string,
    targetId: string,
    sinceCaseNumber: number,
    isBanned: () => Promise<boolean | null>,
  ): Promise<boolean> {
    let newerUnbans: { source: string; metadata: unknown }[];
    try {
      newerUnbans = await this.ctx.prisma.moderationCase.findMany({
        where: { guildId, targetId, type: 'UNBAN', deletedAt: null, caseNumber: { gt: sinceCaseNumber } },
        select: { source: true, metadata: true },
      });
    } catch (err) {
      this.ctx.logger.warn(
        { err: String(err), guildId, targetId },
        'moderation: could not check for a newer unban; continuing',
      );
      return true;
    }
    // A case the `record-unban` job wrote late has a new number but describes an unban from before this ban.
    newerUnbans = newerUnbans.filter((row) => row.source === 'SYSTEM' || !isRecordedLate(row.metadata));
    if (newerUnbans.some((row) => row.source !== 'SYSTEM')) return false;
    if (newerUnbans.length === 0 && (await isBanned()) === false) return false;
    return true;
  }

  /** True if a BAN case for this member was recorded after case number `sinceCaseNumber`. Fails open (false). */
  private async bannedSince(guildId: string, targetId: string, sinceCaseNumber: number): Promise<boolean> {
    try {
      const row = await this.ctx.prisma.moderationCase.findFirst({
        where: { guildId, targetId, type: 'BAN', deletedAt: null, caseNumber: { gt: sinceCaseNumber } },
        select: { id: true },
      });
      return row !== null;
    } catch (err) {
      this.ctx.logger.warn(
        { err: String(err), guildId, targetId },
        'moderation: could not check for a newer ban; continuing',
      );
      return false;
    }
  }

  /**
   * Shared by `ban()` and the Enforcer's BAN: after the Discord ban, confirm the lease is still held and record the
   * case. If it lapsed, a temp-ban expiry may have taken it and lifted the ban just applied, so take the lease again
   * (waiting for an in-flight expiry) and re-apply the ban without deleting messages a second time, unless an unban
   * was recorded since the ban started or the member is no longer banned. The Discord ban already happened, so every
   * failure here still records the case and logs for a moderator to check; nothing here throws to the caller except
   * the record itself.
   */
  async settleBanLease<T>(lease: BanLease, options: BanLeaseSettleOptions<T>): Promise<T> {
    if (await this.banLeaseStillHeld(lease, options.guildId, options.targetId)) return options.record();
    return this.reapplyBanAfterLostLease(options);
  }

  private async reapplyBanAfterLostLease<T>(options: BanLeaseSettleOptions<T>): Promise<T> {
    const { guildId, targetId, record } = options;
    const meta = { guildId, targetId };
    this.ctx.logger.warn(
      meta,
      'moderation: ban lease lapsed before the case was recorded; re-applying the ban',
    );
    try {
      return await this.withBanLease(
        guildId,
        targetId,
        async () => {
          const skip = !(await this.shouldReapplyBan(
            guildId,
            targetId,
            options.sinceCaseNumber,
            options.isBanned,
          ));
          if (skip) {
            this.ctx.logger.warn(
              meta,
              'moderation: not re-applying the ban after its lease lapsed; the member was unbanned or is not banned',
            );
          } else {
            try {
              await options.reapply();
            } catch (err) {
              this.ctx.logger.error(
                { ...meta, err: String(err) },
                'moderation: could not re-apply a ban after its lease lapsed; check the member is still banned',
              );
            }
          }
          return record();
        },
        { waitMs: BAN_LEASE_WAIT_MS, failOpen: true },
      );
    } catch (err) {
      if (!(err instanceof AppError && err.code === 'ban_lease_busy')) throw err;
      this.ctx.logger.error(
        meta,
        'moderation: ban lease still busy after it lapsed; recording the case, check the member is still banned',
      );
      return record();
    }
  }

  /**
   * Runs `fn` while holding the (guild, member) ban lease: SET NX PX with an owner token, released by
   * compare-and-delete (same helper as the appeal lease). `ban()` holds it across the Discord ban and the case
   * write; the temp-ban expiry holds it across its newer-case check and `unban()`, which it calls with
   * `callerHoldsBanLease` so it cannot self-block. A moderator's `unban()` takes it too. If the lease cannot be had
   * within `waitMs`, throws a retryable `ban_lease_busy` error.
   */
  async withBanLease<T>(
    guildId: string,
    userId: string,
    fn: (lease: BanLease) => Promise<T>,
    opts: BanLeaseOptions = {},
  ): Promise<T> {
    const key = redisKey('moderation', 'ban-lease', guildId, userId);
    const token = randomUUID();
    const deadline = Date.now() + (opts.waitMs ?? 0);
    for (;;) {
      let acquired: string | null;
      try {
        acquired = await this.ctx.redis.set(key, token, 'PX', BAN_LEASE_TTL_MS, 'NX');
      } catch (err) {
        if (!opts.failOpen) throw err;
        this.ctx.logger.warn(
          { err: String(err), guildId, userId },
          'moderation: ban lease unavailable; continuing without it',
        );
        return fn({ held: false, renew: async () => false });
      }
      if (acquired === 'OK') break;
      if (Date.now() >= deadline) {
        throw new AppError(
          'ban_lease_busy',
          'Another ban action on this member is still in progress. Try again in a moment.',
          { status: 409, expose: true },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, BAN_LEASE_RETRY_MS));
    }
    const lease: BanLease = {
      held: true,
      renew: async () =>
        (await this.ctx.redis.eval(RENEW_LEASE_SCRIPT, 1, key, token, String(BAN_LEASE_TTL_MS))) === 1,
    };
    try {
      return await fn(lease);
    } finally {
      await this.ctx.redis.eval(RELEASE_LEASE_SCRIPT, 1, key, token).catch(() => undefined);
    }
  }

  async softban(input: SoftbanInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const user = (await this.fetchUser(input.targetId)) ?? undefined;

    let dmSent = false;
    const sinceCaseNumber = await this.latestCaseNumber(input.guildId);
    // Held across the DM, create, remove and the case write: if the cleanup unban fails, the BAN case written below
    // must exist before a temp-ban expiry can check for it, and a softban that gives up on a busy lease has not
    // already told the user.
    return this.withBanLease(
      input.guildId,
      input.targetId,
      async (lease) => {
        if (user && input.dmUser !== false && (await this.dmAllowed(input.guildId))) {
          const hintedCaseNumber = await nextCaseNumber(this.ctx.prisma, input.guildId);
          dmSent = await this.sendCaseDmToUser(
            user,
            { type: 'SOFTBAN', caseNumber: hintedCaseNumber, reason: input.reason ?? null },
            guild.name,
          );
        }

        await guild.bans.create(input.targetId, {
          reason: input.reason ?? 'Softban',
          deleteMessageSeconds: input.deleteMessageSeconds ?? 86400,
        });

        // A softban ends with the member unbanned, so a lapsed lease is never answered by banning again. What it can
        // cost is the cleanup unban lifting a ban that another action applied in the meantime: if the lease lapsed,
        // take it again and leave a newer ban in place instead of lifting it.
        let skipCleanupUnban = false;
        if (!(await this.banLeaseStillHeld(lease, input.guildId, input.targetId))) {
          skipCleanupUnban = await this.softbanKeepsNewerBan(input, sinceCaseNumber);
        }

        if (!skipCleanupUnban) {
          try {
            await guild.bans.remove(input.targetId, 'Softban cleanup — automatic unban after message purge.');
          } catch (err) {
            // The ban went through but the automatic unban did not: the member is now BANNED. Record exactly that, as
            // a BAN case, so the record matches Discord and `/mod unban` (or a temp-ban expiry) finds it.
            const row = await this.recordAppliedAction({
              guildId: input.guildId,
              type: 'BAN',
              targetId: input.targetId,
              moderatorId: input.moderatorId,
              reason: input.reason,
              evidenceUrls: input.evidenceUrls,
              source: input.source,
              dmUser: false,
              metadata: { softban: true, softbanUnbanFailed: true },
            });
            if (dmSent) await this.markDmSent(row);
            this.ctx.logger.warn(
              { err: String(err), guildId: input.guildId, caseId: row.id },
              'moderation: softban unban failed; member left banned and recorded as a BAN case',
            );
            throw new AppError(
              'softban_unban_failed',
              `The member was banned and their recent messages were deleted, but the automatic unban failed, so they are still banned (case #${row.caseNumber}). Use \`/mod unban\` to lift it.`,
              { status: 502, expose: true },
            );
          }
        }

        // Confirm the lease once more before the case write; a lapse here only needs a log line.
        if (!(await this.banLeaseStillHeld(lease, input.guildId, input.targetId))) {
          this.ctx.logger.warn(
            { guildId: input.guildId, targetId: input.targetId },
            'moderation: ban lease lapsed before the softban case was recorded; recording it anyway',
          );
        }

        const row = await this.recordAppliedAction({
          guildId: input.guildId,
          type: 'SOFTBAN',
          targetId: input.targetId,
          moderatorId: input.moderatorId,
          reason: input.reason,
          evidenceUrls: input.evidenceUrls,
          source: input.source,
          dmUser: false,
          ...(skipCleanupUnban ? { metadata: { softban: true, softbanUnbanSkipped: true } } : {}),
        });
        if (dmSent) await this.markDmSent(row);

        if (skipCleanupUnban) {
          throw new AppError(
            'softban_newer_ban_kept',
            `The member's recent messages were deleted, but they were banned again by another action, so they remain banned (case #${row.caseNumber}). Use \`/mod unban\` if that is not intended.`,
            { status: 409, expose: true },
          );
        }
        return row;
      },
      { waitMs: BAN_LEASE_WAIT_MS, failOpen: true },
    );
  }

  /**
   * After a softban's lease lapsed: true if a newer ban should be left in place instead of running the cleanup unban.
   * Takes the lease again (waiting for an in-flight action) and looks for a BAN case recorded since the softban
   * started. Every failure means "no newer ban found", so the cleanup unban runs as it always did.
   */
  private async softbanKeepsNewerBan(input: SoftbanInput, sinceCaseNumber: number): Promise<boolean> {
    const meta = { guildId: input.guildId, targetId: input.targetId };
    this.ctx.logger.warn(meta, 'moderation: ban lease lapsed during a softban; checking for a newer ban');
    try {
      return await this.withBanLease(
        input.guildId,
        input.targetId,
        () => this.bannedSince(input.guildId, input.targetId, sinceCaseNumber),
        { waitMs: BAN_LEASE_WAIT_MS, failOpen: true },
      );
    } catch (err) {
      this.ctx.logger.error(
        { ...meta, err: String(err) },
        'moderation: could not re-take the ban lease during a softban; running the cleanup unban',
      );
      return false;
    }
  }

  /**
   * Lifts the Discord ban, closes the member's open BAN cases and records an UNBAN case. Unless the caller already
   * holds the member's ban lease, this takes it (waiting briefly for an in-flight ban or expiry), so a moderator's
   * unban cannot land between another ban's Discord call and its case write, which would leave that BAN case open
   * on an unbanned member. Fails open when Redis errors, like `ban()`.
   *
   * If the ban is lifted but the case cannot be written, the write is handed to the `record-unban` job and this
   * throws `UNBAN_RECORD_PENDING`: running the unban again would only get Unknown Ban from Discord.
   */
  async unban(input: UnbanInput, options: UnbanOptions = {}): Promise<ModerationCase> {
    if (options.callerHoldsBanLease) return this.unbanUnderLease(input);
    return this.withBanLease(input.guildId, input.targetId, () => this.unbanUnderLease(input), {
      waitMs: BAN_LEASE_WAIT_MS,
      failOpen: true,
    });
  }

  private async unbanUnderLease(input: UnbanInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    await guild.bans.remove(input.targetId, input.reason);
    const liftedAt = new Date();
    const caseId = randomUUID();
    // Discord has already applied this. Marking the older case expired is bookkeeping and must not stop the
    // new case from being recorded.
    await this.markExpiredForActiveBan(input.guildId, input.targetId).catch((err: unknown) =>
      this.ctx.logger.warn(
        { err: String(err), guildId: input.guildId, targetId: input.targetId },
        'moderation: could not mark the earlier case expired',
      ),
    );

    try {
      return await this.recordAppliedAction(this.unbanCaseInput(input), { id: caseId });
    } catch (err) {
      const queued = await this.queueUnbanRecord({
        caseId,
        liftedAt: liftedAt.toISOString(),
        guildId: input.guildId,
        targetId: input.targetId,
        moderatorId: input.moderatorId,
        reason: input.reason,
        source: input.source,
      });
      if (!queued) throw err;
      throw new AppError(
        UNBAN_RECORD_PENDING,
        'The member was unbanned, but the case could not be saved yet. The bot will keep trying to record it, so there is no need to unban them again.',
        { status: 503, expose: true },
      );
    }
  }

  private unbanCaseInput(input: UnbanInput): CreateModerationCaseInput {
    return {
      guildId: input.guildId,
      type: 'UNBAN',
      targetId: input.targetId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      source: input.source,
      dmUser: false,
    };
  }

  /** Hands an unban's missing record to the `record-unban` job. False (logged) when it could not be queued. */
  private async queueUnbanRecord(data: RecordUnbanJobData): Promise<boolean> {
    try {
      await this.ctx.queue('record-unban').add('record-unban', data, {
        jobId: `unban-${data.caseId}`,
        // Doubling from 10s, the last retry is about 5.7 hours after the first run, to outlast a database outage.
        delay: 10_000,
        attempts: 12,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: true,
      });
      return true;
    } catch (err) {
      this.ctx.logger.error(
        { err: String(err), guildId: data.guildId, targetId: data.targetId },
        'moderation: could not queue the missing unban record',
      );
      return false;
    }
  }

  /**
   * Writes the UNBAN case and audit row for an unban Discord applied earlier, and closes the BAN cases it lifted.
   * Safe to repeat: a case that is already there (an earlier attempt, or a first write that committed although its
   * reply was lost) is not written again. Never touches Discord, so a ban placed since then stays in place, and its
   * BAN case stays open because only cases from before the unban are closed.
   *
   * Runs under the member's ban lease, so it never interleaves with a ban or unban in progress. A busy lease or a
   * failed write throws, and the job is retried. The case is marked `recordedLate` so `shouldReapplyBan` does not
   * take it for a fresh unban.
   */
  async recordLiftedBan(data: RecordUnbanJobData): Promise<void> {
    const { guildId, targetId } = data;
    const liftedAt = new Date(data.liftedAt);
    await this.withBanLease(
      guildId,
      targetId,
      async () => {
        const existing = await this.ctx.prisma.moderationCase.findUnique({
          where: { id: data.caseId },
          select: { id: true },
        });
        if (!existing) {
          await this.createCase(
            { ...this.unbanCaseInput(data), metadata: RECORDED_LATE },
            { id: data.caseId, createdAt: liftedAt },
          );
        }
        await this.ctx.prisma.moderationCase.updateMany({
          where: {
            guildId,
            targetId,
            type: 'BAN',
            expiredAt: null,
            deletedAt: null,
            createdAt: { lte: liftedAt },
          },
          data: { expiredAt: liftedAt },
        });
      },
      { waitMs: BAN_LEASE_WAIT_MS },
    );
  }

  private async markExpiredForActiveBan(guildId: string, targetId: string): Promise<void> {
    await this.ctx.prisma.moderationCase.updateMany({
      where: { guildId, targetId, type: 'BAN', expiredAt: null, deletedAt: null },
      data: { expiredAt: new Date() },
    });
  }

  // ---------------------------------------------------------------------
  // Purge / channel actions / nickname / roles
  // ---------------------------------------------------------------------

  async purge(input: PurgeInput): Promise<PurgeResult> {
    const guild = await this.fetchGuild(input.guildId);
    const channel = await resolveTextChannel(guild, input.channelId);
    if (!channel) {
      throw new ValidationError("I can't send/view messages in that channel.");
    }

    const fetched = await channel.messages.fetch({ limit: 100 });
    const now = Date.now();
    const byId = new Map(fetched.map((m) => [m.id, m]));
    const candidates: PurgeCandidateMessage[] = fetched.map((m) => ({
      id: m.id,
      authorId: m.author.id,
      authorIsBot: m.author.bot,
      content: m.content,
      ageMs: now - m.createdTimestamp,
    }));
    const selected = filterMessagesForPurge(candidates, {
      userId: input.userId,
      contains: input.contains,
      limit: input.count,
    });
    const toDelete = selected
      .map((m) => byId.get(m.id))
      .filter((m): m is NonNullable<typeof m> => Boolean(m));

    let deletedCount = 0;
    if (toDelete.length > 0) {
      const deleted = await channel.bulkDelete(toDelete, true);
      deletedCount = deleted.size;
    }

    const row = await this.recordAppliedAction({
      guildId: input.guildId,
      type: 'PURGE',
      targetId: input.userId ?? input.moderatorId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      source: input.source,
      dmUser: false,
      metadata: {
        count: deletedCount,
        channelId: input.channelId,
        filteredByUser: Boolean(input.userId),
        filteredByContent: Boolean(input.contains),
      },
    });

    return { case: row, deletedCount };
  }

  /**
   * Resolves a channel for a channel-*management* action (lock/unlock/slowmode). Unlike `resolveTextChannel`
   * this never asks whether the bot can *speak* in the channel: `lock()` denies SendMessages on `@everyone`,
   * which Discord applies to the bot too, so a send-based guard would make a locked channel unlockable.
   */
  private async resolveManageableChannel(
    guild: Guild,
    channelId: string,
    required: readonly bigint[],
  ): Promise<GuildTextBasedChannel | null> {
    let channel;
    try {
      channel = await guild.channels.fetch(channelId);
    } catch {
      return null;
    }
    if (!channel || !channel.isTextBased() || channel.type === ChannelType.GuildStageVoice) {
      return null;
    }

    const botMember = guild.members.me;
    if (!botMember) return null;

    const perms = channel.permissionsFor(botMember);
    if (!perms || !perms.has(required)) return null;

    return channel;
  }

  /**
   * Drops the send-allow `lock()` gave the bot — but only when that overwrite is *exactly* what `lock()` wrote.
   * Anything richer (hub-setup grants the bot View/Send/Embed in staff channels) predates the lock and is not
   * ours to delete.
   */
  private async clearBotLockOverwrite(channel: ManageableChannel, reason?: string): Promise<void> {
    const botMember = channel.guild.members.me;
    if (!botMember) return;

    const existing = channel.permissionOverwrites.cache.get(botMember.id);
    if (!existing || existing.deny.bitfield !== 0n || existing.allow.bitfield !== BOT_LOCK_ALLOW_BITS) {
      return;
    }
    await channel.permissionOverwrites.delete(botMember, reason);
  }

  async lock(input: ChannelActionInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const channel = await this.resolveManageableChannel(
      guild,
      input.channelId,
      OVERWRITE_REQUIRED_PERMISSIONS,
    );
    if (!channel || !('permissionOverwrites' in channel))
      throw new ValidationError('That channel cannot be locked.');

    // The `@everyone` deny below hits the bot as well (it is deliberately never Administrator), which would
    // leave it unable to unlock, purge or post a mod-log embed here. Take the explicit allow for ourselves
    // first, so if the deny then fails the channel is merely still unlocked rather than locked against us.
    const botMember = guild.members.me;
    if (botMember) {
      await channel.permissionOverwrites.edit(
        botMember,
        { SendMessages: true, SendMessagesInThreads: true },
        { reason: input.reason },
      );
    }
    await channel.permissionOverwrites.edit(
      guild.roles.everyone,
      { SendMessages: false, SendMessagesInThreads: false },
      { reason: input.reason },
    );

    return this.recordAppliedAction({
      guildId: input.guildId,
      type: 'LOCK',
      targetId: input.channelId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      source: input.source,
      dmUser: false,
      metadata: { channelId: input.channelId },
    });
  }

  async unlock(input: ChannelActionInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const channel = await this.resolveManageableChannel(
      guild,
      input.channelId,
      OVERWRITE_REQUIRED_PERMISSIONS,
    );
    if (!channel || !('permissionOverwrites' in channel))
      throw new ValidationError('That channel cannot be unlocked.');
    await channel.permissionOverwrites.edit(
      guild.roles.everyone,
      { SendMessages: null, SendMessagesInThreads: null },
      { reason: input.reason },
    );
    // The channel is unlocked at this point. Dropping the bot's own leftover allow is cleanup only: if it fails,
    // the unlock still happened and must still be recorded.
    await this.clearBotLockOverwrite(channel, input.reason).catch((err: unknown) =>
      this.ctx.logger.warn(
        { err: String(err), guildId: input.guildId, channelId: input.channelId },
        'moderation: channel unlocked but the bot could not remove its own lock overwrite',
      ),
    );

    return this.recordAppliedAction({
      guildId: input.guildId,
      type: 'UNLOCK',
      targetId: input.channelId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      source: input.source,
      dmUser: false,
      metadata: { channelId: input.channelId },
    });
  }

  async slowmode(input: SlowmodeInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const channel = await this.resolveManageableChannel(
      guild,
      input.channelId,
      CHANNEL_SETTINGS_REQUIRED_PERMISSIONS,
    );
    if (!channel || !('setRateLimitPerUser' in channel))
      throw new ValidationError('Slowmode cannot be set on that channel.');
    await channel.setRateLimitPerUser(input.seconds ?? 0, input.reason);

    return this.recordAppliedAction({
      guildId: input.guildId,
      type: 'SLOWMODE',
      targetId: input.channelId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      source: input.source,
      dmUser: false,
      metadata: { channelId: input.channelId, seconds: input.seconds ?? 0 },
    });
  }

  async nick(input: NickInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const member = await this.fetchMember(guild, input.targetId);
    await member.setNickname(input.nickname, input.reason);

    return this.recordAppliedAction({
      guildId: input.guildId,
      type: 'NICK',
      targetId: input.targetId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      source: input.source,
      dmUser: false,
      metadata: { nickname: input.nickname },
    });
  }

  async roleAction(input: RoleActionInput): Promise<ModerationCase> {
    const guild = await this.fetchGuild(input.guildId);
    const member = await this.fetchMember(guild, input.targetId);
    if (input.remove) {
      await member.roles.remove(input.roleId, input.reason);
    } else {
      await member.roles.add(input.roleId, input.reason);
    }

    return this.recordAppliedAction({
      guildId: input.guildId,
      type: input.remove ? 'ROLE_REMOVE' : 'ROLE_ADD',
      targetId: input.targetId,
      moderatorId: input.moderatorId,
      reason: input.reason,
      source: input.source,
      dmUser: false,
      metadata: { roleId: input.roleId },
    });
  }

  // ---------------------------------------------------------------------
  // Notes & warnings
  // ---------------------------------------------------------------------

  addNote(input: AddNoteInput): Promise<ModerationNote> {
    return this.ctx.prisma.moderationNote.create({
      data: {
        guildId: input.guildId,
        userId: input.userId,
        authorId: input.authorId,
        content: input.content.trim(),
      },
    });
  }

  listNotes(guildId: string, userId: string): Promise<ModerationNote[]> {
    return this.ctx.prisma.moderationNote.findMany({
      where: { guildId, userId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  listWarnings(input: ListWarningsInput): Promise<ModerationWarning[]> {
    return this.ctx.prisma.moderationWarning.findMany({
      where: {
        guildId: input.guildId,
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.activeOnly ? { active: true } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  /**
   * Clears one active warning (or, if `warningId` is omitted, every active warning for the user). Clearing
   * warnings changes what the escalation ladder does next, so it is audited — in the same transaction as the
   * change, and only when something was actually cleared.
   */
  async clearWarnings(
    guildId: string,
    userId: string,
    clearedBy: string,
    warningId?: string,
  ): Promise<number> {
    return this.ctx.prisma.$transaction(async (tx) => {
      const result = await tx.moderationWarning.updateMany({
        where: { guildId, userId, active: true, ...(warningId ? { id: warningId } : {}) },
        data: { active: false, clearedAt: new Date(), clearedBy },
      });
      if (result.count > 0) {
        await writeAudit(tx, {
          guildId,
          actorId: clearedBy,
          actorType: 'user',
          action: AuditAction.ModerationWarningClear,
          targetType: 'user',
          targetId: userId,
          after: { cleared: result.count, warningId: warningId ?? null },
          source: 'bot',
        });
      }
      return result.count;
    });
  }

  // ---------------------------------------------------------------------
  // Appeals
  // ---------------------------------------------------------------------

  /**
   * Widens the cross-plugin `OpenAppealResult` with `staffNotified` so the caller can tell the user the truth:
   * a guild with no appeals channel (or one the bot can't post in) still gets the row, but nobody is notified.
   */
  async openAppeal(input: OpenAppealInput): Promise<OpenAppealResult & { staffNotified: boolean }> {
    let caseId = input.caseId ?? null;
    let caseNumber: number | null = input.caseNumber ?? null;

    if (!caseId && input.caseNumber) {
      const caseRow = await this.getCase(input.guildId, input.caseNumber);
      caseId = caseRow?.id ?? null;
    } else if (caseId && !caseNumber) {
      const caseRow = await this.ctx.prisma.moderationCase.findUnique({ where: { id: caseId } });
      caseNumber = caseRow?.caseNumber ?? null;
    }

    const appeal = await this.ctx.prisma.moderationAppeal.create({
      data: { guildId: input.guildId, caseId, userId: input.userId, content: input.content.trim() },
    });

    const staffNotified = await this.postAppealPrompt(appeal, caseNumber).catch((err: unknown) => {
      this.ctx.logger.warn(
        { err: String(err), appealId: appeal.id },
        'moderation: failed to post appeal prompt',
      );
      return false;
    });

    this.ctx.events.emit('moderation.appealOpened', {
      guildId: input.guildId,
      appealId: appeal.id,
      caseId: caseId ?? '',
      caseNumber: caseNumber ?? 0,
      userId: input.userId,
    });

    return { appealId: appeal.id, staffNotified };
  }

  /** Returns whether the appeal actually reached a staff channel (false when none is configured or reachable). */
  private async postAppealPrompt(appeal: ModerationAppeal, caseNumber: number | null): Promise<boolean> {
    const channelId = await this.resolveAppealsChannelId(appeal.guildId);
    if (!channelId) return false;
    const guild = await this.fetchGuild(appeal.guildId);
    const channel = await resolveTextChannel(guild, channelId);
    if (!channel) return false;

    const message = await channel.send({
      embeds: [buildAppealEmbed(appeal, caseNumber)],
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: 'Accept',
              custom_id: buildCustomId('moderation', 'appeal-accept', appeal.id),
            },
            {
              type: 2,
              style: 4,
              label: 'Deny',
              custom_id: buildCustomId('moderation', 'appeal-deny', appeal.id),
            },
          ],
        },
      ],
    });

    await this.ctx.prisma.moderationAppeal
      .update({ where: { id: appeal.id }, data: { staffMessageId: message.id } })
      .catch(() => undefined);

    return true;
  }

  /** Bot-path decision (Accept/Deny buttons on the appeal prompt). Dashboard decisions write the DB directly and are picked up by the `appeal-sync` job. */
  async decideAppeal(input: DecideAppealInput): Promise<ModerationAppeal> {
    // The decision and its audit row are one transaction; the Discord-side effects (DM, lifting a timeout,
    // offering an unban) come after and cannot undo or skip the record if they fail.
    const updated = await this.ctx.prisma.$transaction(async (tx) => {
      // Conditional on PENDING: when two moderators click Accept/Deny at the same moment, both handlers pass
      // their "still pending?" check, but only one of these updates can match. The other gets "already decided"
      // instead of flipping the decision and applying its effects a second time.
      const claimed = await tx.moderationAppeal.updateMany({
        where: { id: input.appealId, guildId: input.guildId, status: 'PENDING' },
        data: {
          status: input.accept ? 'ACCEPTED' : 'DENIED',
          reviewedBy: input.reviewerId,
          reviewedAt: new Date(),
          decisionNote: input.decisionNote?.trim() || null,
        },
      });
      if (claimed.count === 0) throw new PermissionError('This appeal has already been decided.');
      const row = await tx.moderationAppeal.findUnique({ where: { id: input.appealId } });
      if (!row) throw new NotFoundError('Appeal not found.');
      await writeAudit(tx, {
        guildId: input.guildId,
        actorId: input.reviewerId,
        actorType: 'user',
        action: input.accept ? AuditAction.ModerationAppealApprove : AuditAction.ModerationAppealDeny,
        targetType: 'moderation_appeal',
        targetId: row.id,
        after: { status: row.status },
        source: 'bot',
      });
      return row;
    });

    await this.applyAppealEffectsOnce(updated.id);

    return updated;
  }

  /**
   * Applies a decided appeal's effects (DM, lifting a timeout, offering an unban) unless they already ran.
   * Both the bot's own Accept/Deny buttons and the `appeal-sync` job come through here, so a decision made in
   * Discord while the sync job is ticking is acted on once, not once per path. Serialized per appeal by a
   * short-lived Redis lease (never a global lock); `effectsAppliedAt` is re-read once the lease is held, so a
   * path that lost the race sees the effects as done. Returns whether this call applied them.
   */
  private async applyAppealEffectsOnce(appealId: string): Promise<boolean> {
    const lockKey = this.appealSyncLockKey(appealId);
    const token = randomUUID();
    const acquired = await this.ctx.redis
      .set(lockKey, token, 'PX', APPEAL_SYNC_LOCK_TTL_MS, 'NX')
      .catch((err: unknown) => {
        // Without Redis this degrades to the previous, unserialized behaviour rather than skipping effects.
        this.ctx.logger.warn({ err: String(err), appealId }, 'moderation: appeal effects lease unavailable');
        return 'OK' as const;
      });
    if (acquired !== 'OK') return false;
    try {
      const current = await this.ctx.prisma.moderationAppeal.findUnique({ where: { id: appealId } });
      if (!current || current.effectsAppliedAt || current.status === 'PENDING') return false;
      await this.applyAppealDecisionEffects(current);
      await this.markAppealEffectsApplied(appealId);
      return true;
    } finally {
      await this.ctx.redis.eval(RELEASE_LEASE_SCRIPT, 1, lockKey, token).catch(() => undefined);
    }
  }

  /** DMs the appellant and, on acceptance, reverses a still-active TIMEOUT automatically (offers an "Unban now" button for BAN). Shared by the bot's own Accept/Deny buttons and the `appeal-sync` job (dashboard decisions). */
  async applyAppealDecisionEffects(appeal: ModerationAppeal): Promise<void> {
    const caseRow = appeal.caseId
      ? await this.ctx.prisma.moderationCase.findUnique({ where: { id: appeal.caseId } })
      : null;
    const accepted = appeal.status === 'ACCEPTED';

    const user = await this.fetchUser(appeal.userId);
    if (user) {
      await safeDm(user, {
        embeds: [buildAppealDecisionEmbed(accepted, caseRow?.caseNumber ?? null, appeal.decisionNote)],
      }).catch(() => undefined);
    }

    if (!accepted || !caseRow) {
      this.ctx.events.emit('moderation.appealDecided', {
        guildId: appeal.guildId,
        appealId: appeal.id,
        caseId: appeal.caseId ?? '',
        caseNumber: caseRow?.caseNumber ?? 0,
        userId: appeal.userId,
        accepted,
        reviewerId: appeal.reviewedBy ?? '',
      });
      return;
    }

    if (caseRow.type === 'TIMEOUT' && !caseRow.expiredAt) {
      try {
        const guild = await this.fetchGuild(appeal.guildId);
        const member = await this.fetchMember(guild, appeal.userId);
        await member.timeout(null, `Appeal accepted for case #${caseRow.caseNumber}`);
        await this.markExpiredForActiveTimeout(appeal.guildId, appeal.userId);
      } catch (err) {
        this.ctx.logger.warn(
          { err: String(err), appealId: appeal.id },
          'moderation: could not auto-remove timeout after accepted appeal',
        );
      }
    } else if (caseRow.type === 'BAN') {
      await this.postUnbanOfferButton(appeal, caseRow.caseNumber).catch((err: unknown) =>
        this.ctx.logger.warn(
          { err: String(err), appealId: appeal.id },
          'moderation: failed to post unban-now offer',
        ),
      );
    }

    this.ctx.events.emit('moderation.appealDecided', {
      guildId: appeal.guildId,
      appealId: appeal.id,
      caseId: appeal.caseId ?? '',
      caseNumber: caseRow.caseNumber,
      userId: appeal.userId,
      accepted,
      reviewerId: appeal.reviewedBy ?? '',
    });
  }

  private async postUnbanOfferButton(appeal: ModerationAppeal, caseNumber: number): Promise<void> {
    const channelId = await this.resolveAppealsChannelId(appeal.guildId);
    if (!channelId) return;
    const guild = await this.fetchGuild(appeal.guildId);
    const channel = await resolveTextChannel(guild, channelId);
    if (!channel) return;

    await channel.send({
      content: `Appeal for case #${caseNumber} (<@${appeal.userId}>, \`${appeal.userId}\`) was accepted. Unbanning is not automatic — click below when ready.`,
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: 'Unban now',
              custom_id: buildCustomId('moderation', 'appeal-unban', appeal.id),
            },
          ],
        },
      ],
      allowedMentions: { parse: [] },
    });
  }

  private appealSyncLockKey(appealId: string): string {
    return redisKey('moderation', 'appeal-sync-lock', appealId);
  }

  /** Durably marks `applyAppealDecisionEffects` as done for this appeal — the source of truth `syncDashboardDecidedAppeals`
   * skips on, so it can never re-fire after a TTL cache expires or a Redis flush. */
  private async markAppealEffectsApplied(appealId: string): Promise<void> {
    await this.ctx.prisma.moderationAppeal
      .update({ where: { id: appealId }, data: { effectsAppliedAt: new Date() } })
      .catch(() => undefined);
  }

  /** Called by the `appeal-sync` repeatable job: applies Discord-side effects for appeals decided from the dashboard.
   * Only ever considers appeals reviewed in the last 24h with `effectsAppliedAt` still null — `effectsAppliedAt`
   * is a permanent DB marker (never re-applies once set, unlike the old 30-day Redis TTL cache), and a short-lived
   * Redis key is used only as an in-flight lock to avoid two overlapping sync ticks racing on the same appeal. */
  async syncDashboardDecidedAppeals(): Promise<number> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const pending = await this.ctx.prisma.moderationAppeal.findMany({
      where: { status: { in: ['ACCEPTED', 'DENIED'] }, effectsAppliedAt: null, reviewedAt: { gte: since } },
      orderBy: { reviewedAt: 'desc' },
      take: 200,
    });

    let applied = 0;
    for (const appeal of pending) {
      try {
        if (await this.applyAppealEffectsOnce(appeal.id)) applied += 1;
      } catch (err) {
        this.ctx.logger.error(
          { err: String(err), appealId: appeal.id },
          'moderation: appeal-sync failed to apply a decision',
        );
      }
    }
    return applied;
  }
}

// -----------------------------------------------------------------------
// Cursor helpers (offset-based, matching @pavisie/core's paginate() shape without importing an api-only dep)
// -----------------------------------------------------------------------

/** Maps a case's source to the audit log's source. */
function auditSourceFor(source: CreateModerationCaseInput['source']): WriteAuditInput['source'] {
  if (source === 'DASHBOARD') return 'dashboard';
  if (source === 'AUTOMOD' || source === 'SYSTEM') return 'system';
  return 'bot';
}

function decodeOffsetCursor(cursor: string | null | undefined): number {
  if (!cursor) return 0;
  const decoded = Number(Buffer.from(cursor, 'base64url').toString('utf8'));
  return Number.isFinite(decoded) && decoded >= 0 ? decoded : 0;
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}
