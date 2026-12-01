import { describe, expect, it } from 'vitest';
import { defaultRetentionPolicy } from '@pavisie/database';
import { buildTestApp, loginAs, seedUserGuilds } from './helpers/build-test-app';

const GUILD_ID = '555555555555555555';
const USER_ID = '666666666666666666';
const OTHER_GUILD_ID = '777777777777777777';
const URL = `/guilds/${GUILD_ID}/privacy/retention`;

type PolicyRow = typeof defaultRetentionPolicy & {
  id: string;
  guildId: string;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * A stateful stand-in for the one `DataRetentionPolicy` row a guild has, so a PUT followed by a GET (or a
 * second PUT) sees what the first one wrote — the property under test is that a partial update leaves the
 * other columns alone, which a stateless stub that echoes the request back could never show.
 */
function retentionStore(initial: Partial<PolicyRow> | null) {
  let row: PolicyRow | null = initial
    ? {
        id: 'policy-1',
        guildId: GUILD_ID,
        ...defaultRetentionPolicy,
        updatedBy: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        ...initial,
      }
    : null;
  const updates: Record<string, unknown>[] = [];
  return {
    get row() {
      return row;
    },
    updates,
    delegate: {
      upsert: async (...callArgs: unknown[]) => {
        const args = callArgs[0] as { where: { guildId: string }; create: Record<string, unknown> };
        if (!row) {
          row = {
            id: 'policy-new',
            updatedBy: null,
            createdAt: new Date('2026-02-01T00:00:00Z'),
            updatedAt: new Date('2026-02-01T00:00:00Z'),
            ...(args.create as typeof defaultRetentionPolicy & { guildId: string }),
          };
        }
        return { ...row };
      },
      update: async (...callArgs: unknown[]) => {
        const args = callArgs[0] as { where: { guildId: string }; data: Record<string, unknown> };
        if (!row) throw new Error('update before upsert');
        updates.push(args.data);
        row = { ...row, ...(args.data as Partial<PolicyRow>), updatedAt: new Date('2026-03-01T00:00:00Z') };
        return { ...row };
      },
    },
  };
}

async function setUp(store: ReturnType<typeof retentionStore>, guilds = [GUILD_ID]) {
  const { app, redis, prismaCalls } = await buildTestApp({
    guild: { findUnique: async () => ({ id: GUILD_ID, botPresent: true }) },
    dataRetentionPolicy: store.delegate,
  });
  const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
  await seedUserGuilds(
    redis,
    USER_ID,
    guilds.map((id) => ({ id, owner: true, permissions: '8' })),
  );
  // Mutating requests also need an allowed Origin and the session's CSRF token (see csrf.test.ts), so a 403
  // below can only come from the guild-access check.
  const headers = {
    cookie: cookieHeader,
    origin: 'http://localhost:3000',
    'x-csrf-token': session.csrfToken,
  };
  return { app, headers, prismaCalls };
}

describe('GET /guilds/:guildId/privacy/retention', () => {
  it('creates the schema-default policy for a guild that has none and maps it onto the DTO keys', async () => {
    const store = retentionStore(null);
    const { app, headers } = await setUp(store);

    const res = await app.inject({ method: 'GET', url: URL, headers });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      guildId: GUILD_ID,
      auditLogRetentionDays: 365,
      logRetentionDays: 90,
      moderationRetentionDays: null,
      automodEventRetentionDays: 90,
      ticketTranscriptRetentionDays: 90,
      levelInactivityRetentionDays: null,
      analyticsRetentionDays: 365,
      updatedAt: '2026-02-01T00:00:00.000Z',
    });
    expect(store.row?.guildId).toBe(GUILD_ID);
    await app.close();
  });
});

describe('PUT /guilds/:guildId/privacy/retention', () => {
  it('maps every DTO key onto its own column', async () => {
    const store = retentionStore({});
    const { app, headers } = await setUp(store);

    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers,
      payload: {
        auditLogRetentionDays: 11,
        logRetentionDays: 12,
        moderationRetentionDays: 13,
        automodEventRetentionDays: 14,
        ticketTranscriptRetentionDays: 15,
        levelInactivityRetentionDays: 16,
        analyticsRetentionDays: 17,
      },
    });

    expect(res.statusCode).toBe(200);
    // Distinct values per field, so a swapped or misspelled mapping shows up as a wrong number in one column.
    expect(store.row).toMatchObject({
      auditLogDays: 11,
      logEventDays: 12,
      moderationCaseDays: 13,
      automodEventDays: 14,
      ticketTranscriptDays: 15,
      levelInactivityDays: 16,
      analyticsDays: 17,
      updatedBy: USER_ID,
    });
    expect(res.json()).toMatchObject({
      auditLogRetentionDays: 11,
      logRetentionDays: 12,
      moderationRetentionDays: 13,
      automodEventRetentionDays: 14,
      ticketTranscriptRetentionDays: 15,
      levelInactivityRetentionDays: 16,
      analyticsRetentionDays: 17,
      updatedAt: '2026-03-01T00:00:00.000Z',
    });
    await app.close();
  });

  it('leaves columns the caller did not send untouched', async () => {
    const store = retentionStore({ auditLogDays: 30, moderationCaseDays: 400, analyticsDays: 60 });
    const { app, headers } = await setUp(store);

    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers,
      payload: { logRetentionDays: 7 },
    });

    expect(res.statusCode).toBe(200);
    expect(store.updates).toEqual([{ logEventDays: 7, updatedBy: USER_ID }]);
    expect(store.row).toMatchObject({
      auditLogDays: 30,
      logEventDays: 7,
      moderationCaseDays: 400,
      analyticsDays: 60,
      automodEventDays: 90,
    });
    await app.close();
  });

  it('clears a nullable field to "keep indefinitely" when sent null, rather than ignoring it', async () => {
    const store = retentionStore({ moderationCaseDays: 400, levelInactivityDays: 180 });
    const { app, headers } = await setUp(store);

    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers,
      payload: { moderationRetentionDays: null, levelInactivityRetentionDays: null },
    });

    expect(res.statusCode).toBe(200);
    expect(store.row?.moderationCaseDays).toBeNull();
    expect(store.row?.levelInactivityDays).toBeNull();
    expect(res.json()).toMatchObject({ moderationRetentionDays: null, levelInactivityRetentionDays: null });
    await app.close();
  });

  it('accepts the dashboard round-trip: the full GET body sent straight back, including guildId and updatedAt', async () => {
    // apps/web's privacy page seeds its draft from the GET response and PUTs the whole draft.
    const store = retentionStore({ moderationCaseDays: 400 });
    const { app, headers } = await setUp(store);

    const got = await app.inject({ method: 'GET', url: URL, headers });
    const draft = { ...got.json(), logRetentionDays: 45 };
    const res = await app.inject({ method: 'PUT', url: URL, headers, payload: draft });

    expect(res.statusCode).toBe(200);
    expect(store.row).toMatchObject({ logEventDays: 45, moderationCaseDays: 400, guildId: GUILD_ID });
    // The echoed read-only keys are dropped, not written as columns.
    expect(store.updates[0]).not.toHaveProperty('guildId');
    expect(store.updates[0]).not.toHaveProperty('updatedAt');
    await app.close();
  });

  it('writes a retention.update audit entry with the before and after rows', async () => {
    const store = retentionStore({ logEventDays: 90 });
    const { app, headers, prismaCalls } = await setUp(store);

    await app.inject({
      method: 'PUT',
      url: URL,
      headers,
      payload: { logRetentionDays: 30 },
    });

    const audit = prismaCalls.find((c) => c.model === 'auditLog' && c.method === 'create');
    expect(audit).toBeDefined();
    const data = (audit!.args[0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      guildId: GUILD_ID,
      actorId: USER_ID,
      action: 'retention.update',
      targetType: 'data_retention_policy',
      targetId: GUILD_ID,
      source: 'DASHBOARD',
    });
    expect(data.before).toMatchObject({ logEventDays: 90 });
    expect(data.after).toMatchObject({ logEventDays: 30, updatedBy: USER_ID });
    await app.close();
  });

  it('accepts the 1 and 3650 day bounds', async () => {
    const store = retentionStore({});
    const { app, headers } = await setUp(store);

    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers,
      payload: { logRetentionDays: 1, analyticsRetentionDays: 3650 },
    });

    expect(res.statusCode).toBe(200);
    expect(store.row).toMatchObject({ logEventDays: 1, analyticsDays: 3650 });
    await app.close();
  });

  it.each([
    ['zero', { logRetentionDays: 0 }],
    ['over ten years', { analyticsRetentionDays: 3651 }],
    ['fractional', { auditLogRetentionDays: 1.5 }],
    ['a string', { ticketTranscriptRetentionDays: '30' }],
    // Only moderation and level-inactivity retention can be indefinite; the other columns are NOT NULL.
    ['null on a non-nullable field', { logRetentionDays: null }],
  ])('rejects %s with 400 and writes nothing', async (_label, payload) => {
    const store = retentionStore({});
    const { app, headers, prismaCalls } = await setUp(store);

    const res = await app.inject({ method: 'PUT', url: URL, headers, payload });

    expect(res.statusCode).toBe(400);
    expect(store.updates).toEqual([]);
    expect(prismaCalls.some((c) => c.model === 'auditLog')).toBe(false);
    await app.close();
  });

  it('401s without a session', async () => {
    const store = retentionStore({});
    const { app } = await setUp(store);

    const res = await app.inject({ method: 'PUT', url: URL, payload: { logRetentionDays: 7 } });

    expect(res.statusCode).toBe(401);
    expect(store.updates).toEqual([]);
    await app.close();
  });

  it('403s for a user who cannot manage this guild', async () => {
    const store = retentionStore({});
    const { app, headers } = await setUp(store, [OTHER_GUILD_ID]);

    const res = await app.inject({
      method: 'PUT',
      url: URL,
      headers,
      payload: { logRetentionDays: 7 },
    });

    expect(res.statusCode).toBe(403);
    expect(store.updates).toEqual([]);
    await app.close();
  });
});
