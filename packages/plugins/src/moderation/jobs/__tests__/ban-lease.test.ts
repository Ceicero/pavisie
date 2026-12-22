import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { redisKey } from '@pavisie/core';
import { createTestContext } from '../../../sdk/testing';
import { ModerationServiceImpl } from '../../service';
import { expireJob } from '../expire';
import { liftTempBan } from '../ban-expiry';

const GUILD_ID = '111111111111111111';
const TARGET_ID = '222222222222222222';
const OLD_CASE_ID = 'case-old';
const LEASE_KEY = redisKey('moderation', 'ban-lease', GUILD_ID, TARGET_ID);

interface CaseRow {
  id: string;
  guildId: string;
  caseNumber: number;
  type: string;
  targetId: string;
  moderatorId: string;
  reason: string | null;
  expiresAt: Date | null;
  expiredAt: Date | null;
  deletedAt: Date | null;
  durationMs: number | null;
  metadata: unknown;
  [key: string]: unknown;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeJob(caseId: string): Job<{ caseId: string }> {
  return { data: { caseId } } as unknown as Job<{ caseId: string }>;
}

/**
 * A stateful guild: Discord's ban list plus the moderation case table, with the subset of Prisma the service and the
 * expiry job touch. `hooks` lets a test pause Discord calls to interleave a second actor at an exact point.
 */
function buildWorld(
  hooks: {
    /** Runs after the ban is applied; `callIndex` is 0 for the first `bans.create`. May throw to fail that call. */
    onCreate?: (callIndex: number) => Promise<void>;
    onRemove?: () => void | Promise<void>;
    onFindFirst?: () => Promise<void>;
    /** Discord error code `bans.fetch` rejects with; default: resolves while the member is banned, else 10026. */
    fetchErrorCode?: number;
  } = {},
) {
  const cases: CaseRow[] = [
    {
      id: OLD_CASE_ID,
      guildId: GUILD_ID,
      caseNumber: 7,
      type: 'BAN',
      targetId: TARGET_ID,
      moderatorId: 'mod-1',
      reason: null,
      expiresAt: new Date(Date.now() - 1000),
      expiredAt: null,
      deletedAt: null,
      durationMs: 60_000,
      metadata: null,
    },
  ];
  const banned = new Set<string>([TARGET_ID]);
  const removeCalls: string[] = [];
  const createCalls: string[] = [];
  const createOptions: Array<{ reason?: string; deleteMessageSeconds?: number }> = [];
  let nextId = 1;
  const fetchCalls: string[] = [];

  const matches = (row: CaseRow, where: any): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'OR') return (cond as any[]).some((c) => matches(row, c));
      const value = row[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        const c = cond as any;
        if ('not' in c && value === c.not) return false;
        if ('gt' in c) return value !== null && (value as any) > c.gt;
        return true;
      }
      return value === cond;
    });

  const moderationCase = {
    findUnique: async ({ where }: any) => cases.find((c) => c.id === where.id) ?? null,
    findFirst: async ({ where }: any) => {
      await hooks.onFindFirst?.();
      return cases.find((c) => matches(c, where)) ?? null;
    },
    findMany: async ({ where }: any) => cases.filter((c) => matches(c, where)),
    update: async ({ where, data }: any) => {
      const row = cases.find((c) => c.id === where.id);
      if (row) Object.assign(row, data);
      return row;
    },
    updateMany: async ({ where, data }: any) => {
      const rows = cases.filter((c) => matches(c, where));
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    },
    aggregate: async () => ({ _max: { caseNumber: Math.max(0, ...cases.map((c) => c.caseNumber)) } }),
    create: async ({ data }: any) => {
      const row: CaseRow = {
        dmSent: false,
        deletedAt: null,
        expiredAt: null,
        ...data,
        id: `case-new-${nextId++}`,
      };
      cases.push(row);
      return row;
    },
  };
  const prisma = {
    moderationCase,
    $transaction: async (cb: (tx: unknown) => unknown) =>
      cb({ moderationCase, auditLog: { create: async () => ({}) } }),
  };

  const guild = {
    id: GUILD_ID,
    name: 'Guild',
    bans: {
      create: async (id: string, options: { reason?: string; deleteMessageSeconds?: number } = {}) => {
        const callIndex = createCalls.length;
        createCalls.push(id);
        createOptions.push(options);
        banned.add(id);
        await hooks.onCreate?.(callIndex);
      },
      fetch: async (id: string) => {
        fetchCalls.push(id);
        if (hooks.fetchErrorCode !== undefined) {
          throw Object.assign(new Error('fetch failed'), { code: hooks.fetchErrorCode });
        }
        if (!banned.has(id)) throw Object.assign(new Error('Unknown Ban'), { code: 10026 });
        return { user: { id } };
      },
      remove: async (id: string) => {
        removeCalls.push(id);
        banned.delete(id);
        await hooks.onRemove?.();
      },
    },
  };
  const client = {
    user: { id: 'bot' },
    guilds: { fetch: async () => guild },
    users: { fetch: async () => Promise.reject(new Error('unknown user')) },
  };

  const { ctx } = createTestContext({ config: {}, overrides: { prisma, client } as any });
  const service = new ModerationServiceImpl(ctx);
  const permanentBan = () =>
    service.ban({
      guildId: GUILD_ID,
      targetId: TARGET_ID,
      moderatorId: 'mod-2',
      source: 'BOT',
      dmUser: false,
    });
  return { ctx, service, cases, banned, removeCalls, createCalls, createOptions, fetchCalls, permanentBan };
}

beforeEach(async () => {
  // ioredis-mock shares one in-memory server across instances in the process.
  await createTestContext().redis.flushall();
});

describe('ban lease — temp-ban expiry vs a moderator ban', () => {
  it('keeps a permanent ban applied between the expiry check and its unban()', async () => {
    // The real race: ban() has applied the Discord ban but not yet recorded its case when the expiry looks. The
    // gate holds ban() in exactly that gap; it opens once the expiry has called unban().
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    let banStarted!: () => void;
    const created = new Promise<void>((resolve) => (banStarted = resolve));
    let banPromise: Promise<unknown> | undefined;

    const world: ReturnType<typeof buildWorld> = buildWorld({
      onCreate: async () => {
        banStarted();
        await gate;
      },
      onRemove: () => openGate(),
      onFindFirst: async () => {
        if (banPromise) return;
        banPromise = world.permanentBan();
        banPromise.catch(() => undefined);
        // With the lease the ban cannot reach Discord until the expiry is done, so this simply times out.
        await Promise.race([created, sleep(50)]);
      },
    });

    await expireJob.processor(world.ctx, fakeJob(OLD_CASE_ID));
    await banPromise;

    expect(world.banned.has(TARGET_ID)).toBe(true);
    const active = world.cases.filter((c) => c.type === 'BAN' && !c.expiredAt);
    expect(active).toHaveLength(1);
    expect(active[0]?.expiresAt).toBeNull();
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('throws when a ban holds the lease, leaving the case open and the member banned', async () => {
    const world = buildWorld();
    await world.ctx.redis.set(LEASE_KEY, 'someone-else', 'PX', 15_000);

    await expect(
      liftTempBan(world.ctx, world.service, world.cases[0] as any, 'Temporary ban expired'),
    ).rejects.toThrow(/in progress/);

    expect(world.removeCalls).toEqual([]);
    expect(world.cases[0]?.expiredAt).toBeNull();
    // Not ours to delete.
    expect(await world.ctx.redis.get(LEASE_KEY)).toBe('someone-else');
  });

  it('retries cleanly: once the lease is free the same case is lifted', async () => {
    const world = buildWorld();
    await world.ctx.redis.set(LEASE_KEY, 'someone-else', 'PX', 15_000);
    await expect(expireJob.processor(world.ctx, fakeJob(OLD_CASE_ID))).rejects.toThrow();
    expect(world.cases[0]?.expiredAt).toBeNull();

    await world.ctx.redis.del(LEASE_KEY);
    await expireJob.processor(world.ctx, fakeJob(OLD_CASE_ID));
    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.cases[0]?.expiredAt).toBeInstanceOf(Date);
  });

  it('a moderator ban waits for an in-flight expiry lift instead of failing', async () => {
    const world = buildWorld();
    await world.ctx.redis.set(LEASE_KEY, 'expiry', 'PX', 15_000);
    setTimeout(() => void world.ctx.redis.del(LEASE_KEY), 250);

    const row = await world.permanentBan();

    expect(row.type).toBe('BAN');
    expect(world.createCalls).toEqual([TARGET_ID]);
  });

  it('holds the lease across the Discord ban and releases it afterwards, for ban() and the softban fallback', async () => {
    const seen: Array<string | null> = [];
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onCreate: async () => {
        seen.push(await world.ctx.redis.get(LEASE_KEY));
      },
    });

    await world.permanentBan();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();

    // Softban whose cleanup unban fails leaves a BAN case; it is written under the lease too.
    const guild = (world.ctx.client as any).guilds.fetch;
    const fetched = await guild();
    fetched.bans.remove = async () => {
      throw new Error('discord down');
    };
    await expect(
      world.service.softban({
        guildId: GUILD_ID,
        targetId: TARGET_ID,
        moderatorId: 'mod-2',
        source: 'BOT',
        dmUser: false,
      }),
    ).rejects.toThrow(/still banned/);
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBeNull();
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });
});

describe('ban lease — expiry re-checks the lease before it unbans', () => {
  it('does not unban when the lease expired during the check and a moderator ban now holds it', async () => {
    // The 30s TTL ran out mid-check (a stalled process, a slow DB) and a moderator's ban took the lease.
    const world = buildWorld({
      onFindFirst: async () => {
        await world.ctx.redis.del(LEASE_KEY);
        await world.ctx.redis.set(LEASE_KEY, 'moderator-ban', 'PX', 15_000);
      },
    });

    await expect(expireJob.processor(world.ctx, fakeJob(OLD_CASE_ID))).rejects.toMatchObject({
      code: 'ban_lease_lost',
    });

    expect(world.removeCalls).toEqual([]);
    expect(world.banned.has(TARGET_ID)).toBe(true);
    expect(world.cases[0]?.expiredAt).toBeNull();
    // The new holder's lease is neither extended by our renew nor deleted by our release.
    expect(await world.ctx.redis.get(LEASE_KEY)).toBe('moderator-ban');
    expect(await world.ctx.redis.pttl(LEASE_KEY)).toBeLessThanOrEqual(15_000);
  });

  it('does not unban when the lease simply expired, and the retry then lifts the case', async () => {
    let expireOnce = true;
    const world = buildWorld({
      onFindFirst: async () => {
        if (!expireOnce) return;
        expireOnce = false;
        await world.ctx.redis.del(LEASE_KEY);
      },
    });

    await expect(
      liftTempBan(world.ctx, world.service, world.cases[0] as any, 'Temporary ban expired'),
    ).rejects.toThrow(/lease was lost/);
    expect(world.removeCalls).toEqual([]);
    expect(world.cases[0]?.expiredAt).toBeNull();

    await expireJob.processor(world.ctx, fakeJob(OLD_CASE_ID));
    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.cases[0]?.expiredAt).toBeInstanceOf(Date);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('resets the lease TTL before the unban call', async () => {
    let ttlAtUnban = -1;
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onFindFirst: async () => {
        // Still ours, but nearly out of time.
        await world.ctx.redis.pexpire(LEASE_KEY, 200);
      },
      onRemove: async () => {
        ttlAtUnban = await world.ctx.redis.pttl(LEASE_KEY);
      },
    });

    await expireJob.processor(world.ctx, fakeJob(OLD_CASE_ID));

    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(ttlAtUnban).toBeGreaterThan(20_000);
  });
});

describe('expireJob — manual unban, re-ban, then the old expire job fires', () => {
  it('exits without unbanning the new ban', async () => {
    const world = buildWorld();

    // A moderator lifts the temp ban through the bot (closes every open BAN case, including the old one) ...
    await world.service.unban({
      guildId: GUILD_ID,
      targetId: TARGET_ID,
      moderatorId: 'mod-2',
      reason: 'appeal',
      source: 'BOT',
    });
    expect(world.cases.find((c) => c.id === OLD_CASE_ID)?.expiredAt).toBeInstanceOf(Date);
    expect(world.removeCalls).toHaveLength(1);

    // ... re-bans the member permanently ...
    await world.permanentBan();
    expect(world.banned.has(TARGET_ID)).toBe(true);

    // ... and the old job, scheduled for the first ban, finally fires.
    await expireJob.processor(world.ctx, fakeJob(OLD_CASE_ID));

    expect(world.removeCalls).toHaveLength(1);
    expect(world.banned.has(TARGET_ID)).toBe(true);
    expect(world.cases.filter((c) => c.type === 'BAN' && !c.expiredAt)).toHaveLength(1);
  });
});

describe('ban lease — ban() renews its lease before recording the case', () => {
  const activeNewBans = (world: ReturnType<typeof buildWorld>) =>
    world.cases.filter((c) => c.id !== OLD_CASE_ID && c.type === 'BAN' && !c.expiredAt);

  it('records a single ban when the lease is still held, and releases it', async () => {
    const world = buildWorld();
    const row = await world.permanentBan();

    expect(row.type).toBe('BAN');
    expect(world.createCalls).toEqual([TARGET_ID]);
    expect(activeNewBans(world)).toHaveLength(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('re-applies the ban when the lease lapsed and an expiry lifted it in the gap', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onCreate: async (callIndex) => {
        if (callIndex !== 0) return;
        // The lease TTL ran out during the ban call; the expiry takes it, sees no newer case, and unbans.
        await world.ctx.redis.del(LEASE_KEY);
        await expireJob.processor(world.ctx, fakeJob(OLD_CASE_ID));
      },
    });

    const row = await world.permanentBan();

    expect(row.type).toBe('BAN');
    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.createCalls).toEqual([TARGET_ID, TARGET_ID]);
    expect(world.createOptions[1]?.deleteMessageSeconds).toBe(0);
    expect(world.banned.has(TARGET_ID)).toBe(true);
    expect(activeNewBans(world)).toHaveLength(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('waits for an in-flight expiry that took the lapsed lease, then re-applies the ban it lifted', async () => {
    const order: string[] = [];
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onCreate: async (callIndex) => {
        order.push(`create-${callIndex}`);
        if (callIndex !== 0) return;
        // The expiry took the lapsed lease and is still mid-lift when ban() finishes its Discord call.
        await world.ctx.redis.del(LEASE_KEY);
        await world.ctx.redis.set(LEASE_KEY, 'expiry', 'PX', 15_000);
        setTimeout(() => {
          order.push('expiry-unban');
          world.banned.delete(TARGET_ID);
          // The real expiry records its unban as a SYSTEM UNBAN case.
          addCase(world, 'UNBAN', 'SYSTEM', 8);
          void world.ctx.redis.del(LEASE_KEY);
        }, 300);
      },
    });

    await world.permanentBan();

    expect(order).toEqual(['create-0', 'expiry-unban', 'create-1']);
    expect(world.banned.has(TARGET_ID)).toBe(true);
    expect(activeNewBans(world)).toHaveLength(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('keeps the temp-ban duration and schedules its expiry after a re-apply', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onCreate: async (callIndex) => {
        if (callIndex === 0) await world.ctx.redis.del(LEASE_KEY);
      },
    });
    const added: unknown[] = [];
    (world.ctx as any).queue = () => ({ add: async (...args: unknown[]) => void added.push(args) });

    const row = await world.service.ban({
      guildId: GUILD_ID,
      targetId: TARGET_ID,
      moderatorId: 'mod-2',
      source: 'BOT',
      dmUser: false,
      durationMs: 60_000,
      deleteMessageSeconds: 3600,
    });

    expect(world.createOptions.map((o) => o.deleteMessageSeconds)).toEqual([3600, 0]);
    expect(row.durationMs).toBe(60_000);
    expect(added).toHaveLength(1);
    expect(activeNewBans(world)).toHaveLength(1);
  });

  it('re-applies and records once when the lease lapsed but nobody else took it', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onCreate: async (callIndex) => {
        if (callIndex === 0) await world.ctx.redis.del(LEASE_KEY);
      },
    });

    await world.permanentBan();

    expect(world.createCalls).toHaveLength(2);
    expect(world.createOptions[1]?.deleteMessageSeconds).toBe(0);
    expect(world.banned.has(TARGET_ID)).toBe(true);
    expect(activeNewBans(world)).toHaveLength(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('records the case and logs an error when the lease stays busy, leaving the other holder alone', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onCreate: async (callIndex) => {
        if (callIndex !== 0) return;
        await world.ctx.redis.del(LEASE_KEY);
        await world.ctx.redis.set(LEASE_KEY, 'other-holder', 'PX', 60_000);
      },
    });
    const errorSpy = vi.spyOn(world.ctx.logger, 'error');

    const row = await world.permanentBan();

    expect(row.type).toBe('BAN');
    expect(world.createCalls).toHaveLength(1);
    expect(activeNewBans(world)).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBe('other-holder');
    expect(await world.ctx.redis.pttl(LEASE_KEY)).toBeGreaterThan(30_000);
  }, 15_000);

  it('still records the case and logs an error when the re-apply fails', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onCreate: async (callIndex) => {
        if (callIndex === 0) await world.ctx.redis.del(LEASE_KEY);
        else throw new Error('discord down');
      },
    });
    const errorSpy = vi.spyOn(world.ctx.logger, 'error');

    const row = await world.permanentBan();

    expect(row.type).toBe('BAN');
    expect(world.createCalls).toHaveLength(2);
    expect(activeNewBans(world)).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('records the case without re-applying when the renew call errors', async () => {
    const world = buildWorld();
    const realEval = world.ctx.redis.eval.bind(world.ctx.redis) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(world.ctx.redis, 'eval').mockImplementation(((...args: unknown[]) =>
      typeof args[0] === 'string' && args[0].includes('PEXPIRE')
        ? Promise.reject(new Error('redis down'))
        : realEval(...args)) as never);
    const warnSpy = vi.spyOn(world.ctx.logger, 'warn');

    const row = await world.permanentBan();

    expect(row.type).toBe('BAN');
    expect(world.createCalls).toHaveLength(1);
    expect(activeNewBans(world)).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalled();
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });
});

type World = ReturnType<typeof buildWorld>;

/** Adds a case row as if another actor had recorded it. */
function addCase(world: World, type: string, source: string, caseNumber: number) {
  world.cases.push({
    id: `case-other-${caseNumber}`,
    guildId: GUILD_ID,
    caseNumber,
    type,
    targetId: TARGET_ID,
    moderatorId: 'mod-9',
    reason: null,
    expiresAt: null,
    expiredAt: null,
    deletedAt: null,
    durationMs: null,
    metadata: null,
    source,
  });
}

const lapseOnFirstCreate = async (world: World, callIndex: number) => {
  if (callIndex === 0) await world.ctx.redis.del(LEASE_KEY);
};

const newCases = (world: World, type: string) =>
  world.cases.filter((c) => c.id.startsWith('case-new-') && c.type === type);

describe('ban lease — fail-open acquire and re-apply checks', () => {
  it('records the case and throws nothing when Redis fails while taking the lease (fail-open)', async () => {
    const world = buildWorld();
    vi.spyOn(world.ctx.redis, 'set').mockRejectedValue(new Error('redis down'));
    const warnSpy = vi.spyOn(world.ctx.logger, 'warn');

    const row = await world.permanentBan();

    expect(row.type).toBe('BAN');
    expect(world.createCalls).toEqual([TARGET_ID]);
    expect(newCases(world, 'BAN')).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('does not re-apply when a moderator unbanned the member during the lapse', async () => {
    const world: World = buildWorld({
      onCreate: async (callIndex) => {
        if (callIndex !== 0) return;
        await lapseOnFirstCreate(world, callIndex);
        // A moderator unbans by hand: Discord lifts the ban and an UNBAN case is recorded.
        world.banned.delete(TARGET_ID);
        addCase(world, 'UNBAN', 'BOT', 8);
      },
    });
    const warnSpy = vi.spyOn(world.ctx.logger, 'warn');

    const row = await world.permanentBan();

    expect(row.type).toBe('BAN');
    expect(world.createCalls).toHaveLength(1);
    expect(world.banned.has(TARGET_ID)).toBe(false);
    expect(newCases(world, 'BAN')).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalled();
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('does not re-apply when the member is no longer banned and no automatic expiry lifted it', async () => {
    const world: World = buildWorld({
      onCreate: async (callIndex) => {
        if (callIndex !== 0) return;
        await lapseOnFirstCreate(world, callIndex);
        // Unbanned outside the bot: no UNBAN case exists.
        world.banned.delete(TARGET_ID);
      },
    });

    await world.permanentBan();

    expect(world.createCalls).toHaveLength(1);
    expect(world.banned.has(TARGET_ID)).toBe(false);
    expect(world.fetchCalls).toEqual([TARGET_ID]);
    expect(newCases(world, 'BAN')).toHaveLength(1);
  });

  it('still re-applies when the automatic expiry lifted the ban (its unban is recorded as SYSTEM)', async () => {
    const world: World = buildWorld({
      onCreate: async (callIndex) => {
        if (callIndex !== 0) return;
        await lapseOnFirstCreate(world, callIndex);
        world.banned.delete(TARGET_ID);
        addCase(world, 'UNBAN', 'SYSTEM', 8);
      },
    });

    await world.permanentBan();

    expect(world.createCalls).toHaveLength(2);
    expect(world.banned.has(TARGET_ID)).toBe(true);
  });

  it('still re-applies when a moderator unban from before this ban is only recorded now', async () => {
    const world: World = buildWorld({
      onCreate: async (callIndex) => {
        if (callIndex !== 0) return;
        await lapseOnFirstCreate(world, callIndex);
        world.banned.delete(TARGET_ID);
        addCase(world, 'UNBAN', 'SYSTEM', 8);
        // The `record-unban` job writes an earlier unban's case during the lapse.
        addCase(world, 'UNBAN', 'BOT', 9);
        world.cases.at(-1)!.metadata = { recordedLate: true };
      },
    });

    await world.permanentBan();

    expect(world.createCalls).toHaveLength(2);
    expect(world.banned.has(TARGET_ID)).toBe(true);
  });

  it('re-applies and logs a warning when the ban lookup fails for a reason other than "not banned"', async () => {
    const world: World = buildWorld({
      fetchErrorCode: 50013,
      onCreate: async (callIndex) => {
        if (callIndex === 0) await world.ctx.redis.del(LEASE_KEY);
      },
    });
    const warnSpy = vi.spyOn(world.ctx.logger, 'warn');

    const row = await world.permanentBan();

    expect(row.type).toBe('BAN');
    expect(world.createCalls).toHaveLength(2);
    expect(warnSpy).toHaveBeenCalled();
    expect(newCases(world, 'BAN')).toHaveLength(1);
  });
});

describe('ban lease — softban renews its lease', () => {
  const softban = (world: World) =>
    world.service.softban({
      guildId: GUILD_ID,
      targetId: TARGET_ID,
      moderatorId: 'mod-2',
      source: 'BOT',
      dmUser: false,
    });

  it('runs the cleanup unban and records a SOFTBAN when the lease is still held', async () => {
    const world = buildWorld();
    const row = await softban(world);
    expect(row.type).toBe('SOFTBAN');
    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.banned.has(TARGET_ID)).toBe(false);
  });

  it('runs the cleanup unban when the lease lapsed and no newer ban was recorded', async () => {
    const world: World = buildWorld({ onCreate: async (i) => lapseOnFirstCreate(world, i) });
    const row = await softban(world);
    expect(row.type).toBe('SOFTBAN');
    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.banned.has(TARGET_ID)).toBe(false);
    expect(newCases(world, 'SOFTBAN')).toHaveLength(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('keeps a newer ban in place instead of lifting it with the cleanup unban when the lease lapsed', async () => {
    const world: World = buildWorld({
      onCreate: async (i) => {
        if (i !== 0) return;
        await lapseOnFirstCreate(world, i);
        // Another moderator's ban lands and is recorded while the lease is lapsed.
        addCase(world, 'BAN', 'BOT', 8);
      },
    });
    const warnSpy = vi.spyOn(world.ctx.logger, 'warn');

    const err = await softban(world).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(world.removeCalls).toEqual([]);
    expect(world.banned.has(TARGET_ID)).toBe(true);
    expect(newCases(world, 'SOFTBAN')).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalled();
    const message = (err as Error).message;
    expect(message).toMatch(/remain banned/);
    expect(message).not.toMatch(/lease|ban_lease_busy|ban_lease_lost/i);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('still runs the cleanup unban and records the SOFTBAN when the renew call errors', async () => {
    const world = buildWorld();
    const realEval = world.ctx.redis.eval.bind(world.ctx.redis) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(world.ctx.redis, 'eval').mockImplementation(((...args: unknown[]) =>
      typeof args[0] === 'string' && args[0].includes('PEXPIRE')
        ? Promise.reject(new Error('redis down'))
        : realEval(...args)) as never);

    const row = await softban(world);

    expect(row.type).toBe('SOFTBAN');
    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(newCases(world, 'SOFTBAN')).toHaveLength(1);
  });

  it('records the SOFTBAN when Redis fails while taking the lease (fail-open)', async () => {
    const world = buildWorld();
    vi.spyOn(world.ctx.redis, 'set').mockRejectedValue(new Error('redis down'));
    const row = await softban(world);
    expect(row.type).toBe('SOFTBAN');
    expect(world.removeCalls).toEqual([TARGET_ID]);
  });
});

describe('ban lease — a moderator unban takes the lease', () => {
  const unban = (world: World) =>
    world.service.unban({
      guildId: GUILD_ID,
      targetId: TARGET_ID,
      moderatorId: 'mod-2',
      reason: 'appeal',
      source: 'BOT',
    });

  it('runs only after an in-flight ban() has written its BAN case, so that case ends up closed', async () => {
    // ban() has applied the Discord ban but not yet recorded its case; the unban arrives in exactly that gap.
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    let banStarted!: () => void;
    const created = new Promise<void>((resolve) => (banStarted = resolve));
    const world: World = buildWorld({
      onCreate: async () => {
        banStarted();
        await gate;
      },
    });

    const banPromise = world.permanentBan();
    await created;
    const unbanPromise = unban(world);
    // The unban must be waiting on the lease, not touching Discord.
    await sleep(100);
    expect(world.removeCalls).toEqual([]);
    expect(newCases(world, 'UNBAN')).toHaveLength(0);

    openGate();
    await banPromise;
    await unbanPromise;

    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.banned.has(TARGET_ID)).toBe(false);
    const newBan = newCases(world, 'BAN');
    expect(newBan).toHaveLength(1);
    expect(newBan[0]?.expiredAt).toBeInstanceOf(Date);
    expect(world.cases.filter((c) => c.type === 'BAN' && !c.expiredAt)).toHaveLength(0);
    expect(newCases(world, 'UNBAN')).toHaveLength(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('waits for another holder to release the lease, then unbans and releases', async () => {
    const world = buildWorld();
    await world.ctx.redis.set(LEASE_KEY, 'expiry', 'PX', 15_000);
    setTimeout(() => void world.ctx.redis.del(LEASE_KEY), 250);

    const row = await unban(world);

    expect(row.type).toBe('UNBAN');
    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.cases.find((c) => c.id === OLD_CASE_ID)?.expiredAt).toBeInstanceOf(Date);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('throws ban_lease_busy when the lease stays busy, with no Discord unban and no UNBAN case', async () => {
    const world = buildWorld();
    await world.ctx.redis.set(LEASE_KEY, 'other-holder', 'PX', 60_000);

    await expect(unban(world)).rejects.toMatchObject({ code: 'ban_lease_busy' });

    expect(world.removeCalls).toEqual([]);
    expect(world.banned.has(TARGET_ID)).toBe(true);
    expect(newCases(world, 'UNBAN')).toHaveLength(0);
    expect(world.cases.find((c) => c.id === OLD_CASE_ID)?.expiredAt).toBeNull();
    expect(await world.ctx.redis.get(LEASE_KEY)).toBe('other-holder');
  }, 15_000);

  it('still unbans when Redis fails while taking the lease (fail-open)', async () => {
    const world = buildWorld();
    vi.spyOn(world.ctx.redis, 'set').mockRejectedValue(new Error('redis down'));

    const row = await unban(world);

    expect(row.type).toBe('UNBAN');
    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.cases.find((c) => c.id === OLD_CASE_ID)?.expiredAt).toBeInstanceOf(Date);
  });

  it('temp-ban expiry still lifts the ban under its own lease (no self-block) and releases it', async () => {
    const seen: Array<string | null> = [];
    const world: World = buildWorld({
      onRemove: async () => {
        seen.push(await world.ctx.redis.get(LEASE_KEY));
      },
    });

    await expireJob.processor(world.ctx, fakeJob(OLD_CASE_ID));

    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBeNull();
    expect(world.cases.find((c) => c.id === OLD_CASE_ID)?.expiredAt).toBeInstanceOf(Date);
    expect(newCases(world, 'UNBAN')).toHaveLength(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });
});

describe('ban lease — user-facing messages', () => {
  it('never mention leases or internal codes', async () => {
    const world: World = buildWorld({
      onCreate: async (i) => {
        if (i !== 0) return;
        await lapseOnFirstCreate(world, i);
        addCase(world, 'BAN', 'BOT', 8);
      },
    });
    const messages: string[] = [];
    await world.service
      .softban({ guildId: GUILD_ID, targetId: TARGET_ID, moderatorId: 'm', source: 'BOT', dmUser: false })
      .catch((e: Error) => messages.push(e.message));
    // A busy lease on a ban attempt.
    await world.ctx.redis.set(LEASE_KEY, 'other-holder', 'PX', 60_000);
    await world.permanentBan().catch((e: Error) => messages.push(e.message));
    expect(messages.length).toBeGreaterThan(0);
    for (const m of messages) expect(m).not.toMatch(/lease|ban_lease_busy|ban_lease_lost/i);
  }, 15_000);
});
