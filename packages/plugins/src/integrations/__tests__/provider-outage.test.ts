import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ postAlert: vi.fn() }));
vi.mock('../embeds', () => ({ postAlert: mocks.postAlert }));

// No static imports of project code: see `twitch-chat-helix.test.ts` (`ENCRYPTION_KEY` must be set first).
let core: typeof import('@pavisie/core');
let createTestContext: typeof import('../../sdk/testing').createTestContext;
let http: typeof import('../http');
let pollJobs: typeof import('../jobs/poll');
let tokenRefreshJob: typeof import('../jobs/token-refresh').tokenRefreshJob;
let twitch: typeof import('../providers/twitch');

/** Drops the connection: before answering, or (`/drop-body`) half-way through the response. */
let server: Server;
let baseUrl: string;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? randomBytes(32).toString('base64');
  core = await import('@pavisie/core');
  ({ createTestContext } = await import('../../sdk/testing'));
  http = await import('../http');
  pollJobs = await import('../jobs/poll');
  ({ tokenRefreshJob } = await import('../jobs/token-refresh'));
  twitch = await import('../providers/twitch');

  server = createServer((req, res) => {
    if (req.url !== '/drop-body') {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"data":');
    setTimeout(() => req.socket.destroy(), 20);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  mocks.postAlert.mockReset();
  mocks.postAlert.mockResolvedValue(true);
  twitch.resetTwitchEventSubState();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

type ContextOverrides = NonNullable<Parameters<typeof createTestContext>[0]>;

async function contextWithEnv(
  env: Record<string, string>,
  prismaOverrides: ContextOverrides['prismaOverrides'],
) {
  const { ctx } = createTestContext({ prismaOverrides });
  await ctx.redis.flushall(); // ioredis-mock shares its data between contexts, and alerts are deduped there
  return { ...ctx, env: { ...ctx.env, ...env } } as typeof ctx;
}

const drop =
  (path = '/drop') =>
  () =>
    realFetch(`${baseUrl}${path}`);

/** Answers requests whose URL matches `broken` with `fail`, and the rest with `respond`. */
function routeFetch(
  broken: RegExp,
  fail: () => Promise<Response>,
  respond: (url: string) => Response = () => Response.json({ access_token: 'fresh', expires_in: 3600 }),
) {
  globalThis.fetch = vi.fn((url: string | URL | Request) =>
    broken.test(String(url)) ? fail() : Promise.resolve(respond(String(url))),
  ) as unknown as typeof fetch;
}

describe('isProviderOutage', () => {
  it.each(['/drop', '/drop-body'])('recognises a dropped connection (%s)', async (path) => {
    const err = await realFetch(`${baseUrl}${path}`)
      .then((res) => res.json())
      .catch((e: unknown) => e);
    expect(http.isProviderOutage(err)).toBe(true);
  });

  it('does not excuse our own mistakes', async () => {
    expect(http.isProviderOutage(await realFetch('not a url').catch((e: unknown) => e))).toBe(false);
    expect(http.isProviderOutage(new TypeError('x is not a function'))).toBe(false);
  });
});

describe('token refresh', () => {
  const env = {
    GOOGLE_CLIENT_ID: 'g',
    GOOGLE_CLIENT_SECRET: 'g',
    MICROSOFT_CLIENT_ID: 'm',
    MICROSOFT_CLIENT_SECRET: 'm',
  };
  const token = (id: string, provider: string) => ({
    id,
    connectionId: `conn-${id}`,
    accessTokenEnc: core.encryptSecret('old'),
    refreshTokenEnc: core.encryptSecret('refresh'),
    expiresAt: new Date(Date.now() + 60_000),
    connection: { id: `conn-${id}`, provider },
  });

  async function run(tokens: ReturnType<typeof token>[]) {
    const refreshed: string[] = [];
    const markError = vi.fn(async (_args: unknown) => ({}));
    const ctx = await contextWithEnv(env, {
      oAuthToken: {
        findMany: async () => tokens,
        update: async (args: unknown) => {
          refreshed.push((args as { where: { id: string } }).where.id);
          return {};
        },
      },
      integrationConnection: { update: markError },
    });
    await tokenRefreshJob.processor(ctx, {} as never);
    return { refreshed, markError };
  }

  const outages: [string, () => Promise<Response>][] = [
    ['drops the connection', () => drop()()],
    ['answers 503', async () => new Response('', { status: 503 })],
    ['answers 429', async () => new Response('', { status: 429 })],
  ];

  it.each(outages)('does not ask the admin to reconnect when the provider %s', async (_name, fail) => {
    routeFetch(/googleapis|graph\.instagram/, fail);
    const { refreshed, markError } = await run([
      token('google', 'GOOGLE_CALENDAR'),
      token('insta', 'INSTAGRAM'),
      token('microsoft', 'MICROSOFT_CALENDAR'),
    ]);
    expect(markError).not.toHaveBeenCalled();
    expect(refreshed).toEqual(['microsoft']);
  });

  it('still asks the admin to reconnect when the provider rejects the grant', async () => {
    routeFetch(/googleapis/, async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const { markError } = await run([token('google', 'GOOGLE_CALENDAR')]);
    expect(markError).toHaveBeenCalledWith({
      where: { id: 'conn-google' },
      data: { status: 'ERROR', lastError: expect.stringContaining('reconnect') },
    });
  });

  it('refreshes the remaining tokens when one cannot be decrypted', async () => {
    routeFetch(/$^/, drop());
    const { refreshed } = await run([
      { ...token('broken', 'GOOGLE_CALENDAR'), refreshTokenEnc: 'not-a-ciphertext' },
      token('microsoft', 'MICROSOFT_CALENDAR'),
    ]);
    expect(refreshed).toEqual(['microsoft']);
  });
});

describe('calendar poll', () => {
  it('reports an outage, not a lost authorization, when the token refresh cannot reach the provider', async () => {
    routeFetch(/oauth2\.googleapis/, drop());
    const update = vi.fn(async (_args: unknown) => ({}));
    const ctx = await contextWithEnv(
      { GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'g' },
      {
        oAuthToken: {
          findUnique: async () => ({
            id: 't',
            accessTokenEnc: core.encryptSecret('old'),
            refreshTokenEnc: core.encryptSecret('refresh'),
            expiresAt: new Date(Date.now() - 1000),
          }),
        },
        integrationConnection: {
          findMany: async () => [{ id: 'cal', guildId: 'g1', provider: 'GOOGLE_CALENDAR', config: {} }],
          update,
        },
      },
    );
    await pollJobs.pollGoogleCalendarJob.processor(ctx, {} as never);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![0]).toMatchObject({
      data: { lastError: expect.stringContaining('not available right now') },
    });
  });
});

describe('Twitch live alerts', () => {
  const connection = (id: string) => ({
    id,
    guildId: `guild-${id}`,
    provider: 'TWITCH',
    status: 'CONNECTED',
    config: { target: 'streamer', channelId: '123456789012345678' },
  });
  const env = {
    TWITCH_CLIENT_ID: 'id',
    TWITCH_CLIENT_SECRET: 'secret',
    TWITCH_EVENTSUB_SECRET: 'eventsub',
    PUBLIC_WEBHOOK_BASE_URL: 'https://api.example.com',
  };

  it.each([
    ['the app token request', /oauth2\/token/, '/drop'],
    ['the subscription list', /eventsub\/subscriptions/, '/drop'],
    ['the subscription list body', /eventsub\/subscriptions/, '/drop-body'],
  ])('leaves the connection CONNECTED when Twitch drops %s', async (_name, broken, path) => {
    routeFetch(broken, drop(path), (url) =>
      url.includes('oauth2/token')
        ? Response.json({ access_token: 'app-token', expires_in: 3600 })
        : Response.json({ data: [{ id: '1', login: 'streamer', display_name: 'Streamer' }] }),
    );
    const update = vi.fn(async () => ({}));
    const ctx = await contextWithEnv(env, {
      integrationConnection: { findMany: async () => [connection('a')], update },
    });
    await pollJobs.pollTwitchJob.processor(ctx, {} as never);
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    [408, false],
    [503, false],
    [403, true],
  ])('answering %i to a subscription create marks the connection broken: %s', async (status, broken) => {
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('oauth2/token'))
        return Response.json({ access_token: 'app-token', expires_in: 3600 });
      if (init?.method === 'POST') return new Response('', { status });
      if (String(url).includes('eventsub/subscriptions')) return Response.json({ data: [] });
      return Response.json({ data: [{ id: '1', login: 'streamer', display_name: 'Streamer' }] });
    }) as unknown as typeof fetch;
    const update = vi.fn(async () => ({}));
    const ctx = await contextWithEnv(env, {
      integrationConnection: { findMany: async () => [connection('a')], update },
    });
    await pollJobs.pollTwitchJob.processor(ctx, {} as never);
    expect(update).toHaveBeenCalledTimes(broken ? 1 : 0);
  });

  it('still alerts the other servers when one server fails', async () => {
    const ctx = await contextWithEnv(env, {
      integrationConnection: {
        findMany: async () => [connection('a'), connection('b')],
        update: async (args: unknown) => {
          if ((args as { where: { id: string } }).where.id === 'a') throw new Error('database unavailable');
          return {};
        },
      },
    });
    await twitch.twitchProvider.handleInbound!(ctx, null, {
      eventType: 'stream.online',
      payload: {
        subscription: { type: 'stream.online' },
        event: { id: 'stream-1', broadcaster_user_login: 'streamer', broadcaster_user_name: 'Streamer' },
      },
    });
    expect(mocks.postAlert.mock.calls.map((call) => call[1].guildId)).toEqual(['guild-a', 'guild-b']);
  });
});
