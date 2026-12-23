import { describe, expect, it, vi } from 'vitest';
import { buildTestApp, loginAs, seedUserGuilds } from './helpers/build-test-app';

const GUILD_ID = '555555555555555555';
const USER_ID = '666666666666666666';
const REQUEST_ID = 'export-req-1';

async function setUpAuthedApp(prismaOverrides: Record<string, unknown> = {}) {
  const { app, redis, prisma, prismaCalls } = await buildTestApp({
    guild: { findUnique: async () => ({ id: GUILD_ID, botPresent: true }) },
    ...prismaOverrides,
  });
  const { cookieHeader } = await loginAs(app, redis, { userId: USER_ID });
  await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);
  return { app, cookieHeader, prisma, prismaCalls };
}

describe('GET /guilds/:guildId/data/requests/:requestId/download', () => {
  it('streams the export JSON with a download-friendly Content-Disposition when the request is completed', async () => {
    const { app, cookieHeader, prismaCalls } = await setUpAuthedApp({
      dataRequest: {
        findFirst: async () => ({
          id: REQUEST_ID,
          guildId: GUILD_ID,
          type: 'EXPORT',
          status: 'DONE',
          resultExpiresAt: new Date(Date.now() + 86_400_000),
        }),
      },
      dataExportBlob: {
        findUnique: async () => ({ requestId: REQUEST_ID, content: '{"guild":{"id":"555555555555555555"}}' }),
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/data/requests/${REQUEST_ID}/download`,
      headers: { cookie: cookieHeader },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.body).toContain('555555555555555555');
    const audit = prismaCalls.find((c) => c.model === 'auditLog' && c.method === 'create');
    expect(audit).toBeDefined();
    expect(JSON.stringify(audit!.args)).toContain('data.export.download');
    expect(JSON.stringify(audit!.args)).toContain(USER_ID);

    await app.close();
  });

  it('rejects downloading a request that is still pending', async () => {
    const { app, cookieHeader } = await setUpAuthedApp({
      dataRequest: {
        findFirst: async () => ({
          id: REQUEST_ID,
          guildId: GUILD_ID,
          type: 'EXPORT',
          status: 'PENDING',
          resultExpiresAt: null,
        }),
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/data/requests/${REQUEST_ID}/download`,
      headers: { cookie: cookieHeader },
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('404s for a request id that does not belong to this guild', async () => {
    const { app, cookieHeader } = await setUpAuthedApp({
      dataRequest: { findFirst: async () => null },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/data/requests/${REQUEST_ID}/download`,
      headers: { cookie: cookieHeader },
    });

    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('rejects an expired export link', async () => {
    const { app, cookieHeader } = await setUpAuthedApp({
      dataRequest: {
        findFirst: async () => ({
          id: REQUEST_ID,
          guildId: GUILD_ID,
          type: 'EXPORT',
          status: 'DONE',
          resultExpiresAt: new Date(Date.now() - 1000),
        }),
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/guilds/${GUILD_ID}/data/requests/${REQUEST_ID}/download`,
      headers: { cookie: cookieHeader },
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe('POST /guilds/:guildId/data/{export,delete}', () => {
  type Row = Record<string, unknown> & { id: string; status: string };

  /** One authed app over a stateful `dataRequest` row. `timeline` interleaves DB writes with queue adds, so order is observable. */
  async function setUpRequests(
    options: {
      auditFails?: boolean;
      queueFails?: boolean;
      queueHangs?: boolean;
      markFailedFails?: boolean;
      claimedByWorker?: boolean;
    } = {},
  ) {
    const timeline: string[] = [];
    let row: Row | null = null;
    const { app, redis, prismaCalls, queues } = await buildTestApp({
      guild: { findUnique: async () => ({ id: GUILD_ID, name: 'Test Guild', botPresent: true }) },
      dataRequest: {
        create: async (...args: unknown[]) => {
          timeline.push('request');
          row = {
            id: REQUEST_ID,
            resultUrl: null,
            completedAt: null,
            createdAt: new Date('2026-01-01T00:00:00Z'),
            ...(args[0] as { data: { status: string } }).data,
          };
          return { ...row };
        },
        updateMany: async (...args: unknown[]) => {
          if (options.markFailedFails) throw new Error('database down');
          const { where, data } = args[0] as { where: Record<string, unknown>; data: object };
          if (!row || Object.entries(where).some(([key, value]) => row![key] !== value)) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      },
      auditLog: {
        create: async () => {
          timeline.push('audit');
          if (options.auditFails) throw new Error('audit write failed');
          return {};
        },
      },
    });
    const fake = queues.dataRequests();
    queues.dataRequests = () => ({
      add: async (name, data) => {
        timeline.push(`queue:${name}`);
        if (options.claimedByWorker) row!.status = 'RUNNING';
        if (options.queueHangs) return new Promise(() => {});
        if (options.queueFails) throw new Error('redis down');
        return fake.add(name, data);
      },
    });
    const { cookieHeader, session } = await loginAs(app, redis, { userId: USER_ID });
    await seedUserGuilds(redis, USER_ID, [{ id: GUILD_ID, owner: true, permissions: '8' }]);
    const post = (kind: 'export' | 'delete', confirm = GUILD_ID) =>
      app.inject({
        method: 'POST',
        url: `/guilds/${GUILD_ID}/data/${kind}`,
        headers: {
          cookie: cookieHeader,
          origin: 'http://localhost:3000',
          'x-csrf-token': session.csrfToken,
        },
        ...(kind === 'delete' ? { payload: { confirm } } : {}),
      });
    return { app, post, timeline, queues, prismaCalls, currentRow: () => row };
  }

  describe.each(['export', 'delete'] as const)('%s', (kind) => {
    it('commits the request and its audit row together, then queues the job', async () => {
      const { app, post, timeline, queues, prismaCalls } = await setUpRequests();

      const res = await post(kind);

      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ id: REQUEST_ID, type: kind, status: 'pending' });
      expect(timeline).toEqual(['request', 'audit', `queue:${kind}`]);
      expect(queues.calls).toEqual([
        {
          queue: 'data-requests',
          name: kind,
          data: { requestId: REQUEST_ID, guildId: GUILD_ID, requestedBy: USER_ID },
        },
      ]);
      const writes = prismaCalls.filter((c) => c.method === 'create');
      expect(writes.map((c) => [c.model, c.inTransaction])).toEqual([
        ['dataRequest', true],
        ['auditLog', true],
      ]);
      expect((writes[1]!.args[0] as { data: unknown }).data).toMatchObject({
        guildId: GUILD_ID,
        actorId: USER_ID,
        action: `data.${kind}.request`,
        targetId: REQUEST_ID,
      });
      await app.close();
    });

    it('never queues the job when the audit write fails', async () => {
      const { app, post, queues, timeline } = await setUpRequests({ auditFails: true });

      const res = await post(kind);

      expect(res.statusCode).toBe(500);
      expect(timeline).toEqual(['request', 'audit']);
      expect(queues.calls).toEqual([]);
      await app.close();
    });

    it('marks the request failed and answers 503 when the job cannot be queued', async () => {
      const { app, post, currentRow } = await setUpRequests({ queueFails: true });

      const res = await post(kind);

      expect(res.statusCode).toBe(503);
      expect(res.body).toContain('data_request_not_queued');
      expect(res.body).toContain('could not be queued right now');
      expect(res.body).not.toContain('redis down');
      expect(currentRow()).toMatchObject({ status: 'FAILED', error: 'The request could not be queued.' });
      await app.close();
    });
  });

  it('accepts the request when a worker already started a job whose add reported an error', async () => {
    const { app, post, currentRow } = await setUpRequests({ queueFails: true, claimedByWorker: true });

    const res = await post('export');

    expect(res.statusCode).toBe(202);
    expect(currentRow()).toMatchObject({ status: 'RUNNING' });
    await app.close();
  });

  it('gives up on an add that never settles, as during a Redis outage', async () => {
    const { app, post, currentRow, timeline } = await setUpRequests({ queueHangs: true });
    // Fire only the route's own 5s timer early; every other timer keeps its real delay.
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) =>
        realSetTimeout(fn, ms === 5000 ? 5 : ms, ...(rest as []))) as typeof setTimeout);

    try {
      const res = await post('delete');

      expect(timeline).toEqual(['request', 'audit', 'queue:delete']);
      expect(res.statusCode).toBe(503);
      expect(currentRow()).toMatchObject({ status: 'FAILED' });
    } finally {
      spy.mockRestore();
    }
    await app.close();
  });

  it('answers a generic 500 when marking the request failed also fails, since the outcome is unknown', async () => {
    const { app, post } = await setUpRequests({ queueFails: true, markFailedFails: true });

    const res = await post('delete');

    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('data_request_not_queued');
    await app.close();
  });

  it('records and queues nothing when the delete confirmation does not match', async () => {
    const { app, post, timeline } = await setUpRequests();

    const res = await post('delete', 'some other server');

    expect(res.statusCode).toBe(400);
    expect(timeline).toEqual([]);
    await app.close();
  });
});
