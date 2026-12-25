import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ postAlert: vi.fn() }));
vi.mock('../embeds', () => ({ postAlert: mocks.postAlert }));

// No static imports of project code: see `twitch-chat-helix.test.ts` (`ENCRYPTION_KEY` must be set first).
let core: typeof import('@pavisie/core');
let createTestContext: typeof import('../../sdk/testing').createTestContext;
let http: typeof import('../http');
let pollJobs: typeof import('../jobs/poll');
let tokenRefreshJob: typeof import('../jobs/token-refresh').tokenRefreshJob;
let helix: typeof import('../twitch-chat/helix');

/** A provider that accepts the connection and then goes quiet: before any headers, or (`/stall-body`) half-way
 * through the response. */
let server: Server;
let baseUrl: string;

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
const TEST_TIMEOUT_MS = 50;

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? randomBytes(32).toString('base64');
  core = await import('@pavisie/core');
  ({ createTestContext } = await import('../../sdk/testing'));
  http = await import('../http');
  pollJobs = await import('../jobs/poll');
  ({ tokenRefreshJob } = await import('../jobs/token-refresh'));
  helix = await import('../twitch-chat/helix');

  server = createServer((req, res) => {
    if (req.url !== '/stall-body') return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"data":');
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
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

type ContextOverrides = NonNullable<Parameters<typeof createTestContext>[0]>;

function contextWithEnv(env: Record<string, string>, prismaOverrides: ContextOverrides['prismaOverrides']) {
  const { ctx } = createTestContext({ prismaOverrides });
  return { ...ctx, env: { ...ctx.env, ...env } } as typeof ctx;
}

/** Shortens whatever limit the code under test asks for, so a stalled call ends quickly. A call that asks for no
 * limit at all still hangs, and the test fails on vitest's own timeout. */
function shortenTimeouts() {
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(TEST_TIMEOUT_MS));
}

/** Sends every request whose URL matches `stalled` to the stalling server; answers the rest with `respond`. */
function routeFetch(
  stalled: RegExp,
  path: string,
  respond: (url: string) => Response = () => new Response('{}'),
) {
  const spy = vi.fn((url: string | URL | Request, init?: RequestInit) =>
    stalled.test(String(url)) ? realFetch(`${baseUrl}${path}`, init) : Promise.resolve(respond(String(url))),
  );
  globalThis.fetch = spy as unknown as typeof fetch;
  return spy;
}

describe('providerFetch', () => {
  it('rejects with a TimeoutError when no headers arrive', async () => {
    const err = await http
      .providerFetch(`${baseUrl}/stall-headers`, {}, TEST_TIMEOUT_MS)
      .catch((e: unknown) => e);
    expect(http.isTimeoutError(err)).toBe(true);
  });

  it('rejects with a TimeoutError when the body stops half-way', async () => {
    const res = await http.providerFetch(`${baseUrl}/stall-body`, {}, 500);
    expect(res.status).toBe(200); // the headers did arrive
    expect(http.isTimeoutError(await res.json().catch((e: unknown) => e))).toBe(true);
  });

  it('gives up before the 15s token refresh lock expires', async () => {
    const timeout = shortenTimeouts();
    await http.providerFetch(`${baseUrl}/stall-headers`).catch(() => undefined);
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout.mock.calls[0]![0]).toBeLessThan(15_000);
  });
});

describe('integrations source', () => {
  it('only calls fetch directly where the call sets its own limit', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const callers = (readdirSync(root, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts') && !file.includes('__tests__'))
      .filter((file) =>
        /(?<![\w.])(?:globalThis\.)?fetch\((?!\))/.test(readFileSync(join(root, file), 'utf8')),
      );
    expect(callers.sort()).toEqual(['delivery.ts', 'http.ts']);
  });
});

describe('poll jobs with a stalled provider', () => {
  const connection = (id: string, target: string) => ({
    id,
    guildId: `guild-${id}`,
    provider: 'REDDIT',
    status: 'CONNECTED',
    config: { target, channelId: '123456789012345678' },
  });

  it.each(['/stall-headers', '/stall-body'])(
    'records the timeout and still alerts the next server (%s)',
    async (path) => {
      shortenTimeouts();
      routeFetch(/\/r\/slow\//, path, (url) =>
        url.includes('access_token')
          ? Response.json({ access_token: 'app-token', expires_in: 3600 })
          : Response.json({
              data: {
                children: [
                  {
                    data: {
                      id: 'post-1',
                      title: 'Hello',
                      permalink: '/r/healthy/1',
                      subreddit: 'healthy',
                      author: 'a',
                    },
                  },
                ],
              },
            }),
      );
      const updates: { where: { id: string }; data: Record<string, unknown> }[] = [];
      const ctx = contextWithEnv(
        { REDDIT_CLIENT_ID: 'id', REDDIT_CLIENT_SECRET: 'secret', REDDIT_USER_AGENT: 'ua' },
        {
          integrationConnection: {
            findMany: async () => [connection('slow', 'slow'), connection('healthy', 'healthy')],
            update: async (args: unknown) => {
              updates.push(args as (typeof updates)[number]);
              return {};
            },
          },
        },
      );

      await ctx.redis.flushall(); // ioredis-mock shares its data between contexts, and alerts are deduped there

      await pollJobs.pollRedditJob.processor(ctx, {} as never);

      expect(updates).toEqual([
        {
          where: { id: 'slow' },
          data: { status: 'ERROR', lastError: expect.stringContaining('took too long to respond') },
        },
        { where: { id: 'healthy' }, data: expect.objectContaining({ status: 'CONNECTED', lastError: null }) },
      ]);
      expect(mocks.postAlert).toHaveBeenCalledTimes(1);
      expect(mocks.postAlert.mock.calls[0]![1]).toMatchObject({ guildId: 'guild-healthy' });
    },
  );
});

describe('Twitch live alerts with a stalled EventSub API', () => {
  it('leaves the connection as it was, so live pushes keep being delivered', async () => {
    shortenTimeouts();
    const fetchSpy = routeFetch(/eventsub\/subscriptions/, '/stall-headers', (url) =>
      url.includes('oauth2/token')
        ? Response.json({ access_token: 'app-token', expires_in: 3600 })
        : Response.json({ data: [{ id: '1', login: 'streamer', display_name: 'Streamer' }] }),
    );
    const update = vi.fn(async () => ({}));
    const connection = {
      id: 'twitch-1',
      guildId: 'guild-1',
      provider: 'TWITCH',
      status: 'CONNECTED',
      config: { target: 'streamer', channelId: '123456789012345678' },
    };
    const ctx = contextWithEnv(
      {
        TWITCH_CLIENT_ID: 'id',
        TWITCH_CLIENT_SECRET: 'secret',
        TWITCH_EVENTSUB_SECRET: 'eventsub',
        PUBLIC_WEBHOOK_BASE_URL: 'https://api.example.com',
      },
      { integrationConnection: { findMany: async () => [connection], update } },
    );

    await pollJobs.pollTwitchJob.processor(ctx, {} as never);

    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('eventsub/subscriptions'))).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('token refresh with a stalled provider', () => {
  it('moves on to the next token', async () => {
    shortenTimeouts();
    routeFetch(/oauth2\.googleapis\.com/, '/stall-headers', () =>
      Response.json({ access_token: 'fresh', expires_in: 3600 }),
    );
    const token = (id: string, provider: string) => ({
      id,
      connectionId: `conn-${id}`,
      accessTokenEnc: core.encryptSecret('old'),
      refreshTokenEnc: core.encryptSecret('refresh'),
      expiresAt: new Date(Date.now() + 60_000),
      connection: { id: `conn-${id}`, provider },
    });
    const refreshed: string[] = [];
    const markError = vi.fn(async () => ({}));
    const ctx = contextWithEnv(
      {
        GOOGLE_CLIENT_ID: 'g',
        GOOGLE_CLIENT_SECRET: 'g',
        MICROSOFT_CLIENT_ID: 'm',
        MICROSOFT_CLIENT_SECRET: 'm',
      },
      {
        oAuthToken: {
          findMany: async () => [
            token('google', 'GOOGLE_CALENDAR'),
            token('microsoft', 'MICROSOFT_CALENDAR'),
          ],
          update: async (args: unknown) => {
            refreshed.push((args as { where: { id: string } }).where.id);
            return {};
          },
        },
        integrationConnection: { update: markError },
      },
    );

    await tokenRefreshJob.processor(ctx, {} as never);

    expect(refreshed).toEqual(['microsoft']);
    expect(markError).not.toHaveBeenCalled(); // a slow provider must not tell the admin to reconnect
  });
});

describe('Twitch chat with a stalled Twitch', () => {
  const identity = (expiresInMs: number) => ({
    id: 'identity-1',
    botUserId: 'bot-1',
    botLogin: 'pavisiebot',
    accessTokenEnc: core.encryptSecret('access'),
    refreshTokenEnc: core.encryptSecret('refresh'),
    expiresAt: new Date(Date.now() + expiresInMs),
    status: 'CONNECTED',
    lastError: null,
  });
  const env = { TWITCH_CLIENT_ID: 'id', TWITCH_CLIENT_SECRET: 'secret' };

  it('fails the bot token refresh without marking the bot account broken, and frees the refresh lock', async () => {
    shortenTimeouts();
    const fetchSpy = routeFetch(/oauth2\/token/, '/stall-headers');
    const update = vi.fn(async () => ({}));
    const ctx = contextWithEnv(env, {
      twitchBotIdentity: { findFirst: async () => identity(60_000), update },
    });

    expect(await helix.getBotAccessToken(ctx)).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(await ctx.redis.get(core.redisKey('integrations', 'twitchchat', 'refreshlock'))).toBeNull();
  });

  it('reports a subscription create as failed instead of holding up the reconcile pass', async () => {
    shortenTimeouts();
    const fetchSpy = routeFetch(/eventsub\/subscriptions/, '/stall-headers');
    const ctx = contextWithEnv(env, { twitchBotIdentity: { findFirst: async () => identity(3_600_000) } });

    expect(await helix.createChatSubscription(ctx, 'session', 'broadcaster')).toMatchObject({ ok: false });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
