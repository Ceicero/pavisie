import { describe, expect, it } from 'vitest';
import { buildTestApp, loginAs, seedUserGuilds } from './helpers/build-test-app';
import { pluginConfigFake } from './helpers/plugin-config-fake';

const GUILD_ID = '444444444444444444';
const USER_ID = '555555555555555555';

/** Minimal stateful `PluginState` fake — enough for the enable/disable round trip to be observable across requests. */
function pluginStateOverrides() {
  const store = new Map<string, boolean>();
  const keyOf = (args: { where: { guildId_pluginId: { guildId: string; pluginId: string } } }) =>
    `${args.where.guildId_pluginId.guildId}:${args.where.guildId_pluginId.pluginId}`;

  return {
    store,
    overrides: {
      pluginState: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test fake, args shape mirrors Prisma's generated types
        upsert: async (args: any) => {
          store.set(keyOf(args), args.create.enabled);
          return { ...args.create };
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test fake
        findUnique: async (args: any) => {
          const key = keyOf(args);
          return store.has(key) ? { enabled: store.get(key) } : null;
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test fake
        findMany: async (args: any) => {
          const guildId: string = args?.where?.guildId ?? GUILD_ID;
          return [...store.entries()]
            .filter(([key]) => key.startsWith(`${guildId}:`))
            .map(([key, enabled]) => ({ pluginId: key.split(':')[1], enabled }));
        },
      },
      guild: { findUnique: async () => ({ id: GUILD_ID, botPresent: true }) },
    },
  };
}

describe('plugin enable/disable', () => {
  it('toggles a plugin off then back on, persisting through the config store', async () => {
    const { overrides } = pluginStateOverrides();
    const { app, redis } = await buildTestApp(overrides);
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);

    const mutHeaders = {
      cookie: cookieHeader,
      origin: 'http://localhost:3000',
      'x-csrf-token': session.csrfToken,
    };

    const before = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/plugins`,
      headers: { cookie: cookieHeader },
    });
    expect(before.statusCode).toBe(200);
    const moderationBefore = before.json().find((p: { id: string }) => p.id === 'moderation');
    expect(moderationBefore.enabled).toBe(true); // moderation defaults to enabled

    const disable = await app.inject({
      method: 'POST',
      url: `/guilds/${GUILD_ID}/plugins/moderation/disable`,
      headers: mutHeaders,
    });
    expect(disable.statusCode).toBe(200);
    expect(disable.json()).toEqual({ ok: true });

    const afterDisable = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/plugins`,
      headers: { cookie: cookieHeader },
    });
    const moderationAfterDisable = afterDisable.json().find((p: { id: string }) => p.id === 'moderation');
    expect(moderationAfterDisable.enabled).toBe(false);

    const enable = await app.inject({
      method: 'POST',
      url: `/guilds/${GUILD_ID}/plugins/moderation/enable`,
      headers: mutHeaders,
    });
    expect(enable.statusCode).toBe(200);

    const afterEnable = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/plugins`,
      headers: { cookie: cookieHeader },
    });
    const moderationAfterEnable = afterEnable.json().find((p: { id: string }) => p.id === 'moderation');
    expect(moderationAfterEnable.enabled).toBe(true);

    await app.close();
  });

  it('refuses to disable the always-enabled admin plugin', async () => {
    const { overrides } = pluginStateOverrides();
    const { app, redis } = await buildTestApp(overrides);
    const { cookieHeader, session } = await loginAs(app, redis, { userId: `${USER_ID}1` });
    await seedUserGuilds(redis, `${USER_ID}1`, [{ id: GUILD_ID, owner: true, permissions: '8' }]);

    const res = await app.inject({
      method: 'POST',
      url: `/guilds/${GUILD_ID}/plugins/admin/disable`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error.message).not.toMatch(/always enabled/i); // internal errors are never exposed verbatim

    await app.close();
  });
});

/** Minimal stateful `PluginConfig` fake so GET reflects what a prior PUT stored, like the real Postgres-backed store. */
function pluginConfigOverrides() {
  const store = new Map<string, Record<string, unknown>>();

  return {
    store,
    overrides: {
      pluginConfig: pluginConfigFake(store),
      guild: { findUnique: async () => ({ id: GUILD_ID, botPresent: true }) },
    },
  };
}

describe('generic plugin config route never leaks or accepts a secret field', () => {
  it('GET never returns apiKeyEnc even if a legacy row somehow has one stored', async () => {
    const { overrides, store } = pluginConfigOverrides();
    store.set(`${GUILD_ID}:ai`, {
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKeyEnc: 'v1:should-never-be-sent',
    });
    const { app, redis } = await buildTestApp(overrides);
    const { cookieHeader } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);

    const res = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/plugins/ai/config`,
      headers: { cookie: cookieHeader },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.config.apiKeyEnc).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('should-never-be-sent');
    expect(body.config.provider).toBe('openai'); // non-secret fields still pass through
    expect(body.schema.properties.apiKeyEnc).toBeUndefined(); // the auto-form schema must not offer the field either

    await app.close();
  });

  it('PUT silently drops an apiKeyEnc field in the request body instead of writing it', async () => {
    const { overrides, store } = pluginConfigOverrides();
    const { app, redis } = await buildTestApp(overrides);
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);

    const res = await app.inject({
      method: 'PUT',
      url: `/guilds/${GUILD_ID}/plugins/ai/config`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      payload: { model: 'gpt-4o', apiKeyEnc: 'attacker-supplied-ciphertext' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().config.apiKeyEnc).toBeUndefined();
    const stored = store.get(`${GUILD_ID}:ai`)!;
    expect(stored.apiKeyEnc).toBeUndefined();
    expect(stored.model).toBe('gpt-4o');

    await app.close();
  });

  it('PUT rejects a secret field alongside a genuinely unknown one, naming only the unknown one', async () => {
    // Guards the ordering decision: the unknown-key check runs against the *full* configSchema (before
    // omitSecretFields strips anything), so a real secret field name is never reported as "unknown" — only an
    // actual typo/extra key is.
    const { overrides, store } = pluginConfigOverrides();
    const { app, redis } = await buildTestApp(overrides);
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);

    const res = await app.inject({
      method: 'PUT',
      url: `/guilds/${GUILD_ID}/plugins/ai/config`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      payload: { model: 'gpt-4o', apiKeyEnc: 'attacker-supplied-ciphertext', bogus: true },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/^Unknown config field\(s\): "bogus"\./);
    expect(store.has(`${GUILD_ID}:ai`)).toBe(false); // rejected before any write happened

    await app.close();
  });
});

describe('generic plugin config route rejects unknown top-level keys', () => {
  it('PUT rejects a wrongly-wrapped body (e.g. `{ config: {...} }`) with 400 and names the offending + valid keys', async () => {
    const { overrides, store } = pluginConfigOverrides();
    const { app, redis } = await buildTestApp(overrides);
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);

    const res = await app.inject({
      method: 'PUT',
      url: `/guilds/${GUILD_ID}/plugins/engagement/config`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      payload: { config: { rep: { cooldownHours: 1 } } },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: {
        code: 'validation_error',
        message:
          'Unknown config field(s): "config". Valid fields for plugin "engagement": leveling, rep, starboard, tempVoice.',
      },
    });
    expect(store.has(`${GUILD_ID}:engagement`)).toBe(false); // rejected before any write happened

    await app.close();
  });

  it('PUT accepts a valid partial patch (one top-level key) and merges it over the stored config', async () => {
    const { overrides, store } = pluginConfigOverrides();
    const { app, redis } = await buildTestApp(overrides);
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);

    const res = await app.inject({
      method: 'PUT',
      url: `/guilds/${GUILD_ID}/plugins/engagement/config`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      payload: { rep: { cooldownHours: 48 } },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.config.rep).toEqual({ enabled: true, cooldownHours: 48 });
    // Other sub-sections still come back with their own defaults, untouched by this partial patch.
    expect(body.config.leveling.rewardMode).toBe('stack');

    const stored = store.get(`${GUILD_ID}:engagement`)!;
    expect(Object.keys(stored)).toEqual(['rep']); // only the patched key was merged into the raw stored config
    expect(stored.rep).toEqual({ cooldownHours: 48 });

    await app.close();
  });

  it('rejects any key for a plugin whose configSchema is z.object({}) (integrations)', async () => {
    const { overrides, store } = pluginConfigOverrides();
    const { app, redis } = await buildTestApp(overrides);
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);

    const res = await app.inject({
      method: 'PUT',
      url: `/guilds/${GUILD_ID}/plugins/integrations/config`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      payload: { enabled: true },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe(
      'Unknown config field(s): "enabled". Valid fields for plugin "integrations": .',
    );
    expect(store.has(`${GUILD_ID}:integrations`)).toBe(false);

    await app.close();
  });
});
