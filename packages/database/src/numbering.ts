import { Prisma } from '@prisma/client';

import { inTurn } from './turns';

const MAX_ATTEMPTS = 3;

/**
 * Runs `attempt`, which must read the next free per-guild number and insert the row that uses it, and re-runs it
 * from the start (up to 3 attempts) when the insert hits a unique constraint (P2002) because the number was taken.
 *
 * Attempts with the same `key` run one at a time within this process. Otherwise a burst all reads the same number,
 * one wins each round, and most of the rest run out of attempts and lose their row. The retry covers an occasional
 * collision, e.g. with the new bot process during a deploy; two processes that are both in a burst can still lose rows.
 *
 * `key` must identify both the kind of number and the guild, e.g. `ticket:<guildId>`. Keep Discord calls out of
 * `attempt`: everyone behind it waits, and it can run more than once.
 */
export function withNumberRetry<T>(key: string, attempt: () => Promise<T>): Promise<T> {
  return inTurn(key, async () => {
    let lastError: unknown;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      try {
        return await attempt();
      } catch (err) {
        lastError = err;
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') continue;
        throw err;
      }
    }
    throw lastError;
  });
}
