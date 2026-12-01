import { describe, expect, it } from 'vitest';
import { buildTestApp, loginAs, seedUserGuilds } from './helpers/build-test-app';

const GUILD_ID = '123456789012345678';
const USER_ID = '777777777777777777';

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cfg-1',
    guildId: GUILD_ID,
    locale: 'de',
    timezone: 'Europe/Berlin',
    adminRoleIds: ['100000000000000001'],
    modRoleIds: ['100000000000000002', '100000000000000003'],
    helperRoleIds: ['100000000000000004'],
    modLogChannelId: '200000000000000001',
    staffChannelId: '200000000000000002',
    appealsChannelId: '200000000000000003',
    fastActions: true,
    dataCollectionEnabled: true,
    logMessageContent: true,
    dmOnModeration: false,
    setupCompletedAt: null,
    ...overrides,
  };
}

/** Stateful `guildConfig` stub: `upsert` applies `update` onto the stored row, like the database would. */
async function setUp(initial: Record<string, unknown> | null = makeRow()) {
  let row: Record<string, unknown> | null = initial;
  const ctx = await buildTestApp({
    guild: { findUnique: async () => ({ id: GUILD_ID, botPresent: true }) },
    guildConfig: {
      findUnique: async () => row,
      upsert: async (input: unknown) => {
        const args = input as { create: Record<string, unknown>; update: Record<string, unknown> };
        row = row ? { ...row, ...args.update } : makeRow(args.create);
        return row;
      },
    },
  });
  // ioredis-mock shares state across instances, so drop any config cache left by an earlier test.
  await ctx.redis.flushall();
  const { cookieHeader, session } = await loginAs(ctx.app, ctx.redis, { userId: USER_ID });
  await seedUserGuilds(ctx.redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);
  const mutHeaders = {
    cookie: cookieHeader,
    origin: 'http://localhost:3000',
    'x-csrf-token': session.csrfToken,
  };
  return { ...ctx, cookieHeader, mutHeaders };
}

const upsertCalls = (calls: { model: string; method: string; args: unknown[] }[]) =>
  calls.filter((c) => c.model === 'guildConfig' && c.method === 'upsert');

describe('GET /guilds/:guildId/config', () => {
  it('maps every GuildConfigDto field from the stored row and omits internal fields', async () => {
    const { app, cookieHeader } = await setUp();

    const res = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/config`,
      headers: { cookie: cookieHeader },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      guildId: GUILD_ID,
      locale: 'de',
      timezone: 'Europe/Berlin',
      adminRoleIds: ['100000000000000001'],
      modRoleIds: ['100000000000000002', '100000000000000003'],
      helperRoleIds: ['100000000000000004'],
      modLogChannelId: '200000000000000001',
      staffChannelId: '200000000000000002',
      fastActions: true,
      dataCollectionEnabled: true,
      logMessageContent: true,
      dmOnModeration: false,
    });
    await app.close();
  });

  it('returns platform defaults when the guild has no config row yet', async () => {
    const { app, cookieHeader, prismaCalls } = await setUp(null);

    const res = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/config`,
      headers: { cookie: cookieHeader },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      guildId: GUILD_ID,
      locale: 'en',
      timezone: 'UTC',
      adminRoleIds: [],
      modRoleIds: [],
      helperRoleIds: [],
      modLogChannelId: null,
      staffChannelId: null,
      fastActions: false,
      dataCollectionEnabled: false,
      logMessageContent: false,
      dmOnModeration: true,
    });
    expect(upsertCalls(prismaCalls)).toHaveLength(0);
    await app.close();
  });

  it('returns 401 without a session', async () => {
    const { app } = await setUp();
    const res = await app.inject({ method: 'GET', url: `/guilds/${GUILD_ID}/config` });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('returns 403 for a user without manage access to the guild', async () => {
    const { app, redis } = await setUp();
    const other = await loginAs(app, redis, { userId: '888888888888888888' });
    await seedUserGuilds(redis, '888888888888888888', [{ id: GUILD_ID, owner: false, permissions: '0' }]);

    const res = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/config`,
      headers: { cookie: other.cookieHeader },
    });

    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe('PATCH /guilds/:guildId/config', () => {
  it('only writes the provided fields and leaves the rest of the stored config untouched', async () => {
    const { app, mutHeaders, prismaCalls } = await setUp();

    const res = await app.inject({
      method: 'PATCH',
      url: `/guilds/${GUILD_ID}/config`,
      headers: mutHeaders,
      payload: { locale: 'fr', fastActions: false },
    });

    expect(res.statusCode).toBe(200);
    const writes = upsertCalls(prismaCalls);
    expect(writes).toHaveLength(1);
    const { update } = writes[0]!.args[0] as { update: Record<string, unknown> };
    expect(update).toEqual({ locale: 'fr', fastActions: false });

    // Response reflects the patched fields while every omitted field keeps its stored value.
    expect(res.json()).toEqual({
      guildId: GUILD_ID,
      locale: 'fr',
      timezone: 'Europe/Berlin',
      adminRoleIds: ['100000000000000001'],
      modRoleIds: ['100000000000000002', '100000000000000003'],
      helperRoleIds: ['100000000000000004'],
      modLogChannelId: '200000000000000001',
      staffChannelId: '200000000000000002',
      fastActions: false,
      dataCollectionEnabled: true,
      logMessageContent: true,
      dmOnModeration: false,
    });
    await app.close();
  });

  it('clears nullable channel fields when they are sent as null', async () => {
    const { app, mutHeaders, prismaCalls } = await setUp();

    const res = await app.inject({
      method: 'PATCH',
      url: `/guilds/${GUILD_ID}/config`,
      headers: mutHeaders,
      payload: { modLogChannelId: null },
    });

    expect(res.statusCode).toBe(200);
    const { update } = upsertCalls(prismaCalls)[0]!.args[0] as { update: Record<string, unknown> };
    expect(update).toEqual({ modLogChannelId: null });
    const body = res.json();
    expect(body.modLogChannelId).toBeNull();
    expect(body.staffChannelId).toBe('200000000000000002');
    await app.close();
  });

  it('persists the change so a following GET sees it (cache is invalidated)', async () => {
    const { app, mutHeaders, cookieHeader } = await setUp();
    const url = `/guilds/${GUILD_ID}/config`;

    // Prime the config cache with the old value.
    const before = await app.inject({ method: 'GET', url, headers: { cookie: cookieHeader } });
    expect(before.json().timezone).toBe('Europe/Berlin');

    await app.inject({ method: 'PATCH', url, headers: mutHeaders, payload: { timezone: 'Asia/Tokyo' } });

    const after = await app.inject({ method: 'GET', url, headers: { cookie: cookieHeader } });
    expect(after.json().timezone).toBe('Asia/Tokyo');
    await app.close();
  });

  it('writes a dashboard-sourced audit entry attributed to the session user', async () => {
    const { app, mutHeaders, prismaCalls } = await setUp();

    await app.inject({
      method: 'PATCH',
      url: `/guilds/${GUILD_ID}/config`,
      headers: mutHeaders,
      payload: { locale: 'fr' },
    });

    const audit = prismaCalls.find((c) => c.model === 'auditLog' && c.method === 'create');
    expect(audit).toBeDefined();
    const { data } = audit!.args[0] as {
      data: Record<string, unknown> & { before: { locale: string }; after: { locale: string } };
    };
    expect(data).toMatchObject({
      guildId: GUILD_ID,
      actorId: USER_ID,
      actorType: 'USER',
      action: 'config.update',
      source: 'DASHBOARD',
    });
    expect(data.before.locale).toBe('de');
    expect(data.after.locale).toBe('fr');
    await app.close();
  });

  it.each([
    ['locale too short', { locale: 'x' }],
    ['wrong field type', { fastActions: 'yes' }],
    ['non-array role ids', { modRoleIds: '123' }],
    ['empty timezone', { timezone: '' }],
  ])('rejects an invalid body (%s) with 400 and writes nothing', async (_name, payload) => {
    const { app, mutHeaders, prismaCalls } = await setUp();

    const res = await app.inject({
      method: 'PATCH',
      url: `/guilds/${GUILD_ID}/config`,
      headers: mutHeaders,
      payload,
    });

    expect(res.statusCode).toBe(400);
    expect(upsertCalls(prismaCalls)).toHaveLength(0);
    expect(prismaCalls.some((c) => c.model === 'auditLog')).toBe(false);
    await app.close();
  });

  it('does not let a body field outside the schema (appealsChannelId) reach the database', async () => {
    const { app, mutHeaders, prismaCalls } = await setUp();

    const res = await app.inject({
      method: 'PATCH',
      url: `/guilds/${GUILD_ID}/config`,
      headers: mutHeaders,
      payload: { locale: 'fr', appealsChannelId: '999', setupCompletedAt: '2020-01-01T00:00:00Z' },
    });

    // Unknown keys are stripped (not rejected), and only the in-schema field is written.
    expect(res.statusCode).toBe(200);
    const writes = upsertCalls(prismaCalls);
    expect(writes).toHaveLength(1);
    const { update } = writes[0]!.args[0] as { update: Record<string, unknown> };
    expect(update).toEqual({ locale: 'fr' });
    await app.close();
  });

  it('creates the row with only the patched fields for a guild that has no config yet', async () => {
    const { app, mutHeaders, prismaCalls } = await setUp(null);

    const res = await app.inject({
      method: 'PATCH',
      url: `/guilds/${GUILD_ID}/config`,
      headers: mutHeaders,
      payload: { locale: 'fr', modLogChannelId: '200000000000000009' },
    });

    expect(res.statusCode).toBe(200);
    const writes = upsertCalls(prismaCalls);
    expect(writes).toHaveLength(1);
    // Everything else is left to the column defaults, so a first save can't stamp stale values onto the row.
    const { create } = writes[0]!.args[0] as { create: Record<string, unknown> };
    expect(create).toEqual({ guildId: GUILD_ID, locale: 'fr', modLogChannelId: '200000000000000009' });
    await app.close();
  });

  it('returns 401 without a session and writes nothing', async () => {
    const { app, prismaCalls } = await setUp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/guilds/${GUILD_ID}/config`,
      payload: { locale: 'fr' },
    });
    expect(res.statusCode).toBe(401);
    expect(upsertCalls(prismaCalls)).toHaveLength(0);
    await app.close();
  });

  it('returns 403 for a user without manage access and writes nothing', async () => {
    const { app, redis, prismaCalls } = await setUp();
    const other = await loginAs(app, redis, { userId: '888888888888888888' });
    await seedUserGuilds(redis, '888888888888888888', [{ id: GUILD_ID, owner: false, permissions: '0' }]);

    const res = await app.inject({
      method: 'PATCH',
      url: `/guilds/${GUILD_ID}/config`,
      headers: {
        cookie: other.cookieHeader,
        origin: 'http://localhost:3000',
        'x-csrf-token': other.session.csrfToken,
      },
      payload: { locale: 'fr' },
    });

    expect(res.statusCode).toBe(403);
    expect(upsertCalls(prismaCalls)).toHaveLength(0);
    await app.close();
  });
});
