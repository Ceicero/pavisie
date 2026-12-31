import RedisMock from 'ioredis-mock';
import type Redis from 'ioredis';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureGuild } from '@pavisie/database';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '@pavisie/database/testing';
import { buildApp } from '../src/app';
import type { ZodFastifyInstance } from '../src/lib/http';
import { createFakeQueues, loginAs, seedUserGuilds } from './helpers/build-test-app';

const GUILD_ID = '202612310000000001';
const USER_ID = '202612310000000002';

/**
 * The Prisma stub can't roll back or enforce a unique constraint, so these run on a real Postgres. They are
 * skipped without one: set TEST_DATABASE_URL (CI uses its Postgres service).
 */
describe.skipIf(!testDatabaseUrl)('community tag writes on a real Postgres', () => {
  let db: TestDatabase;
  let app: ZodFastifyInstance;
  let headers: Record<string, string>;

  beforeAll(async () => {
    db = await createTestDatabase();
    await ensureGuild(db.prisma, { id: GUILD_ID, name: 'Test', ownerId: USER_ID });
    const redis = new RedisMock() as unknown as Redis;
    app = await buildApp({
      prisma: db.prisma,
      redis,
      overlaySubscriber: new RedisMock() as unknown as Redis,
      queues: createFakeQueues(),
      logger: pino({ enabled: false }),
    });
    await app.ready();
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);
    headers = {
      cookie: cookieHeader,
      origin: 'http://localhost:3000',
      'x-csrf-token': session.csrfToken,
    };
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  beforeEach(async () => {
    await db.prisma.tag.deleteMany();
    await db.prisma.auditLog.deleteMany();
  });
  afterEach(() => db.prisma.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT IF EXISTS reject_all'));

  /** Makes Postgres refuse every new audit row until the test ends. */
  const breakAudit = () =>
    db.prisma.$executeRawUnsafe('ALTER TABLE "AuditLog" ADD CONSTRAINT reject_all CHECK (false) NOT VALID');
  const seedTag = () =>
    db.prisma.tag.create({ data: { guildId: GUILD_ID, name: 'rules', content: 'old', createdBy: USER_ID } });
  const send = (method: 'POST' | 'PUT' | 'DELETE', id = '', payload?: object) =>
    app.inject({
      method,
      url: `/guilds/${GUILD_ID}/community/tags${id && `/${id}`}`,
      headers,
      ...(payload ? { payload } : {}),
    });

  it('keeps no tag when its audit entry fails, so creating it again works', async () => {
    await breakAudit();
    expect((await send('POST', '', { name: 'rules', content: 'new' })).statusCode).toBe(500);
    expect(await db.prisma.tag.count()).toBe(0);

    await db.prisma.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT reject_all');
    expect((await send('POST', '', { name: 'rules', content: 'new' })).statusCode).toBe(201);
    expect(await db.prisma.auditLog.count()).toBe(1);
  });

  it('keeps the old tag when the audit entry of an edit or a delete fails', async () => {
    const tag = await seedTag();
    await breakAudit();
    expect((await send('PUT', tag.id, { name: 'rules', content: 'new' })).statusCode).toBe(500);
    expect((await send('DELETE', tag.id)).statusCode).toBe(500);
    expect((await db.prisma.tag.findUnique({ where: { id: tag.id } }))?.content).toBe('old');
  });

  it('answers 409 to all but one of several simultaneous creates with the same name', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => send('POST', '', { name: 'rules', content: 'new' })),
    );
    expect(results.map((res) => res.statusCode).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await db.prisma.tag.count()).toBe(1);
    expect(await db.prisma.auditLog.count()).toBe(1);
  });

  it('maps a name clash that only the unique constraint catches to 409, and audits nothing', async () => {
    await seedTag();
    const other = await db.prisma.tag.create({
      data: { guildId: GUILD_ID, name: 'lfg', content: 'old', createdBy: USER_ID },
    });
    // The route's own lookup misses, as it does when another request takes the name right after it.
    const lookup = vi.spyOn(db.prisma.tag, 'findUnique').mockResolvedValue(null);
    try {
      const body = { name: 'rules', content: 'new' };
      expect((await send('POST', '', body)).statusCode).toBe(409);
      expect((await send('PUT', other.id, body)).statusCode).toBe(409);
      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      lookup.mockRestore();
    }
    expect(await db.prisma.auditLog.count()).toBe(0);
  });
});
