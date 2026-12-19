import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { redisKey } from '@pavisie/core';
import { createTestContext } from '../../../sdk/testing';
import { SWEEP_CURSOR_KEY, sweepJob } from '../sweep';

const GUILD_ID = '111111111111111111';
const ROLE_ID = '333333333333333333';

function muteCase(id: string, targetId: string) {
  return {
    id,
    guildId: GUILD_ID,
    targetId,
    caseNumber: 7,
    type: 'ROLE_ADD',
    metadata: { enforcerMute: true, roleId: ROLE_ID },
    expiredAt: null,
    deletedAt: null,
  };
}

/** Returns the case id when the write is the conditional `{ id, expiredAt: null }`, else a marker that fails the test's id check. */
function sameWhere(where: { id: string; expiredAt?: unknown }): string {
  return Object.keys(where).length === 2 && where.expiredAt === null ? where.id : `unconditional:${where.id}`;
}

const job = { data: {} } as unknown as Job<Record<string, never>>;

// ioredis-mock instances share data within the process, so a cursor stored by one test would leak into the next.
const cleaner = createTestContext().redis;
async function clearSweepCursor(): Promise<void> {
  await cleaner.del(SWEEP_CURSOR_KEY);
}
beforeEach(clearSweepCursor);
afterEach(clearSweepCursor);

/**
 * `members` maps a target id to what `guild.members.fetch` does for it: an Error is thrown, anything else
 * is the `roles.remove` mock of a member who currently has the mute role.
 */
function build(rows: unknown[], members: Record<string, Error | ReturnType<typeof vi.fn>>) {
  const expiredIds: string[] = [];
  const { ctx } = createTestContext({
    prismaOverrides: {
      moderationCase: {
        findMany: async () => rows,
        // The sweep re-reads each case under its expiry claim; every row it was handed is still open.
        findUnique: async ({ where }: any) => ({ id: where.id, expiredAt: null, deletedAt: null }),
        updateMany: async (args: any) => {
          // Recorded rather than asserted here: the sweep catches errors thrown inside this call.
          expiredIds.push(sameWhere(args.where));
          return { count: 1 };
        },
      },
    },
    overrides: {
      client: {
        user: { id: 'bot' },
        guilds: {
          fetch: async () => ({
            members: {
              fetch: async ({ user }: { user: string }) => {
                const entry = members[user];
                if (entry instanceof Error) throw entry;
                return { roles: { cache: new Map([[ROLE_ID, true]]), remove: entry } };
              },
            },
          }),
        },
      } as any,
    },
  });
  return { ctx, expiredIds };
}

describe('sweepJob — overdue enforcer timed MUTE (ROLE_ADD)', () => {
  it('removes the mute role and marks the case expired', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const { ctx, expiredIds } = build([muteCase('case-1', 'user-1')], { 'user-1': remove });

    await sweepJob.processor(ctx, job);

    expect(remove).toHaveBeenCalledWith(ROLE_ID, expect.stringContaining('caught by sweep'));
    expect(expiredIds).toEqual(['case-1']);
  });

  it('leaves the case active when the role removal fails, so the next sweep retries', async () => {
    const remove = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('Missing Permissions'), { code: 50013 }));
    const { ctx, expiredIds } = build([muteCase('case-1', 'user-1')], { 'user-1': remove });

    await expect(sweepJob.processor(ctx, job)).resolves.toBeUndefined();

    expect(remove).toHaveBeenCalledTimes(1);
    expect(expiredIds).toEqual([]);
  });

  it('leaves the case active when the member lookup fails during an outage', async () => {
    const { ctx, expiredIds } = build([muteCase('case-1', 'user-1')], {
      'user-1': Object.assign(new Error('Service Unavailable'), { status: 503 }),
    });

    await sweepJob.processor(ctx, job);

    expect(expiredIds).toEqual([]);
  });

  it('marks the case expired when the member left (10007) or the role was deleted (10011)', async () => {
    const remove = vi.fn().mockRejectedValue(Object.assign(new Error('Unknown Role'), { code: 10011 }));
    const { ctx, expiredIds } = build([muteCase('case-1', 'user-1'), muteCase('case-2', 'user-2')], {
      'user-1': Object.assign(new Error('Unknown Member'), { code: 10007 }),
      'user-2': remove,
    });

    await sweepJob.processor(ctx, job);

    expect(expiredIds).toEqual(['case-1', 'case-2']);
  });

  it('keeps processing later cases after one fails', async () => {
    const failing = vi.fn().mockRejectedValue(Object.assign(new Error('outage'), { status: 500 }));
    const working = vi.fn().mockResolvedValue(undefined);
    const { ctx, expiredIds } = build([muteCase('case-1', 'user-1'), muteCase('case-2', 'user-2')], {
      'user-1': failing,
      'user-2': working,
    });

    await sweepJob.processor(ctx, job);

    expect(working).toHaveBeenCalledTimes(1);
    expect(expiredIds).toEqual(['case-2']);
  });
});

function banCase(id: string, targetId: string, expiresAt = new Date(Date.now() - 1000)) {
  return { ...muteCase(id, targetId), type: 'BAN', metadata: null, expiresAt };
}

describe('sweepJob — overdue BAN', () => {
  function buildBans(
    rows: unknown[],
    opts: {
      removeBan?: () => Promise<unknown>;
      superseded?: boolean;
      findMany?: ReturnType<typeof vi.fn>;
    } = {},
  ) {
    const expiredIds: string[] = [];
    const removeBan = vi.fn(opts.removeBan ?? (async () => undefined));
    const findMany = opts.findMany ?? vi.fn(async () => rows);
    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findMany,
          findUnique: async ({ where }: any) => ({ id: where.id, expiredAt: null, deletedAt: null }),
          findFirst: async () => (opts.superseded ? { id: 'newer' } : null),
          // The job's per-case write has `id` in its where; unban()'s BAN write filters by guild/target/type.
          updateMany: async (args: any) => {
            if (args.where.id) expiredIds.push(sameWhere(args.where));
            return { count: 1 };
          },
          create: async () => ({ id: 'unban-1' }),
        },
      },
      overrides: {
        client: {
          user: { id: 'bot' },
          guilds: { fetch: async () => ({ id: GUILD_ID, bans: { remove: removeBan } }) },
        } as any,
      },
    });
    return { ctx, expiredIds, removeBan, findMany };
  }

  it('marks the case expired when the ban is already gone (Unknown Ban, 10026)', async () => {
    const { ctx, expiredIds } = buildBans([banCase('case-1', 'user-1')], {
      removeBan: () => Promise.reject(Object.assign(new Error('Unknown Ban'), { code: 10026 })),
    });
    await sweepJob.processor(ctx, job);
    expect(expiredIds).toEqual(['case-1']);
  });

  it('does not unban when a newer ban supersedes it, and marks only this case expired', async () => {
    const { ctx, expiredIds, removeBan } = buildBans([banCase('case-1', 'user-1')], { superseded: true });
    await sweepJob.processor(ctx, job);
    expect(removeBan).not.toHaveBeenCalled();
    expect(expiredIds).toEqual(['case-1']);
  });

  it('leaves the case active when Discord fails with a server error', async () => {
    const { ctx, expiredIds } = buildBans([banCase('case-1', 'user-1')], {
      removeBan: () => Promise.reject(Object.assign(new Error('503'), { status: 503 })),
    });
    await expect(sweepJob.processor(ctx, job)).resolves.toBeUndefined();
    expect(expiredIds).toEqual([]);
  });

  it('orders by expiresAt then id', async () => {
    const { ctx, findMany } = buildBans([]);
    await sweepJob.processor(ctx, job);
    expect(findMany.mock.calls[0]?.[0].orderBy).toEqual([{ expiresAt: 'asc' }, { id: 'asc' }]);
    expect(findMany.mock.calls[0]?.[0].where.OR).toBeUndefined();
  });

  it('pages past the last row seen: a full page then a short page are both processed', async () => {
    const full = Array.from({ length: 100 }, (_, i) => banCase(`a-${i}`, `u-${i}`));
    const short = [banCase('b-0', 'u-b')];
    const findMany = vi.fn().mockResolvedValueOnce(full).mockResolvedValueOnce(short);
    const { ctx, expiredIds, findMany: fm } = buildBans([], { superseded: true, findMany });
    await sweepJob.processor(ctx, job);
    expect(fm).toHaveBeenCalledTimes(2);
    const last = full[99]!;
    expect(fm.mock.calls[1]?.[0]).toMatchObject({
      take: 100,
      where: {
        OR: [{ expiresAt: { gt: last.expiresAt } }, { expiresAt: last.expiresAt, id: { gt: 'a-99' } }],
      },
    });
    expect(expiredIds).toHaveLength(101);
    expect(expiredIds).toContain('b-0');
  });

  it('stops after the page cap even when every page is full', async () => {
    const findMany = vi.fn(async () => Array.from({ length: 100 }, (_, i) => banCase(`a-${i}`, `u-${i}`)));
    const { ctx, findMany: fm } = buildBans([], { superseded: true, findMany });
    await sweepJob.processor(ctx, job);
    expect(fm).toHaveBeenCalledTimes(10);
  });

  describe('sweep cursor', () => {
    const fullPage = (prefix: string, expiresAt: Date) =>
      Array.from({ length: 100 }, (_, i) =>
        banCase(`${prefix}-${String(i).padStart(3, '0')}`, `u-${i}`, expiresAt),
      );
    const cappedFindMany = (lastExpiresAt: Date) => {
      let page = 0;
      return vi.fn(async () => {
        page += 1;
        return fullPage(`p${page}`, page === 10 ? lastExpiresAt : new Date(Date.now() - 10_000));
      });
    };
    const LAST_EXPIRES_AT = new Date(Date.now() - 5000);

    async function runCapped() {
      const { ctx } = buildBans([], { superseded: true, findMany: cappedFindMany(LAST_EXPIRES_AT) });
      await sweepJob.processor(ctx, job);
      return ctx;
    }

    it('stores the last row of the 10th page with a TTL when the page cap is hit', async () => {
      const ctx = await runCapped();
      const raw = await ctx.redis.get(SWEEP_CURSOR_KEY);
      expect(raw).not.toBeNull();
      expect(JSON.parse(raw!)).toEqual({ expiresAt: LAST_EXPIRES_AT.toISOString(), id: 'p10-099' });
      expect(await ctx.redis.ttl(SWEEP_CURSOR_KEY)).toBeGreaterThan(0);
    });

    it('resumes the next run after the stored cursor', async () => {
      await runCapped();
      const { ctx, findMany } = buildBans([]);
      await sweepJob.processor(ctx, job);
      expect(findMany.mock.calls[0]?.[0]).toMatchObject({
        where: {
          OR: [{ expiresAt: { gt: LAST_EXPIRES_AT } }, { expiresAt: LAST_EXPIRES_AT, id: { gt: 'p10-099' } }],
        },
      });
    });

    it('deletes the cursor when a run reaches a short page, so the next run starts from the oldest case', async () => {
      const capped = await runCapped();
      expect(await capped.redis.get(SWEEP_CURSOR_KEY)).not.toBeNull();
      const finishing = buildBans([], { findMany: vi.fn().mockResolvedValueOnce([banCase('z-0', 'u-z')]) });
      await sweepJob.processor(finishing.ctx, job);
      expect(await finishing.ctx.redis.get(SWEEP_CURSOR_KEY)).toBeNull();

      const { ctx, findMany } = buildBans([]);
      await sweepJob.processor(ctx, job);
      expect(findMany.mock.calls[0]?.[0].where.OR).toBeUndefined();
    });

    it.each([
      ['not JSON', 'not json{'],
      ['missing id', JSON.stringify({ expiresAt: new Date().toISOString() })],
      ['missing expiresAt', JSON.stringify({ id: 'x' })],
      ['non-string fields', JSON.stringify({ expiresAt: 123, id: 5 })],
      ['invalid date', JSON.stringify({ expiresAt: 'garbage', id: 'x' })],
    ])('starts from the oldest case when the stored cursor is malformed (%s)', async (_name, value) => {
      const { ctx, findMany } = buildBans([banCase('a-0', 'u-0')], { superseded: true });
      await ctx.redis.set(SWEEP_CURSOR_KEY, value);
      await expect(sweepJob.processor(ctx, job)).resolves.toBeUndefined();
      expect(findMany.mock.calls[0]?.[0].where.OR).toBeUndefined();
    });

    it('starts from the oldest case and still processes rows when reading the cursor fails', async () => {
      await runCapped();
      const { ctx, findMany, expiredIds } = buildBans([banCase('a-0', 'u-0')], { superseded: true });
      vi.spyOn(ctx.redis, 'get').mockRejectedValue(new Error('redis down'));
      await expect(sweepJob.processor(ctx, job)).resolves.toBeUndefined();
      expect(findMany.mock.calls[0]?.[0].where.OR).toBeUndefined();
      expect(expiredIds).toEqual(['a-0']);
    });

    it('does not throw when saving the cursor fails after a capped run', async () => {
      const { ctx, findMany } = buildBans([], {
        superseded: true,
        findMany: cappedFindMany(LAST_EXPIRES_AT),
      });
      vi.spyOn(ctx.redis, 'set').mockRejectedValue(new Error('redis down'));
      await expect(sweepJob.processor(ctx, job)).resolves.toBeUndefined();
      expect(findMany).toHaveBeenCalledTimes(10);
    });
  });
});

describe('sweepJob — overdue BAN and the ban lease', () => {
  const LEASE_KEY = redisKey('moderation', 'ban-lease', GUILD_ID, 'lease-user');

  function buildLogged(removeBan: () => Promise<unknown>) {
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findMany: async () => [banCase('case-1', 'lease-user')],
          findUnique: async ({ where }: any) => ({ id: where.id, expiredAt: null, deletedAt: null }),
          findFirst: async () => null,
          updateMany: async () => ({ count: 1 }),
          create: async () => ({ id: 'unban-1' }),
        },
      },
      overrides: {
        logger: logger as any,
        client: {
          user: { id: 'bot' },
          guilds: { fetch: async () => ({ id: GUILD_ID, bans: { remove: removeBan } }) },
        } as any,
      },
    });
    return { ctx, logger };
  }

  it('logs a warning, not an error, when a ban action holds the lease; the case stays open', async () => {
    const remove = vi.fn(async () => undefined);
    const { ctx, logger } = buildLogged(remove);
    await ctx.redis.set(LEASE_KEY, 'someone-else', 'PX', 15_000);
    try {
      await expect(sweepJob.processor(ctx, job)).resolves.toBeUndefined();
    } finally {
      await ctx.redis.del(LEASE_KEY);
    }

    expect(remove).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ caseId: 'case-1' }),
      expect.stringContaining('sweep skipped an overdue case'),
    );
  });

  it('still logs an error for any other failure', async () => {
    const { ctx, logger } = buildLogged(async () => {
      throw new Error('boom');
    });

    await expect(sweepJob.processor(ctx, job)).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('sweep skipped an overdue case'),
    );
  });
});

describe('sweepJob — case closed by someone else before the sweep writes', () => {
  const FIRST_EXPIRED_AT = new Date('2026-01-01T00:00:00.000Z');

  /** Stateful fake: the conditional write only matches rows whose `expiredAt` is still null. */
  function buildRacing(rows: Array<Record<string, any>>, onRemove: (row: Record<string, any>) => void) {
    const writes: Array<{ where: any; count: number }> = [];
    const error = vi.fn();
    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findMany: async () => rows.map((r) => ({ ...r })),
          findUnique: async ({ where }: any) => {
            const row = rows.find((r) => r.id === where.id);
            return row ? { ...row } : null;
          },
          updateMany: async (args: any) => {
            const { where, data } = args as { where: any; data: any };
            const row = rows.find((r) => r.id === where.id);
            const matches = !!row && (!('expiredAt' in where) || row.expiredAt === where.expiredAt);
            if (matches) Object.assign(row, data);
            writes.push({ where, count: matches ? 1 : 0 });
            return { count: matches ? 1 : 0 };
          },
        },
      },
      overrides: {
        logger: { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as any,
        client: {
          user: { id: 'bot' },
          guilds: {
            fetch: async () => ({
              members: {
                fetch: async ({ user }: { user: string }) => ({
                  roles: {
                    cache: new Map([[ROLE_ID, true]]),
                    remove: async () => onRemove(rows.find((r) => r.targetId === user)!),
                  },
                }),
              },
            }),
          },
        } as any,
      },
    });
    return { ctx, writes, error };
  }

  it('does not overwrite the original expiredAt and does not log an error', async () => {
    const rows = [muteCase('case-1', 'user-1')] as Array<Record<string, any>>;
    // The case is closed (e.g. by a moderator) after the sweep read it, while it is lifting the mute.
    const { ctx, writes, error } = buildRacing(rows, (row) => {
      row.expiredAt = FIRST_EXPIRED_AT;
    });

    await expect(sweepJob.processor(ctx, job)).resolves.toBeUndefined();

    expect(writes).toEqual([{ where: { id: 'case-1', expiredAt: null }, count: 0 }]);
    expect(rows[0]!.expiredAt).toBe(FIRST_EXPIRED_AT);
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps processing later rows when the conditional write matches nothing', async () => {
    const rows = [muteCase('case-1', 'user-1'), muteCase('case-2', 'user-2')] as Array<Record<string, any>>;
    const { ctx, writes, error } = buildRacing(rows, (row) => {
      if (row.id === 'case-1') row.expiredAt = FIRST_EXPIRED_AT;
    });

    await sweepJob.processor(ctx, job);

    expect(writes).toEqual([
      { where: { id: 'case-1', expiredAt: null }, count: 0 },
      { where: { id: 'case-2', expiredAt: null }, count: 1 },
    ]);
    expect(rows[0]!.expiredAt).toBe(FIRST_EXPIRED_AT);
    expect(rows[1]!.expiredAt).toBeInstanceOf(Date);
    expect(error).not.toHaveBeenCalled();
  });
});
