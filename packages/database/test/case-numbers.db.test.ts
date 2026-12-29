import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { ensureGuild, withNextCaseNumber } from '../src/guild';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../src/testing';

describe.skipIf(!testDatabaseUrl)('case numbers on a real Postgres', () => {
  let db: TestDatabase;
  let prisma: PrismaClient;

  beforeAll(async () => {
    db = await createTestDatabase();
    prisma = db.prisma;
  }, 60_000);
  afterAll(() => db?.drop());

  const insertCase = (guildId: string, caseNumber: number) =>
    prisma.moderationCase.create({
      data: { guildId, caseNumber, type: 'TIMEOUT', targetId: 'u1', moderatorId: 'm1', source: 'AUTOMOD' },
    });

  const savedNumbers = async (guildId: string) =>
    (await prisma.moderationCase.findMany({ where: { guildId }, orderBy: { caseNumber: 'asc' } })).map(
      (row) => row.caseNumber,
    );

  it('saves every case when many are opened in one guild at once', async () => {
    await ensureGuild(prisma, { id: 'burst', name: 'Burst', ownerId: 'o1' });

    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => withNextCaseNumber(prisma, 'burst', (n) => insertCase('burst', n))),
    );

    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(await savedNumbers('burst')).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  }, 30_000);

  it('takes the next number when another process claims the one it read', async () => {
    await ensureGuild(prisma, { id: 'rival', name: 'Rival', ownerId: 'o1' });

    let rivalActed = false;
    const row = await withNextCaseNumber(prisma, 'rival', async (n) => {
      if (!rivalActed) {
        rivalActed = true;
        await insertCase('rival', n);
      }
      return insertCase('rival', n);
    });

    expect(row.caseNumber).toBe(2);
    expect(await savedNumbers('rival')).toEqual([1, 2]);
  });
});
