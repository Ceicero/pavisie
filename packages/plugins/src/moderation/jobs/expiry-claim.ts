import { randomUUID } from 'node:crypto';
import { redisKey } from '@pavisie/core';
import type { PluginContext } from '../../sdk';

/**
 * Long enough for one lift: a ban lift holds the 30s ban lease and can wait on Discord rate limits. If a holder
 * dies mid-lift, the case is still open (it is only closed after a successful lift), so the next expire retry or
 * sweep picks it up once this runs out.
 */
export const EXPIRY_CLAIM_TTL_MS = 120_000;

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
): Promise<ExpiryClaimResult<T>> {
  const key = expiryClaimKey(caseId);
  const token = randomUUID();
  const acquired = await ctx.redis.set(key, token, 'PX', EXPIRY_CLAIM_TTL_MS, 'NX');
  if (acquired !== 'OK') return { ran: false, reason: 'claimed' };
  try {
    const current = await ctx.prisma.moderationCase.findUnique({
      where: { id: caseId },
      select: { expiredAt: true, deletedAt: true },
    });
    if (!current || current.expiredAt || current.deletedAt) return { ran: false, reason: 'closed' };
    return { ran: true, value: await lift() };
  } finally {
    await ctx.redis.eval(RELEASE_CLAIM_SCRIPT, 1, key, token).catch(() => undefined);
  }
}
