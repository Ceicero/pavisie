import { randomUUID } from 'node:crypto';
import { redisKey } from '@pavisie/core';
import type { PluginContext } from '../../sdk';

/**
 * How long a claim lasts without being renewed. A live holder renews it every third of this while its lift runs
 * (a lift can wait on Discord rate limits), so it only runs out when the holder has died. The case is still open
 * then (it is only closed after a successful lift), and the next expire retry or sweep picks it up.
 */
export const EXPIRY_CLAIM_TTL_MS = 120_000;

/**
 * The longest a holder keeps renewing its claim. A lift that has not settled by then is treated as hung (for example
 * a Discord request that never returns): renewal stops, the claim runs out one lifetime later, and the next expire
 * retry or sweep can lift the case. Without this cap a hung lift would hold the claim, and block every other runner,
 * until the process restarted.
 */
export const EXPIRY_CLAIM_MAX_HOLD_MS = 15 * 60_000;

/** Extends the claim only while `ARGV[1]` (this runner's token) still holds it. */
const RENEW_CLAIM_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0
`;

const RELEASE_CLAIM_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

/** `ran: false` means nothing was lifted: another runner holds the claim (`claimed`), or the case was closed or
 * deleted before this runner got it (`closed`). */
export type ExpiryClaimResult<T> = { ran: true; value: T } | { ran: false; reason: 'claimed' | 'closed' };

export function expiryClaimKey(caseId: string): string {
  return redisKey('moderation', 'expiry-claim', caseId);
}

/**
 * Runs one case's expiry lift (unban, untimeout, mute-role removal) at most once at a time, and never after the
 * case has been closed.
 *
 * The expire job and the sweep can both reach the same overdue case. Without this, both lift it: a second unban
 * writes a second UNBAN case, audit row and mod-log line. So each caller first takes a per-case claim (Redis
 * `SET NX` with an owner token), then re-reads the case: the row it was handed may be stale, because the other
 * runner can finish and close the case before this one gets the claim. Only an open case is lifted.
 *
 * The claim lives in Redis, not in `expiredAt`. Closing the case first and lifting second would turn a crash or a
 * shutdown kill between the two into a punishment that is never lifted (a temp ban becoming permanent with nothing
 * left to retry it). Here the case stays open until the lift succeeds, as before; the claim only stops two runners
 * lifting at once. A Redis error is thrown, so nothing is lifted without the claim.
 */
export async function withExpiryClaim<T>(
  ctx: PluginContext,
  caseId: string,
  lift: () => Promise<T>,
  options: { ttlMs?: number; maxHoldMs?: number } = {},
): Promise<ExpiryClaimResult<T>> {
  const ttlMs = options.ttlMs ?? EXPIRY_CLAIM_TTL_MS;
  const maxHoldMs = options.maxHoldMs ?? EXPIRY_CLAIM_MAX_HOLD_MS;
  const key = expiryClaimKey(caseId);
  const token = randomUUID();
  const acquired = await ctx.redis.set(key, token, 'PX', ttlMs, 'NX');
  if (acquired !== 'OK') return { ran: false, reason: 'claimed' };
  // Keep the claim alive while the lift runs, so a slow lift is never joined by a second runner, but stop after
  // maxHoldMs so a hung lift cannot hold the case forever.
  const acquiredAt = Date.now();
  const heartbeat = setInterval(
    () => {
      if (Date.now() - acquiredAt >= maxHoldMs) {
        clearInterval(heartbeat);
        return;
      }
      void ctx.redis.eval(RENEW_CLAIM_SCRIPT, 1, key, token, String(ttlMs)).catch(() => undefined);
    },
    Math.max(1, Math.floor(ttlMs / 3)),
  );
  heartbeat.unref?.();
  try {
    const current = await ctx.prisma.moderationCase.findUnique({
      where: { id: caseId },
      select: { expiredAt: true, deletedAt: true },
    });
    if (!current || current.expiredAt || current.deletedAt) return { ran: false, reason: 'closed' };
    return { ran: true, value: await lift() };
  } finally {
    clearInterval(heartbeat);
    await ctx.redis.eval(RELEASE_CLAIM_SCRIPT, 1, key, token).catch(() => undefined);
  }
}
