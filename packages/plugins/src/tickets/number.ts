// Ticket number allocation for `Ticket.number`, the counterpart of `nextCaseNumber`/`withNextCaseNumber` in
// packages/database/src/guild.ts.
import type { PrismaClient } from '@pavisie/database';
import { withNumberRetry } from '@pavisie/database/numbering';

/**
 * Computes the next `Ticket.number` for a guild as `MAX(number) + 1`. A single `aggregate` read needs no
 * explicit transaction wrapper to be atomic on its own.
 *
 * RACE WINDOW (same caveat as `nextCaseNumber`): two concurrent callers can compute the same next number.
 * Correctness is enforced by the `@@unique([guildId, number])` constraint on `Ticket`, not by this read alone —
 * callers MUST retry on a Prisma unique-violation (`P2002`). `withNextTicketNumber` implements that retry.
 */
export async function nextTicketNumber(prisma: PrismaClient, guildId: string): Promise<number> {
  const agg = await prisma.ticket.aggregate({ where: { guildId }, _max: { number: true } });
  return (agg._max.number ?? 0) + 1;
}

/**
 * Fetches the next ticket number and calls `create(number)`, retrying when the number was taken in the meantime.
 * Calls for the same guild take turns, so a burst doesn't run out of attempts; see `withNumberRetry` for the limits.
 */
export function withNextTicketNumber<T>(
  prisma: PrismaClient,
  guildId: string,
  create: (number: number) => Promise<T>,
): Promise<T> {
  return withNumberRetry(`ticket:${guildId}`, async () => create(await nextTicketNumber(prisma, guildId)));
}
