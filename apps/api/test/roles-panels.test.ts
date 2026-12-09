import { describe, expect, it, vi } from 'vitest';
import { buildTestApp, loginAs, seedUserGuilds } from './helpers/build-test-app';

// Discord role-hierarchy checks need a live bot token; they are covered elsewhere. Here we only care about persistence.
vi.mock('../src/lib/roles/assignability', () => ({ assertPanelRolesAssignable: async () => undefined }));

const GUILD_ID = '666666666666666666';
const USER_ID = '777777777777777777';
const PANEL_ID = 'panel1';

describe('roles: panel update', () => {
  it('replaces options in the same update call, never in a separate delete', async () => {
    const row = {
      id: PANEL_ID,
      guildId: GUILD_ID,
      channelId: '1',
      messageId: null,
      title: 'Pick',
      description: null,
      style: 'BUTTONS',
      maxSelections: null,
      groupId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      options: [],
    };
    const { app, redis, prismaCalls } = await buildTestApp({
      rolePanel: { findFirst: async () => row, update: async () => row },
      guild: { findUnique: async () => ({ id: GUILD_ID, botPresent: true }) },
      pluginConfig: { findUnique: async () => null, upsert: async () => ({ config: {} }) },
    });
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);

    const res = await app.inject({
      method: 'PUT',
      url: `/guilds/${GUILD_ID}/roles/panels/${PANEL_ID}`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      payload: { options: [{ roleId: '5', label: 'A' }] },
    });
    expect(res.statusCode).toBe(200);

    expect(prismaCalls.some((c) => c.model === 'rolePanelOption' && c.method === 'deleteMany')).toBe(false);
    const update = prismaCalls.find((c) => c.model === 'rolePanel' && c.method === 'update');
    const data = (update!.args[0] as { data: { options: { deleteMany: unknown; create: unknown[] } } }).data;
    expect(data.options.deleteMany).toEqual({});
    expect(data.options.create).toHaveLength(1);
  });

  it('keeps the submitted option order when the dashboard omits position', async () => {
    const { app, cookieHeader, session, prismaCalls } = await setupPanelApp();
    const res = await app.inject({
      method: 'PUT',
      url: `/guilds/${GUILD_ID}/roles/panels/${PANEL_ID}`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      payload: {
        options: [
          { roleId: '5', label: 'A' },
          { roleId: '6', label: 'B' },
          { roleId: '7', label: 'C' },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(createdPositions(prismaCalls, 'update')).toEqual([0, 1, 2]);
  });

  it('honors an explicit position on update', async () => {
    const { app, cookieHeader, session, prismaCalls } = await setupPanelApp();
    const res = await app.inject({
      method: 'PUT',
      url: `/guilds/${GUILD_ID}/roles/panels/${PANEL_ID}`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      payload: {
        options: [
          { roleId: '5', label: 'A', position: 2 },
          { roleId: '6', label: 'B', position: 0 },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(createdPositions(prismaCalls, 'update')).toEqual([2, 0]);
  });
});

describe('roles: panel create', () => {
  it('keeps the submitted option order when the dashboard omits position', async () => {
    const { app, cookieHeader, session, prismaCalls } = await setupPanelApp();
    const res = await app.inject({
      method: 'POST',
      url: `/guilds/${GUILD_ID}/roles/panels`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      payload: {
        channelId: '1',
        title: 'Pick',
        style: 'BUTTONS',
        options: [
          { roleId: '5', label: 'A' },
          { roleId: '6', label: 'B' },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    expect(createdPositions(prismaCalls, 'create')).toEqual([0, 1]);
  });
});

function panelRow() {
  return {
    id: PANEL_ID,
    guildId: GUILD_ID,
    channelId: '1',
    messageId: null,
    title: 'Pick',
    description: null,
    style: 'BUTTONS',
    maxSelections: null,
    groupId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    options: [],
  };
}

async function setupPanelApp() {
  const row = panelRow();
  const { app, redis, prismaCalls } = await buildTestApp({
    rolePanel: { findFirst: async () => row, update: async () => row, create: async () => row },
    guild: { findUnique: async () => ({ id: GUILD_ID, botPresent: true }) },
    pluginConfig: { findUnique: async () => null, upsert: async () => ({ config: {} }) },
  });
  const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
  await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);
  return { app, cookieHeader, session, prismaCalls };
}

/** Positions of the option rows written by the `rolePanel.create`/`rolePanel.update` nested write, in submitted order. */
function createdPositions(
  prismaCalls: { model: string; method: string; args: unknown[] }[],
  method: 'create' | 'update',
): unknown[] {
  const call = prismaCalls.find((c) => c.model === 'rolePanel' && c.method === method);
  const data = (call!.args[0] as { data: { options: { create: { position: unknown }[] } } }).data;
  return data.options.create.map((o) => o.position);
}

describe('roles: panel writes are audited in one transaction', () => {
  type Tx = { model: string; method: string; inTransaction?: boolean };
  const flow = (calls: Tx[], write: string) =>
    calls
      .filter((c) => [write, 'auditLog.create'].includes(`${c.model}.${c.method}`))
      .map((c) => `${c.model}.${c.method}:${c.inTransaction === true}`);

  const cases = [
    {
      name: 'create',
      method: 'POST',
      path: '',
      payload: { channelId: '1', title: 'Pick', style: 'BUTTONS', options: [{ roleId: '5', label: 'A' }] },
      status: 201,
    },
    { name: 'update', method: 'PUT', path: `/${PANEL_ID}`, payload: { title: 'New' }, status: 200 },
    { name: 'delete', method: 'DELETE', path: `/${PANEL_ID}`, payload: undefined, status: 204 },
  ] as const;

  it.each(cases)('panel $name writes then audits on the transaction client', async (c) => {
    const { app, cookieHeader, session, prismaCalls } = await setupPanelApp();
    prismaCalls.length = 0;
    const res = await app.inject({
      method: c.method,
      url: `/guilds/${GUILD_ID}/roles/panels${c.path}`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
      ...(c.payload ? { payload: c.payload } : {}),
    });
    expect(res.statusCode).toBe(c.status);
    const write = c.name === 'create' ? 'rolePanel.create' : 'rolePanel.update';
    expect(flow(prismaCalls as Tx[], write)).toEqual([`${write}:true`, 'auditLog.create:true']);
    await app.close();
  });

  it('panel delete answers 500 when the audit write fails, after the soft delete ran on the transaction client', async () => {
    const row = panelRow();
    const { app, redis, prismaCalls } = await buildTestApp({
      rolePanel: { findFirst: async () => row, update: async () => row },
      guild: { findUnique: async () => ({ id: GUILD_ID, botPresent: true }) },
      auditLog: {
        create: async () => {
          throw new Error('audit write failed');
        },
      },
    });
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);
    const res = await app.inject({
      method: 'DELETE',
      url: `/guilds/${GUILD_ID}/roles/panels/${PANEL_ID}`,
      headers: { cookie: cookieHeader, origin: 'http://localhost:3000', 'x-csrf-token': session.csrfToken },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(flow(prismaCalls as Tx[], 'rolePanel.update')).toEqual([
      'rolePanel.update:true',
      'auditLog.create:true',
    ]);
    await app.close();
  });
});
