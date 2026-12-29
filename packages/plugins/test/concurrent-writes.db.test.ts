import RedisMock from 'ioredis-mock';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensureGuild, type PrismaClient } from '@pavisie/database';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '@pavisie/database/testing';
import { withNextRecordNumber } from '../src/enforcer/service';
import { GuildConfigStore, PluginRegistry, defineManifest, definePlugin } from '../src/sdk';
import { withNextTicketNumber } from '../src/tickets/number';

/**
 * Row locks, rollbacks and unique constraints can't be reproduced by the in-memory Prisma fakes, so these run on
 * a real Postgres. They are skipped without one: set TEST_DATABASE_URL (CI uses its Postgres service).
 */
describe.skipIf(!testDatabaseUrl)('concurrent writes on a real Postgres', () => {
  const actor = { id: 'u1', source: 'dashboard' as const };
  let db: TestDatabase;
  let prisma: PrismaClient;
  let store: GuildConfigStore;
  let guildId: string;
  let guildCount = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    prisma = db.prisma;
    const manifest = defineManifest({
      id: 'moderation',
      name: 'Moderation',
      description: 'test plugin',
      category: 'moderation',
      version: '0.1.0',
      defaultEnabled: true,
      permissions: [],
      intents: [],
      requiredEnv: [],
      configSchema: z.object({
        a: z.number().default(0),
        b: z.number().default(0),
        c: z.number().default(0),
      }),
    });
    store = new GuildConfigStore(
      prisma,
      new RedisMock(),
      new PluginRegistry([definePlugin({ manifest, commands: [] })]),
    );
  }, 60_000);
  afterAll(() => db?.drop());

  beforeEach(async () => {
    guildId = `g${++guildCount}`;
    await ensureGuild(prisma, { id: guildId, name: 'Test', ownerId: 'o1' });
  });

  const storedConfig = async () =>
    (
      await prisma.pluginConfig.findUnique({
        where: { guildId_pluginId: { guildId, pluginId: 'moderation' } },
      })
    )?.config;

  it.each([
    ['no config is stored yet', false],
    ['a config is already stored', true],
  ])('keeps every field when three are saved at once and %s', async (_name, seeded) => {
    if (seeded) await store.setConfig(guildId, 'moderation', { a: 9, b: 9, c: 9 }, actor);

    // Repeated because a lost update depends on timing.
    for (let round = 1; round <= 10; round++) {
      await Promise.all(
        ['a', 'b', 'c'].map((field) => store.setConfig(guildId, 'moderation', { [field]: round }, actor)),
      );
      expect(await storedConfig()).toEqual({ a: round, b: round, c: round });
    }
    expect(await prisma.auditLog.count({ where: { guildId } })).toBe(seeded ? 31 : 30);
  });

  it('leaves settings unchanged when their audit entry cannot be written', async () => {
    await store.setConfig(guildId, 'moderation', { a: 1 }, actor);
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit down'; END $$`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER reject_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION reject_audit()`,
    );
    try {
      await expect(store.setConfig(guildId, 'moderation', { a: 2 }, actor)).rejects.toThrow('audit down');
      await expect(store.setEnabled(guildId, 'moderation', false, actor)).rejects.toThrow('audit down');
      await expect(store.updateGuildConfig(guildId, { locale: 'fr' }, actor)).rejects.toThrow('audit down');
    } finally {
      await prisma.$executeRawUnsafe(`DROP FUNCTION reject_audit() CASCADE`);
    }

    expect(await storedConfig()).toEqual({ a: 1 });
    expect(await prisma.pluginState.count({ where: { guildId } })).toBe(0);
    expect((await prisma.guildConfig.findUniqueOrThrow({ where: { guildId } })).locale).toBe('en');
  });

  it('saves every enforcer record when many are flagged at once', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () =>
        withNextRecordNumber(prisma, guildId, (recordNumber) =>
          prisma.enforcerRecord.create({
            data: { guildId, recordNumber, kind: 'FLAG', userId: 'u2', source: 'MANUAL' },
          }),
        ),
      ),
    );

    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const rows = await prisma.enforcerRecord.findMany({
      where: { guildId },
      orderBy: { recordNumber: 'asc' },
    });
    expect(rows.map((row) => row.recordNumber)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  }, 30_000);

  it('saves every ticket when many members open one at once', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, (_, i) =>
        withNextTicketNumber(prisma, guildId, (number) =>
          prisma.ticket.create({ data: { guildId, number, openerId: `u${i}`, mode: 'CHANNEL' } }),
        ),
      ),
    );

    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const rows = await prisma.ticket.findMany({ where: { guildId }, orderBy: { number: 'asc' } });
    expect(rows.map((row) => row.number)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  }, 30_000);
});
