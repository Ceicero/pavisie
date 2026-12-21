import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { redisKey } from '@pavisie/core';
import type { PluginContext } from '../../sdk';
import { createTestContext } from '../../sdk/testing';
import { plugin } from '../index';
import { expireJob } from '../jobs/expire';
import { recordUnbanJob } from '../jobs/record-unban';
import { ModerationServiceImpl, UNBAN_RECORD_PENDING, type RecordUnbanJobData } from '../service';
import { BOT_ID, GUILD_ID } from './fakes';

// An unban that Discord applied but the database could not record must still end up with exactly one UNBAN case and
// one audit row. Running the unban again cannot do that: Discord answers Unknown Ban.

const TARGET_ID = '444444444444444444';
const MODERATOR_ID = '555555555555555555';
const LEASE_KEY = redisKey('moderation', 'ban-lease', GUILD_ID, TARGET_ID);

type Row = Record<string, unknown>;

interface Queued {
  queue: string;
  data: RecordUnbanJobData;
  opts: { jobId: string; attempts: number };
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, want]) => {
    const have = row[key];
    if (want instanceof Date || want === null || typeof want !== 'object') return have === want;
    const op = want as { lte?: Date; gt?: number; not?: unknown };
    if (op.lte !== undefined) return (have as Date).getTime() <= op.lte.getTime();
    if (op.gt !== undefined) return (have as number) > op.gt;
    if ('not' in op) return have !== op.not;
    throw new Error(`unsupported filter on ${key}`);
  });
}

function world() {
  const state = {
    dbDown: false,
    /** Commits the next case transaction, then reports a failure, like a connection lost before the reply. */
    loseNextReply: false,
    queueDown: false,
    banned: true,
    cases: [] as Row[],
    audits: [] as Row[],
    queued: [] as Queued[],
  };
  const guardDb = () => {
    if (state.dbDown) throw new Error('database unavailable');
  };
  const tables = (cases: Row[], audits: Row[]) => ({
    moderationCase: {
      aggregate: async () => {
        guardDb();
        return { _max: { caseNumber: Math.max(0, ...cases.map((c) => c.caseNumber as number)) } };
      },
      create: async ({ data }: { data: Row }) => {
        guardDb();
        const row = {
          id: `case-${data.caseNumber as number}`,
          expiredAt: null,
          deletedAt: null,
          dmSent: false,
          createdAt: new Date(),
          ...data,
        };
        cases.push(row);
        return row;
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        guardDb();
        return cases.find((c) => c.id === where.id) ?? null;
      },
      findFirst: async ({ where }: { where: Row }) => {
        guardDb();
        const { OR: _or, ...rest } = where;
        return cases.find((c) => matches(c, rest)) ?? null;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        guardDb();
        const rows = cases.filter((c) => matches(c, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
    },
    auditLog: {
      create: async ({ data }: { data: Row }) => {
        guardDb();
        audits.push(data);
        return data;
      },
    },
  });
  const prisma = {
    ...tables(state.cases, state.audits),
    $transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      const cases = [...state.cases];
      const audits = [...state.audits];
      const result = await cb(tables(cases, audits));
      const wrote = cases.length > state.cases.length;
      state.cases.splice(0, Infinity, ...cases);
      state.audits.splice(0, Infinity, ...audits);
      if (wrote && state.loseNextReply) {
        state.loseNextReply = false;
        throw new Error('connection closed');
      }
      return result;
    },
  } as unknown as PluginContext['prisma'];

  const remove = vi.fn(async () => {
    if (!state.banned) throw Object.assign(new Error('Unknown Ban'), { code: 10026 });
    state.banned = false;
  });
  const guild = { id: GUILD_ID, name: 'Test Guild', bans: { remove }, channels: { fetch: async () => null } };
  const client = {
    user: { id: BOT_ID },
    guilds: { fetch: async () => guild, cache: new Map([[GUILD_ID, guild]]) },
  } as unknown as PluginContext['client'];
  const { ctx } = createTestContext({
    config: {},
    overrides: {
      prisma,
      client,
      queue: (queue: string) => ({
        add: async (_name: string, data: RecordUnbanJobData, opts: Queued['opts']) => {
          if (state.queueDown) throw new Error('redis unavailable');
          // Through JSON, as BullMQ stores it.
          state.queued.push({ queue, data: JSON.parse(JSON.stringify(data)) as RecordUnbanJobData, opts });
        },
      }),
    } as never,
  });

  const seedBan = (overrides: Row = {}): Row => {
    const row = {
      id: `ban-${state.cases.length + 1}`,
      guildId: GUILD_ID,
      caseNumber: state.cases.length + 1,
      type: 'BAN',
      targetId: TARGET_ID,
      moderatorId: MODERATOR_ID,
      reason: null,
      expiresAt: null,
      expiredAt: null,
      deletedAt: null,
      createdAt: new Date(Date.now() - 60_000),
      ...overrides,
    };
    state.cases.push(row);
    return row;
  };
  const unban = () =>
    new ModerationServiceImpl(ctx).unban({
      guildId: GUILD_ID,
      targetId: TARGET_ID,
      moderatorId: MODERATOR_ID,
      reason: 'served their time',
      source: 'BOT',
    });
  const runQueued = async () => {
    const [job] = state.queued;
    if (!job) throw new Error('nothing queued');
    await recordUnbanJob.processor(ctx, { data: job.data } as Job<RecordUnbanJobData>);
  };
  const unbans = () => state.cases.filter((c) => c.type === 'UNBAN');
  return { ctx, state, remove, seedBan, unban, runQueued, unbans };
}

beforeEach(async () => {
  // ioredis-mock shares one in-memory server across instances in the process.
  await createTestContext().redis.flushall();
});

describe('an unban Discord applied but the database could not record', () => {
  it('is registered as a plugin job, so something consumes the queue', () => {
    expect(plugin.jobs?.map((j) => j.name)).toContain('record-unban');
  });

  it('tells the moderator it worked, then records it once the database is back', async () => {
    const w = world();
    const ban = w.seedBan();
    w.state.dbDown = true;

    await expect(w.unban()).rejects.toMatchObject({ code: UNBAN_RECORD_PENDING, expose: true });
    expect(w.state.banned).toBe(false);
    expect(w.state.queued).toHaveLength(1);
    expect(w.state.queued[0]).toMatchObject({ queue: 'record-unban' });
    // BullMQ rejects a custom job id containing ":".
    expect(w.state.queued[0]?.opts.jobId).not.toContain(':');
    expect(w.state.queued[0]?.opts.attempts).toBeGreaterThan(1);

    // Still down: the job fails, so BullMQ retries it.
    await expect(w.runQueued()).rejects.toThrow('database unavailable');

    w.state.dbDown = false;
    await w.runQueued();
    const { caseId, liftedAt } = w.state.queued[0]!.data;
    expect(w.unbans()).toHaveLength(1);
    expect(w.unbans()[0]).toMatchObject({
      id: caseId,
      moderatorId: MODERATOR_ID,
      reason: 'served their time',
      source: 'BOT',
      createdAt: new Date(liftedAt),
      metadata: { recordedLate: true },
    });
    expect(w.state.audits).toHaveLength(1);
    expect(w.state.audits[0]).toMatchObject({ targetId: caseId, actorId: MODERATOR_ID });
    expect(ban.expiredAt).toEqual(new Date(liftedAt));
    // The job only writes the record; it never unbans again.
    expect(w.remove).toHaveBeenCalledTimes(1);
  });

  it('is not recorded twice when the first write committed but its reply was lost, or the job runs again', async () => {
    const w = world();
    w.state.loseNextReply = true;

    await expect(w.unban()).rejects.toMatchObject({ code: UNBAN_RECORD_PENDING });
    expect(w.unbans()).toHaveLength(1);

    await w.runQueued();
    await w.runQueued();
    expect(w.unbans()).toHaveLength(1);
    expect(w.state.audits).toHaveLength(1);
  });

  it('leaves the case of a ban placed after the unban open', async () => {
    const w = world();
    const old = w.seedBan();
    w.state.dbDown = true;
    await expect(w.unban()).rejects.toMatchObject({ code: UNBAN_RECORD_PENDING });
    w.state.dbDown = false;
    const newer = w.seedBan({ createdAt: new Date(Date.now() + 60_000) });

    await w.runQueued();

    expect(old.expiredAt).not.toBeNull();
    expect(newer.expiredAt).toBeNull();
  });

  it('waits its turn while another ban action holds the member lease', async () => {
    const w = world();
    w.state.dbDown = true;
    await expect(w.unban()).rejects.toMatchObject({ code: UNBAN_RECORD_PENDING });
    w.state.dbDown = false;
    await w.ctx.redis.set(LEASE_KEY, 'someone-else', 'PX', 15_000);

    await expect(w.runQueued()).rejects.toMatchObject({ code: 'ban_lease_busy' });
    expect(w.unbans()).toHaveLength(0);

    await w.ctx.redis.del(LEASE_KEY);
    await w.runQueued();
    expect(w.unbans()).toHaveLength(1);
  }, 10_000);

  it('surfaces the original error when the record cannot be queued either', async () => {
    const w = world();
    w.state.dbDown = true;
    w.state.queueDown = true;

    await expect(w.unban()).rejects.toThrow('database unavailable');
  });

  it('a temp ban expiry closes its case and leaves one UNBAN record, without retrying the lift', async () => {
    const w = world();
    const ban = w.seedBan({ durationMs: 1_000, expiresAt: new Date(Date.now() - 1_000) });
    // Only the case write fails, as when the database drops part-way through the lift.
    const originalTx = w.ctx.prisma.$transaction.bind(w.ctx.prisma);
    const tx = vi
      .spyOn(w.ctx.prisma as unknown as { $transaction: () => Promise<unknown> }, '$transaction')
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockImplementation(originalTx as never);

    await expireJob.processor(w.ctx, { data: { caseId: ban.id } } as Job<{ caseId: string }>);

    expect(tx).toHaveBeenCalled();
    expect(ban.expiredAt).not.toBeNull();
    expect(w.unbans()).toHaveLength(0);

    await w.runQueued();
    expect(w.unbans()).toHaveLength(1);
    expect(w.unbans()[0]).toMatchObject({ source: 'SYSTEM', moderatorId: BOT_ID });
    expect(w.state.audits).toHaveLength(1);
    expect(w.remove).toHaveBeenCalledTimes(1);
  });
});
