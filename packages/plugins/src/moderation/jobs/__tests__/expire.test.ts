import { describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { createTestContext } from '../../../sdk/testing';
import { expireJob } from '../expire';

const GUILD_ID = '111111111111111111';
const TARGET_ID = '222222222222222222';
const ROLE_ID = '333333333333333333';
const CASE_ID = 'case-1';

/** Enforcer's timed MUTE creates a `ROLE_ADD` moderation case with `metadata: { enforcerMute: true, roleId }`. */
function enforcerMuteCase(overrides: Record<string, unknown> = {}) {
  return {
    id: CASE_ID,
    guildId: GUILD_ID,
    targetId: TARGET_ID,
    caseNumber: 7,
    type: 'ROLE_ADD',
    metadata: { enforcerMute: true, roleId: ROLE_ID },
    expiredAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function fakeJob(caseId: string): Job<{ caseId: string }> {
  return { data: { caseId } } as unknown as Job<{ caseId: string }>;
}

describe('expireJob — enforcer timed MUTE (ROLE_ADD) expiry', () => {
  it('removes the mute role from the member and marks the case expired', async () => {
    const updateCalls: unknown[] = [];
    const removeRole = vi.fn().mockResolvedValue(undefined);

    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findUnique: async () => enforcerMuteCase(),
          updateMany: async (args: any) => {
            updateCalls.push(args);
            return { count: 1 };
          },
        },
      },
      overrides: {
        client: {
          guilds: {
            fetch: async () => ({
              members: {
                fetch: async () => ({
                  roles: { cache: new Map([[ROLE_ID, true]]), remove: removeRole },
                }),
              },
            }),
          },
        } as any,
      },
    });

    await expireJob.processor(ctx, fakeJob(CASE_ID));

    expect(removeRole).toHaveBeenCalledWith(ROLE_ID, expect.stringContaining('Mute expired'));
    expect(updateCalls).toHaveLength(1);
    expect((updateCalls[0] as any).where).toEqual({ id: CASE_ID, expiredAt: null });
    expect((updateCalls[0] as any).data.expiredAt).toBeInstanceOf(Date);
  });

  it('fetches the member fresh instead of trusting the member cache, and expires the case when the role is already gone', async () => {
    const updateCalls: unknown[] = [];
    const removeRole = vi.fn();
    const fetchMember = vi.fn().mockResolvedValue({ roles: { cache: new Map(), remove: removeRole } });

    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findUnique: async () => enforcerMuteCase(),
          updateMany: async (args: any) => {
            updateCalls.push(args);
            return { count: 1 };
          },
        },
      },
      overrides: {
        client: { guilds: { fetch: async () => ({ members: { fetch: fetchMember } }) } } as any,
      },
    });

    await expireJob.processor(ctx, fakeJob(CASE_ID));

    expect(fetchMember).toHaveBeenCalledWith({ user: TARGET_ID, force: true });
    expect(removeRole).not.toHaveBeenCalled();
    expect(updateCalls).toHaveLength(1);
    expect((updateCalls[0] as any).where).toEqual({ id: CASE_ID, expiredAt: null });
  });

  it('does not touch roles for a ROLE_ADD case that is not an enforcer mute, but still marks it expired', async () => {
    const updateCalls: unknown[] = [];
    const removeRole = vi.fn();

    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findUnique: async () => enforcerMuteCase({ metadata: { someOtherThing: true } }),
          updateMany: async (args: any) => {
            updateCalls.push(args);
            return { count: 1 };
          },
        },
      },
      overrides: {
        client: {
          guilds: {
            fetch: async () => ({
              members: { fetch: async () => ({ roles: { cache: new Map(), remove: removeRole } }) as any },
            }),
          },
        } as any,
      },
    });

    await expireJob.processor(ctx, fakeJob(CASE_ID));

    expect(removeRole).not.toHaveBeenCalled();
    expect(updateCalls).toHaveLength(1);
    expect((updateCalls[0] as any).where).toEqual({ id: CASE_ID, expiredAt: null });
  });

  it('is a no-op when the case is already expired', async () => {
    const update = vi.fn();
    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findUnique: async () => enforcerMuteCase({ expiredAt: new Date() }),
          updateMany: update,
        },
      },
    });

    await expireJob.processor(ctx, fakeJob(CASE_ID));

    expect(update).not.toHaveBeenCalled();
  });
});

describe('expireJob — overlapping enforcer mutes on one member', () => {
  const LATER = new Date(Date.now() + 60 * 60 * 1000);
  const EARLIER = new Date(Date.now() - 60 * 1000);

  function build(others: Record<string, unknown>[]) {
    const updateCalls: unknown[] = [];
    const removeRole = vi.fn().mockResolvedValue(undefined);
    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findUnique: async () => enforcerMuteCase({ expiresAt: EARLIER }),
          findMany: async () => others,
          updateMany: async (args: any) => {
            updateCalls.push(args);
            return { count: 1 };
          },
        },
      },
      overrides: {
        client: {
          guilds: {
            fetch: async () => ({
              members: {
                fetch: async () => ({ roles: { cache: new Map([[ROLE_ID, true]]), remove: removeRole } }),
              },
            }),
          },
        } as any,
      },
    });
    return { ctx, updateCalls, removeRole };
  }

  it('keeps the role on when a later mute on the same member is still running, and still closes this case', async () => {
    const { ctx, updateCalls, removeRole } = build([enforcerMuteCase({ id: 'case-2', expiresAt: LATER })]);
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(removeRole).not.toHaveBeenCalled();
    expect(updateCalls).toHaveLength(1);
    expect((updateCalls[0] as any).where.id).toBe(CASE_ID);
  });

  it('keeps the role on when the other mute has no end date', async () => {
    const { ctx, removeRole } = build([enforcerMuteCase({ id: 'case-2', expiresAt: null })]);
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(removeRole).not.toHaveBeenCalled();
  });

  it('removes the role when the only other mute is itself overdue, already closed, or for another role or member', async () => {
    for (const other of [
      enforcerMuteCase({ id: 'case-2', expiresAt: EARLIER }),
      enforcerMuteCase({ id: 'case-2', expiresAt: LATER, expiredAt: new Date() }),
      enforcerMuteCase({ id: 'case-2', expiresAt: LATER, deletedAt: new Date() }),
      enforcerMuteCase({
        id: 'case-2',
        expiresAt: LATER,
        metadata: { enforcerMute: true, roleId: 'another-role' },
      }),
      enforcerMuteCase({ id: 'case-2', expiresAt: LATER, targetId: 'someone-else' }),
      enforcerMuteCase({ id: 'case-2', expiresAt: LATER, metadata: { roleId: ROLE_ID } }),
    ]) {
      const { ctx, removeRole } = build([other]);
      await expireJob.processor(ctx, fakeJob(CASE_ID));
      expect(removeRole, JSON.stringify(other)).toHaveBeenCalledTimes(1);
    }
  });

  it('does not count the expiring case as its own overlap', async () => {
    const { ctx, removeRole } = build([enforcerMuteCase({ expiresAt: LATER })]);
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(removeRole).toHaveBeenCalledTimes(1);
  });
});

describe('expireJob — temporary BAN expiry', () => {
  function banCase() {
    return enforcerMuteCase({ type: 'BAN', metadata: null });
  }
  function build(removeBan: () => Promise<unknown>) {
    // Only the job's per-case write (where has `id`) is recorded; unban()'s BAN write filters by guild/target/type.
    const update = vi.fn().mockResolvedValue({ count: 1 });
    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findUnique: async () => banCase(),
          updateMany: async (args: any) => (args.where.id ? update(args) : { count: 1 }),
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
    return { ctx, update };
  }

  it('leaves the case active and rethrows when Discord fails to lift the ban', async () => {
    const { ctx, update } = build(() => Promise.reject(Object.assign(new Error('503'), { status: 503 })));
    await expect(expireJob.processor(ctx, fakeJob(CASE_ID))).rejects.toThrow('503');
    expect(update).not.toHaveBeenCalled();
  });

  it('marks the case expired when the ban was already lifted by hand (Unknown Ban)', async () => {
    const { ctx, update } = build(() =>
      Promise.reject(Object.assign(new Error('Unknown Ban'), { code: 10026 })),
    );
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0].where).toEqual({ id: CASE_ID, expiredAt: null });
  });
});

describe('expireJob — temp BAN superseded by a newer ban', () => {
  const EARLIER = new Date(Date.now() - 60 * 1000);
  const LATER = new Date(Date.now() + 60 * 60 * 1000);
  const CASE_NUMBER = 7;

  /**
   * `others` are the other active BAN cases for the member; the fake findFirst applies the helper's
   * `caseNumber` and `OR` filters.
   */
  function build(others: Array<{ id: string; expiresAt: Date | null; caseNumber?: number }>) {
    const update = vi.fn().mockResolvedValue({ count: 1 });
    const create = vi.fn().mockResolvedValue({ id: 'unban-1' });
    const removeBan = vi.fn().mockResolvedValue(undefined);
    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findUnique: async () =>
            enforcerMuteCase({ type: 'BAN', metadata: null, expiresAt: EARLIER, caseNumber: CASE_NUMBER }),
          findFirst: async (args: any) =>
            others.find(
              (o) =>
                (o.caseNumber ?? CASE_NUMBER + 1) > args.where.caseNumber.gt &&
                args.where.OR.some((c: any) =>
                  c.expiresAt === null
                    ? o.expiresAt === null
                    : o.expiresAt !== null && o.expiresAt > c.expiresAt.gt,
                ),
            ) ?? null,
          updateMany: async (args: any) => (args.where.id ? update(args) : { count: 1 }),
          create,
        },
      },
      overrides: {
        client: {
          user: { id: 'bot' },
          guilds: { fetch: async () => ({ id: GUILD_ID, bans: { remove: removeBan } }) },
        } as any,
      },
    });
    return { ctx, update, create, removeBan };
  }

  it('does not unban when a newer permanent ban is active; only this case is marked expired', async () => {
    const { ctx, update, create, removeBan } = build([{ id: 'case-2', expiresAt: null }]);
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(removeBan).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0].where).toEqual({ id: CASE_ID, expiredAt: null });
  });

  it('does not unban when a later-ending temp ban is active', async () => {
    const { ctx, update, create, removeBan } = build([{ id: 'case-2', expiresAt: LATER }]);
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(removeBan).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0].where).toEqual({ id: CASE_ID, expiredAt: null });
  });

  it('still unbans when the only longer ban case is older than this one (lifted outside the bot)', async () => {
    const { ctx, removeBan } = build([{ id: 'case-0', expiresAt: null, caseNumber: CASE_NUMBER - 1 }]);
    // The follow-up UNBAN case needs a transaction the fake lacks; only the Discord call matters here.
    await expireJob.processor(ctx, fakeJob(CASE_ID)).catch(() => undefined);
    expect(removeBan).toHaveBeenCalledTimes(1);
  });

  it('unbans as before when the other ban ends earlier or there is none', async () => {
    for (const others of [[], [{ id: 'case-2', expiresAt: new Date(EARLIER.getTime() - 1000) }]]) {
      const { ctx, removeBan } = build(others);
      // The follow-up UNBAN case needs a transaction the fake lacks; only the Discord call matters here.
      await expireJob.processor(ctx, fakeJob(CASE_ID)).catch(() => undefined);
      expect(removeBan).toHaveBeenCalledTimes(1);
    }
  });
});

describe('expireJob — enforcer mute removal failures', () => {
  function build(removeRole: ReturnType<typeof vi.fn>) {
    const updateCalls: unknown[] = [];
    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findUnique: async () => enforcerMuteCase(),
          updateMany: async (args: any) => {
            updateCalls.push(args);
            return { count: 1 };
          },
        },
      },
      overrides: {
        client: {
          guilds: {
            fetch: async () => ({
              members: {
                fetch: async () => ({ roles: { cache: new Map([[ROLE_ID, true]]), remove: removeRole } }),
              },
            }),
          },
        } as any,
      },
    });
    return { ctx, updateCalls };
  }

  it('keeps the case active and rethrows so the job retries when role removal fails', async () => {
    const { ctx, updateCalls } = build(
      vi.fn().mockRejectedValue(Object.assign(new Error('outage'), { code: 500 })),
    );
    await expect(expireJob.processor(ctx, fakeJob(CASE_ID))).rejects.toThrow('outage');
    expect(updateCalls).toHaveLength(0);
  });

  it('treats an already-deleted mute role (10011) as lifted and marks the case expired', async () => {
    const { ctx, updateCalls } = build(
      vi.fn().mockRejectedValue(Object.assign(new Error('Unknown Role'), { code: 10011 })),
    );
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(updateCalls).toHaveLength(1);
    expect((updateCalls[0] as any).where).toEqual({ id: CASE_ID, expiredAt: null });
  });

  /** Builds a context whose guild or member lookup fails before any role can be removed. */
  function buildLookupFailure(fail: { guild?: unknown; member?: unknown }) {
    const updateCalls: unknown[] = [];
    const { ctx } = createTestContext({
      prismaOverrides: {
        moderationCase: {
          findUnique: async () => enforcerMuteCase(),
          updateMany: async (args: any) => {
            updateCalls.push(args);
            return { count: 1 };
          },
        },
      },
      overrides: {
        client: {
          guilds: {
            fetch: async () => {
              if (fail.guild) throw fail.guild;
              return {
                members: {
                  fetch: async () => {
                    throw fail.member;
                  },
                },
              };
            },
          },
        } as any,
      },
    });
    return { ctx, updateCalls };
  }

  it('keeps the case active and rethrows when the member lookup fails for a reason other than Unknown Member', async () => {
    const { ctx, updateCalls } = buildLookupFailure({
      member: Object.assign(new Error('Service Unavailable'), { status: 503 }),
    });
    await expect(expireJob.processor(ctx, fakeJob(CASE_ID))).rejects.toThrow('Service Unavailable');
    expect(updateCalls).toHaveLength(0);
  });

  it('marks the case expired when the member has left the server (10007)', async () => {
    const { ctx, updateCalls } = buildLookupFailure({
      member: Object.assign(new Error('Unknown Member'), { code: 10007 }),
    });
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(updateCalls).toHaveLength(1);
    expect((updateCalls[0] as any).where).toEqual({ id: CASE_ID, expiredAt: null });
  });

  it('keeps the case active and rethrows when the guild lookup fails during an outage', async () => {
    const { ctx, updateCalls } = buildLookupFailure({
      guild: Object.assign(new Error('Service Unavailable'), { status: 503 }),
    });
    await expect(expireJob.processor(ctx, fakeJob(CASE_ID))).rejects.toThrow('Service Unavailable');
    expect(updateCalls).toHaveLength(0);
  });

  it.each([
    ['Unknown Guild', 10004],
    ['Missing Access', 50001],
  ])('marks the case expired when the bot is no longer in the guild (%s)', async (message, code) => {
    const { ctx, updateCalls } = buildLookupFailure({ guild: Object.assign(new Error(message), { code }) });
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(updateCalls).toHaveLength(1);
    expect((updateCalls[0] as any).where).toEqual({ id: CASE_ID, expiredAt: null });
  });
});

describe('expireJob — skipped and tolerant paths', () => {
  function build(row: unknown, guildFetch: () => Promise<unknown>) {
    const update = vi.fn().mockResolvedValue({ count: 1 });
    const { ctx } = createTestContext({
      prismaOverrides: { moderationCase: { findUnique: async () => row, updateMany: update } },
      overrides: { client: { user: { id: 'bot' }, guilds: { fetch: guildFetch } } as any },
    });
    return { ctx, update };
  }

  it('does nothing when the case no longer exists', async () => {
    const { ctx, update } = build(null, async () => ({}));
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(update).not.toHaveBeenCalled();
  });

  it('does nothing when the case was soft-deleted', async () => {
    const { ctx, update } = build(enforcerMuteCase({ deletedAt: new Date() }), async () => ({}));
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(update).not.toHaveBeenCalled();
  });

  it('removes an active TIMEOUT and marks the case expired', async () => {
    const timeout = vi.fn().mockResolvedValue(undefined);
    const member = { communicationDisabledUntilTimestamp: Date.now() + 1000, timeout };
    const { ctx, update } = build(enforcerMuteCase({ type: 'TIMEOUT', metadata: null }), async () => ({
      members: { fetch: async () => member },
    }));
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(timeout).toHaveBeenCalledWith(null, expect.stringContaining('Timeout expired'));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0].where).toEqual({ id: CASE_ID, expiredAt: null });
  });

  it('marks a TIMEOUT expired even if the member left the server', async () => {
    const { ctx, update } = build(enforcerMuteCase({ type: 'TIMEOUT', metadata: null }), async () => ({
      members: {
        fetch: async () => Promise.reject(Object.assign(new Error('Unknown Member'), { code: 10007 })),
      },
    }));
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0].where).toEqual({ id: CASE_ID, expiredAt: null });
  });

  it('marks a timed mute expired without calling Discord removal when the member no longer has the role', async () => {
    const remove = vi.fn();
    const { ctx, update } = build(enforcerMuteCase(), async () => ({
      members: { fetch: async () => ({ roles: { cache: new Map(), remove } }) },
    }));
    await expireJob.processor(ctx, fakeJob(CASE_ID));
    expect(remove).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0].where).toEqual({ id: CASE_ID, expiredAt: null });
  });
});

/**
 * Stateful fake of the case row. `closeFirst` simulates someone else (a moderator's untimeout/unban, or the sweep)
 * closing the case after the job read it but before the job's own write; `updateMany` honors `where.expiredAt: null`
 * like the database does.
 */
function racingCaseStore(row: Record<string, unknown>) {
  const state = { ...row } as Record<string, any>;
  const writes: Array<{ where: any; count: number }> = [];
  const moderationCase = {
    findUnique: async () => ({ ...state }),
    findFirst: async () => null,
    updateMany: async (args: any) => {
      const { where, data } = args as { where: any; data: any };
      const matches =
        where.id === state.id && (!('expiredAt' in where) || state.expiredAt === where.expiredAt);
      if (matches) Object.assign(state, data);
      writes.push({ where, count: matches ? 1 : 0 });
      return { count: matches ? 1 : 0 };
    },
  };
  return { state, writes, moderationCase };
}

describe('expireJob — case closed by someone else before the job writes', () => {
  const FIRST_EXPIRED_AT = new Date('2026-01-01T00:00:00.000Z');

  it('keeps the original expiredAt of a TIMEOUT case and does not throw', async () => {
    const store = racingCaseStore(enforcerMuteCase({ type: 'TIMEOUT', metadata: null }));
    const member = {
      communicationDisabledUntilTimestamp: Date.now() + 1000,
      // A moderator's untimeout lands while the job is lifting the timeout, and closes the case first.
      timeout: vi.fn(async () => {
        store.state.expiredAt = FIRST_EXPIRED_AT;
      }),
    };
    const { ctx } = createTestContext({
      prismaOverrides: { moderationCase: store.moderationCase },
      overrides: {
        client: { guilds: { fetch: async () => ({ members: { fetch: async () => member } }) } } as any,
      },
    });

    await expect(expireJob.processor(ctx, fakeJob(CASE_ID))).resolves.toBeUndefined();

    expect(member.timeout).toHaveBeenCalledTimes(1);
    expect(store.writes).toEqual([{ where: { id: CASE_ID, expiredAt: null }, count: 0 }]);
    expect(store.state.expiredAt).toBe(FIRST_EXPIRED_AT);
  });

  it('keeps the original expiredAt of an enforcer mute case closed first by someone else', async () => {
    const store = racingCaseStore(enforcerMuteCase());
    const remove = vi.fn(async () => {
      store.state.expiredAt = FIRST_EXPIRED_AT;
    });
    const { ctx } = createTestContext({
      prismaOverrides: { moderationCase: { ...store.moderationCase, findMany: async () => [] } },
      overrides: {
        client: {
          guilds: {
            fetch: async () => ({
              members: { fetch: async () => ({ roles: { cache: new Map([[ROLE_ID, true]]), remove } }) },
            }),
          },
        } as any,
      },
    });

    await expect(expireJob.processor(ctx, fakeJob(CASE_ID))).resolves.toBeUndefined();

    expect(remove).toHaveBeenCalledTimes(1);
    expect(store.writes).toEqual([{ where: { id: CASE_ID, expiredAt: null }, count: 0 }]);
    expect(store.state.expiredAt).toBe(FIRST_EXPIRED_AT);
  });

  it('closes the case normally when nothing else got there first', async () => {
    const store = racingCaseStore(enforcerMuteCase({ type: 'TIMEOUT', metadata: null }));
    const member = {
      communicationDisabledUntilTimestamp: Date.now() + 1000,
      timeout: vi.fn().mockResolvedValue(undefined),
    };
    const { ctx } = createTestContext({
      prismaOverrides: { moderationCase: store.moderationCase },
      overrides: {
        client: { guilds: { fetch: async () => ({ members: { fetch: async () => member } }) } } as any,
      },
    });

    await expireJob.processor(ctx, fakeJob(CASE_ID));

    expect(store.writes).toEqual([{ where: { id: CASE_ID, expiredAt: null }, count: 1 }]);
    expect(store.state.expiredAt).toBeInstanceOf(Date);
  });
});
