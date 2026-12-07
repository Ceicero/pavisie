import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { createTestContext } from '../../../sdk/testing';
import { expireJob } from '../expire';
import { expiryClaimKey, withExpiryClaim } from '../expiry-claim';
import { sweepJob } from '../sweep';

const GUILD_ID = '111111111111111111';
const TARGET_ID = '222222222222222222';
const CASE_ID = 'case-temp-ban';

interface CaseRow {
  id: string;
  guildId: string;
  caseNumber: number;
  type: string;
  targetId: string;
  expiresAt: Date | null;
  expiredAt: Date | null;
  deletedAt: Date | null;
  metadata: unknown;
  [key: string]: unknown;
}

const expireJobFor = (caseId: string) => ({ data: { caseId } }) as unknown as Job<{ caseId: string }>;
const sweepRun = { data: {} } as unknown as Job<Record<string, never>>;

/**
 * One overdue temp ban, Discord's ban list and the case table, with the subset of Prisma the expire job, the sweep
 * and `unban()` touch. `beforeRemove` lets a test hold the Discord unban open while a second runner arrives.
 */
function buildWorld(hooks: { beforeRemove?: () => Promise<void>; removeFails?: () => boolean } = {}) {
  const cases: CaseRow[] = [
    {
      id: CASE_ID,
      guildId: GUILD_ID,
      caseNumber: 7,
      type: 'BAN',
      targetId: TARGET_ID,
      moderatorId: 'mod-1',
      reason: null,
      durationMs: 60_000,
      expiresAt: new Date(Date.now() - 60_000),
      expiredAt: null,
      deletedAt: null,
      metadata: null,
    },
  ];
  const banned = new Set<string>([TARGET_ID]);
  const removeCalls: string[] = [];
  const auditRows: unknown[] = [];
  const expiredWrites: Array<{ id: string; at: Date }> = [];
  let nextId = 1;

  const matches = (row: CaseRow, where: any): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'OR') return (cond as any[]).some((c) => matches(row, c));
      const value = row[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        const c = cond as any;
        if ('in' in c) return (c.in as unknown[]).includes(value);
        if ('not' in c && value === c.not) return false;
        if ('gt' in c) return value !== null && (value as any) > c.gt;
        if ('lte' in c) return value !== null && (value as any) <= c.lte;
        return true;
      }
      return value === cond;
    });

  const moderationCase = {
    findUnique: async ({ where }: any) => {
      const row = cases.find((c) => c.id === where.id);
      return row ? { ...row } : null;
    },
    findFirst: async ({ where }: any) => cases.find((c) => matches(c, where)) ?? null,
    findMany: async ({ where }: any) => cases.filter((c) => matches(c, where)).map((c) => ({ ...c })),
    updateMany: async ({ where, data }: any) => {
      const rows = cases.filter((c) => matches(c, where));
      for (const row of rows) {
        if (data.expiredAt) expiredWrites.push({ id: row.id, at: data.expiredAt });
        Object.assign(row, data);
      }
      return { count: rows.length };
    },
    update: async ({ where, data }: any) => {
      const row = cases.find((c) => c.id === where.id);
      if (row) Object.assign(row, data);
      return row;
    },
    aggregate: async () => ({ _max: { caseNumber: Math.max(0, ...cases.map((c) => c.caseNumber)) } }),
    create: async ({ data }: any) => {
      const row: CaseRow = {
        expiredAt: null,
        deletedAt: null,
        metadata: null,
        ...data,
        id: `case-new-${nextId++}`,
      };
      cases.push(row);
      return row;
    },
  };
  const auditLog = {
    create: async (args: unknown) => {
      auditRows.push(args);
      return {};
    },
  };
  const prisma = {
    moderationCase,
    auditLog,
    $transaction: async (cb: (tx: unknown) => unknown) => cb({ moderationCase, auditLog }),
  };

  const guild = {
    id: GUILD_ID,
    name: 'Guild',
    bans: {
      remove: async (id: string) => {
        await hooks.beforeRemove?.();
        if (hooks.removeFails?.()) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
        removeCalls.push(id);
        if (!banned.delete(id)) throw Object.assign(new Error('Unknown Ban'), { code: 10026 });
      },
      create: async (id: string) => {
        banned.add(id);
      },
    },
  };
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const { ctx } = createTestContext({
    config: {},
    overrides: {
      prisma,
      logger,
      client: {
        user: { id: 'bot' },
        guilds: { fetch: async () => guild },
        users: { fetch: async () => Promise.reject(new Error('unknown user')) },
      },
    } as any,
  });
  const unbanCases = () => cases.filter((c) => c.type === 'UNBAN');
  return { ctx, cases, banned, removeCalls, auditRows, expiredWrites, unbanCases, logger };
}

beforeEach(async () => {
  // ioredis-mock shares one in-memory server across instances in the process.
  await createTestContext().redis.flushall();
});

describe('expiry claim: the expire job and the sweep overlapping on one temp ban', () => {
  it('lifts it once when both run at the same time: one unban, one UNBAN case, the case closed once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inDiscord = new Promise<void>((resolve) => (entered = resolve));
    const world = buildWorld({
      beforeRemove: async () => {
        entered();
        await gate;
      },
    });

    // The expire job reaches Discord and is held there; the sweep runs in full meanwhile.
    const expiring = expireJob.processor(world.ctx, expireJobFor(CASE_ID));
    await inDiscord;
    await sweepJob.processor(world.ctx, sweepRun);
    release();
    await expiring;

    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.unbanCases()).toHaveLength(1);
    expect(world.expiredWrites.filter((w) => w.id === CASE_ID)).toHaveLength(1);
    expect(world.cases.find((c) => c.id === CASE_ID)?.expiredAt).toBeInstanceOf(Date);
    expect(world.banned.has(TARGET_ID)).toBe(false);
    // Losing the claim is not a failure.
    expect(world.logger.error).not.toHaveBeenCalled();
    expect(await world.ctx.redis.get(expiryClaimKey(CASE_ID))).toBeNull();
  });

  it('the other way round: the sweep holds the claim and the expire job skips without retrying', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inDiscord = new Promise<void>((resolve) => (entered = resolve));
    const world = buildWorld({
      beforeRemove: async () => {
        entered();
        await gate;
      },
    });

    const sweeping = sweepJob.processor(world.ctx, sweepRun);
    await inDiscord;
    // Resolves (no throw), so BullMQ does not schedule a retry for a case the sweep is handling.
    await expect(expireJob.processor(world.ctx, expireJobFor(CASE_ID))).resolves.toBeUndefined();
    release();
    await sweeping;

    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.unbanCases()).toHaveLength(1);
    expect(world.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ caseId: CASE_ID, reason: 'claimed' }),
      expect.any(String),
    );
  });

  it('a sweep holding a stale row skips a case the expire job already closed', async () => {
    const world = buildWorld();
    // The sweep's page is read before the expire job finishes, then processed after it.
    const realFindMany = (world.ctx.prisma.moderationCase as any).findMany;
    let page: unknown[] = [];
    (world.ctx.prisma.moderationCase as any).findMany = async (args: unknown) => {
      if (page.length === 0) page = await realFindMany(args);
      await expireJob.processor(world.ctx, expireJobFor(CASE_ID));
      return page;
    };

    await sweepJob.processor(world.ctx, sweepRun);

    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.unbanCases()).toHaveLength(1);
    expect(world.logger.error).not.toHaveBeenCalled();
  });

  it('a failed lift leaves the case open and the claim free, so the retry lifts it', async () => {
    let failing = true;
    const world = buildWorld({ removeFails: () => failing });

    await expect(expireJob.processor(world.ctx, expireJobFor(CASE_ID))).rejects.toThrow();
    expect(world.cases.find((c) => c.id === CASE_ID)?.expiredAt).toBeNull();
    expect(world.banned.has(TARGET_ID)).toBe(true);
    expect(await world.ctx.redis.get(expiryClaimKey(CASE_ID))).toBeNull();

    failing = false;
    await expireJob.processor(world.ctx, expireJobFor(CASE_ID));
    expect(world.banned.has(TARGET_ID)).toBe(false);
    expect(world.cases.find((c) => c.id === CASE_ID)?.expiredAt).toBeInstanceOf(Date);
    expect(world.unbanCases()).toHaveLength(1);
  });

  it('a claim left by a runner that died mid-lift only delays the case: it stays open, then is lifted', async () => {
    const world = buildWorld();
    await world.ctx.redis.set(expiryClaimKey(CASE_ID), 'dead-runner', 'PX', 50);

    await sweepJob.processor(world.ctx, sweepRun);
    expect(world.removeCalls).toEqual([]);
    expect(world.cases.find((c) => c.id === CASE_ID)?.expiredAt).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 80));
    await sweepJob.processor(world.ctx, sweepRun);
    expect(world.removeCalls).toEqual([TARGET_ID]);
    expect(world.cases.find((c) => c.id === CASE_ID)?.expiredAt).toBeInstanceOf(Date);
  });

  it('never releases a claim it does not own', async () => {
    const world = buildWorld();
    await world.ctx.redis.set(expiryClaimKey(CASE_ID), 'someone-else', 'PX', 10_000);

    await expireJob.processor(world.ctx, expireJobFor(CASE_ID));

    expect(world.removeCalls).toEqual([]);
    expect(await world.ctx.redis.get(expiryClaimKey(CASE_ID))).toBe('someone-else');
  });

  it('renews the claim while a slow lift runs, so a second runner cannot join it', async () => {
    const world = buildWorld();
    let secondRunner: Awaited<ReturnType<typeof withExpiryClaim>> | undefined;
    const lifts: string[] = [];

    await withExpiryClaim(
      world.ctx,
      CASE_ID,
      async () => {
        lifts.push('first');
        // The lift outlives the claim's 60ms lifetime; the second runner arrives after that.
        await new Promise((resolve) => setTimeout(resolve, 150));
        secondRunner = await withExpiryClaim(world.ctx, CASE_ID, async () => lifts.push('second'), {
          ttlMs: 60,
        });
      },
      { ttlMs: 60 },
    );

    expect(lifts).toEqual(['first']);
    expect(secondRunner).toEqual({ ran: false, reason: 'claimed' });
    expect(await world.ctx.redis.get(expiryClaimKey(CASE_ID))).toBeNull();
  });

  it('stops renewing a lift that outlives the hold cap, so a hung lift does not block the case forever', async () => {
    const world = buildWorld();
    let release: () => void = () => undefined;
    const hung = withExpiryClaim(
      world.ctx,
      CASE_ID,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      { ttlMs: 40, maxHoldMs: 60 },
    );

    // Past the hold cap plus one lifetime, the claim has run out although the first lift never settled.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const lifts: string[] = [];
    const second = await withExpiryClaim(world.ctx, CASE_ID, async () => lifts.push('second'), { ttlMs: 40 });

    expect(second).toEqual({ ran: true, value: 1 });
    expect(lifts).toEqual(['second']);
    release();
    await hung;
  });
});
