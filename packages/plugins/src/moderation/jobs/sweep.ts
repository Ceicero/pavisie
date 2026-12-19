import { AppError, redisKey } from '@pavisie/core';
import type { PluginContext, PluginJob } from '../../sdk';
import { ModerationServiceImpl } from '../service';
import { liftTempBan, type BanCaseRow } from './ban-expiry';
import { liftEnforcerMute } from './enforcer-mute';
import { liftTimeoutForCase, markCaseExpired } from './expire';
import { withExpiryClaim } from './expiry-claim';

const SWEEP_BATCH = 100;
/** Upper bound on pages per run, so one run stays bounded even with a large backlog. */
const SWEEP_MAX_PAGES = 10;

/**
 * Where a run that hit the page cap stopped, so the next run carries on from there instead of starting over at the
 * oldest overdue case. Without it, more than `SWEEP_BATCH * SWEEP_MAX_PAGES` cases that keep failing (Missing
 * Permissions, a guild the bot left) fill every run, and newer overdue cases behind them are never reached.
 */
export const SWEEP_CURSOR_KEY = redisKey('moderation', 'sweep-cursor');
/**
 * Each capped run rewrites the cursor with a fresh TTL. A cursor left unwritten for this long is dropped, and the
 * sweep starts again from the oldest case. Runs are 5 minutes apart, so only a worker that has been down a while
 * loses its place, and starting over is then the safe choice.
 */
const SWEEP_CURSOR_TTL_SECONDS = 60 * 60;

interface SweepCursor {
  expiresAt: Date;
  id: string;
}

interface SweepRow extends BanCaseRow {
  type: string;
  metadata: unknown;
}

async function sweepRow(ctx: PluginContext, service: ModerationServiceImpl, row: SweepRow): Promise<void> {
  try {
    // The row was read with its page and may be stale; the claim re-reads it, and skips a case the expire job is
    // lifting right now or has already closed.
    await withExpiryClaim(ctx, row.id, () => liftOverdueRow(ctx, service, row));
  } catch (err) {
    // A busy or lost ban lease means a ban or unban for this member is in flight; the next sweep retries the case,
    // so it is expected contention, not a failure worth an error line every 5 minutes.
    if (isBanLeaseContention(err)) {
      ctx.logger.warn(
        { err: String(err), caseId: row.id },
        'moderation: sweep skipped an overdue case while a ban action on the member was in progress; will retry',
      );
      return;
    }
    ctx.logger.error(
      { err: String(err), caseId: row.id },
      'moderation: sweep job failed to reverse an overdue case',
    );
  }
}

/** A Redis error or an unreadable value starts from the oldest case: the sweep as it was before the cursor. */
async function readCursor(ctx: PluginContext): Promise<SweepCursor | undefined> {
  try {
    const raw = await ctx.redis.get(SWEEP_CURSOR_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { expiresAt?: unknown; id?: unknown };
    if (typeof parsed.expiresAt !== 'string' || typeof parsed.id !== 'string') return undefined;
    const expiresAt = new Date(parsed.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) return undefined;
    return { expiresAt, id: parsed.id };
  } catch (err) {
    ctx.logger.warn(
      { err: String(err) },
      'moderation: sweep could not read its cursor; starting from the oldest case',
    );
    return undefined;
  }
}

/** `undefined` clears the cursor, so the next run starts from the oldest case. Errors are logged, not thrown: the
 * cases this run lifted are already closed. A failed write leaves the previous cursor (until its TTL), so the next
 * run may resume from that older position; every case is still reached within a cycle or two. */
async function writeCursor(ctx: PluginContext, cursor: SweepCursor | undefined): Promise<void> {
  try {
    if (cursor) {
      await ctx.redis.set(
        SWEEP_CURSOR_KEY,
        JSON.stringify({ expiresAt: cursor.expiresAt.toISOString(), id: cursor.id }),
        'EX',
        SWEEP_CURSOR_TTL_SECONDS,
      );
    } else {
      await ctx.redis.del(SWEEP_CURSOR_KEY);
    }
  } catch (err) {
    ctx.logger.warn({ err: String(err) }, 'moderation: sweep could not save its cursor');
  }
}

function isBanLeaseContention(err: unknown): boolean {
  return err instanceof AppError && (err.code === 'ban_lease_busy' || err.code === 'ban_lease_lost');
}

async function liftOverdueRow(
  ctx: PluginContext,
  service: ModerationServiceImpl,
  row: SweepRow,
): Promise<void> {
  if (row.type === 'TIMEOUT') {
    // Same rule as the expire job: never lift (or keep lifted) a newer timeout given since this case.
    await liftTimeoutForCase(ctx, row, `Timeout expired (case #${row.caseNumber}, caught by sweep)`);
    await markCaseExpired(ctx, row.id);
  } else if (row.type === 'ROLE_ADD') {
    // Throws when the mute role could not be removed; `sweepRow`'s catch then leaves the case active so the next
    // sweep tries again.
    await liftEnforcerMute(ctx, row, `Mute expired (case #${row.caseNumber}, caught by sweep)`);
    await markCaseExpired(ctx, row.id);
  } else {
    const result = await liftTempBan(
      ctx,
      service,
      row,
      `Temporary ban expired (case #${row.caseNumber}, caught by sweep)`,
    );
    // unban() already marks BAN cases expired; otherwise only this case is closed.
    if (result !== 'lifted') {
      await markCaseExpired(ctx, row.id);
    }
  }
}

/**
 * Runs every 5 minutes (ARCHITECTURE.md §7.2/SPEC.md §B): catches TIMEOUT/BAN/timed-ROLE_ADD (enforcer mute)
 * cases whose `delay`-scheduled `expire` job was missed (worker downtime, a Redis flush that dropped the
 * delayed job, etc) by finding any case whose `expiresAt` has already passed but `expiredAt` is still null,
 * and reversing it.
 */
export const sweepJob: PluginJob<Record<string, never>> = {
  name: 'sweep',
  repeat: { pattern: '*/5 * * * *' },
  async processor(ctx) {
    const service = new ModerationServiceImpl(ctx);
    const now = new Date();
    // Resume where the last capped run stopped. Once a run reaches the newest overdue case it clears the cursor, so
    // the next run goes back to the oldest ones: every overdue case is retried once per cycle, however many fail.
    // A case whose `expiresAt` sorts before the cursor (a duration edited into the past, a reopened case) waits for
    // that wrap: about one extra run per 1000 overdue cases ahead of the cursor.
    let after = await readCursor(ctx);
    for (let page = 0; page < SWEEP_MAX_PAGES; page++) {
      // Oldest first, then keyset paging past the last row seen: rows that keep failing (Missing Permissions, an
      // outage) stay behind the key instead of filling every batch and hiding newer overdue cases.
      const overdue = await ctx.prisma.moderationCase.findMany({
        where: {
          type: { in: ['TIMEOUT', 'BAN', 'ROLE_ADD'] },
          expiredAt: null,
          deletedAt: null,
          expiresAt: { lte: now },
          ...(after
            ? {
                OR: [
                  { expiresAt: { gt: after.expiresAt } },
                  { expiresAt: after.expiresAt, id: { gt: after.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
        take: SWEEP_BATCH,
      });
      for (const row of overdue) {
        await sweepRow(ctx, service, row);
      }
      const last = overdue.at(-1);
      if (overdue.length < SWEEP_BATCH || !last?.expiresAt) {
        await writeCursor(ctx, undefined);
        return;
      }
      after = { expiresAt: last.expiresAt, id: last.id };
    }
    // Page cap reached with more rows possibly left: the next run continues after the last row seen.
    await writeCursor(ctx, after);
  },
};
