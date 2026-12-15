import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisKey } from '@pavisie/core';
import { createTestContext } from '../../sdk/testing';
import { ModerationServiceImpl } from '../../moderation/service';
import { createEnforcerService } from '../service';
import type { EnforcerConfig } from '../manifest';

const GUILD_ID = 'g1';
const TARGET_ID = 'departed-1';
const LEASE_KEY = redisKey('moderation', 'ban-lease', GUILD_ID, TARGET_ID);

function config(): EnforcerConfig {
  return {
    ledgerChannelId: 'ledger-1',
    ledgerVisibility: 'staff',
    flagChannelId: 'flag-1',
    muteRoleId: null,
    captureContext: true,
    contextBefore: 5,
    contextAfter: 3,
    excerptMaxChars: 300,
    autoFlagEnabled: true,
    exemptStaff: true,
    aiAssist: false,
    dmOnAction: true,
    defaultTimeoutMinutes: 60,
    defaultMuteMinutes: null,
    requireReasonOn: ['kick', 'ban'],
    allowedDecisions: ['warn', 'timeout', 'mute', 'kick', 'ban', 'dismiss'],
    banDeleteMessageSeconds: 3600,
  } as EnforcerConfig;
}

interface CaseRow {
  id: string;
  guildId: string;
  caseNumber: number;
  type: string;
  targetId: string;
  source: string;
  deletedAt: null;
  [key: string]: unknown;
}

/**
 * An enforcer BAN decision on a departed member, backed by the real moderation service so the member's ban lease,
 * its renewal and the settle step are the real ones. `onBan` runs after each Discord ban.
 */
function buildWorld(
  hooks: { onBan?: (callIndex: number) => Promise<void>; fetchErrorCode?: number; noSettle?: boolean } = {},
) {
  const cases: CaseRow[] = [];
  const banned = new Set<string>();
  const banCalls: Array<{ id: string; deleteMessageSeconds?: number }> = [];
  let nextCase = 1;
  let recordNumberSeq = 1000;

  const record: Record<string, unknown> = {
    id: 'rec-1',
    guildId: GUILD_ID,
    recordNumber: 1,
    kind: 'FLAG',
    status: 'PENDING',
    userId: TARGET_ID,
    flagMessageId: null,
    policyId: null,
    policyName: null,
    channelId: null,
    messageId: null,
    messageJumpUrl: null,
    excerpt: null,
    source: 'AUTO',
    createdAt: new Date(),
  };

  const matches = (row: CaseRow, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([key, cond]) => {
      const value = row[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        const c = cond as Record<string, unknown>;
        if ('gt' in c) return (value as number) > (c.gt as number);
        return true;
      }
      return value === cond;
    });

  const moderationCase = {
    aggregate: async () => ({ _max: { caseNumber: Math.max(0, ...cases.map((c) => c.caseNumber)) } }),
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      cases.find((c) => matches(c, where)) ?? null,
    findMany: async ({ where }: { where: Record<string, unknown> }) => cases.filter((c) => matches(c, where)),
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = {
        deletedAt: null,
        ...data,
        id: `case-${nextCase}`,
        caseNumber: (data.caseNumber as number) ?? nextCase,
      } as CaseRow;
      nextCase += 1;
      cases.push(row);
      return row;
    },
    update: async () => ({}),
    updateMany: async () => ({ count: 0 }),
  };

  const enforcerRecord = {
    findFirst: () => Promise.resolve({ ...record }),
    aggregate: () => Promise.resolve({ _max: { recordNumber: recordNumberSeq } }),
    create: (args: { data: Record<string, unknown> }) => {
      recordNumberSeq += 1;
      return Promise.resolve({
        id: `decision-${recordNumberSeq}`,
        recordNumber: recordNumberSeq,
        createdAt: new Date(),
        ...args.data,
      });
    },
    update: (args: { data: Record<string, unknown> }) => {
      Object.assign(record, args.data);
      return Promise.resolve({ ...record });
    },
  };

  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ enforcerRecord, moderationCase, auditLog: { create: async () => ({}) } }),
    enforcerRecord,
    moderationCase,
    auditLog: { create: async () => ({}) },
  };

  const guild = {
    id: GUILD_ID,
    name: 'Guild',
    ownerId: 'owner-1',
    members: {
      me: { id: 'bot-1', user: { bot: true }, roles: { highest: { position: 1000 } } },
      fetch: (userId: string) =>
        userId === 'mod-1'
          ? Promise.resolve({
              id: userId,
              user: { bot: false },
              roles: { highest: { position: 50 } },
            })
          : Promise.reject(new Error('member not found')),
      ban: async (id: string, options: { deleteMessageSeconds?: number } = {}) => {
        const callIndex = banCalls.length;
        banCalls.push({ id, deleteMessageSeconds: options.deleteMessageSeconds });
        banned.add(id);
        await hooks.onBan?.(callIndex);
      },
    },
    bans: {
      fetch: async (id: string) => {
        if (hooks.fetchErrorCode !== undefined) {
          throw Object.assign(new Error('fetch failed'), { code: hooks.fetchErrorCode });
        }
        if (!banned.has(id)) throw Object.assign(new Error('Unknown Ban'), { code: 10026 });
        return { user: { id } };
      },
    },
    channels: { fetch: () => Promise.resolve(null) },
  };
  const client = {
    user: { id: 'bot' },
    guilds: { fetch: async () => guild },
    users: { fetch: async () => Promise.reject(new Error('unknown user')) },
  };

  const { ctx } = createTestContext({ config: config(), overrides: { prisma, client } as never });
  const moderation = new ModerationServiceImpl(ctx);
  if (hooks.noSettle) {
    ctx.services.register('moderation', {
      ...moderation,
      withBanLease: moderation.withBanLease.bind(moderation),
      createCase: moderation.createCase.bind(moderation),
      settleBanLease: undefined,
    } as never);
  } else {
    ctx.services.register('moderation', moderation);
  }
  const service = createEnforcerService(ctx);

  const decideBan = () =>
    service.decide({
      guildId: GUILD_ID,
      recordId: 'rec-1',
      decision: 'BAN',
      moderatorId: 'mod-1',
      reason: 'test reason',
      source: 'bot',
    });

  const addCase = (type: string, source: string) => {
    cases.push({
      id: `other-${nextCase}`,
      guildId: GUILD_ID,
      caseNumber: nextCase++,
      type,
      targetId: TARGET_ID,
      source,
      deletedAt: null,
    });
  };

  return { ctx, cases, banned, banCalls, decideBan, addCase };
}

beforeEach(async () => {
  await createTestContext().redis.flushall();
});

describe('enforcer BAN — ban lease renewal', () => {
  it('bans once and records the case when the lease is still held', async () => {
    const world = buildWorld();
    await world.decideBan();
    expect(world.banCalls).toHaveLength(1);
    expect(world.cases.filter((c) => c.type === 'BAN')).toHaveLength(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('re-applies the ban without deleting messages again when the lease lapsed', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onBan: async (callIndex) => {
        if (callIndex !== 0) return;
        await world.ctx.redis.del(LEASE_KEY);
        // The automatic expiry lifted the ban and recorded its unban.
        world.banned.delete(TARGET_ID);
        world.addCase('UNBAN', 'SYSTEM');
      },
    });

    await world.decideBan();

    expect(world.banCalls).toHaveLength(2);
    expect(world.banCalls[1]?.deleteMessageSeconds).toBe(0);
    expect(world.banned.has(TARGET_ID)).toBe(true);
    expect(world.cases.filter((c) => c.type === 'BAN')).toHaveLength(1);
    expect(await world.ctx.redis.get(LEASE_KEY)).toBeNull();
  });

  it('does not re-apply when a moderator unbanned the member during the lapse', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onBan: async (callIndex) => {
        if (callIndex !== 0) return;
        await world.ctx.redis.del(LEASE_KEY);
        world.banned.delete(TARGET_ID);
        world.addCase('UNBAN', 'BOT');
      },
    });

    await world.decideBan();

    expect(world.banCalls).toHaveLength(1);
    expect(world.banned.has(TARGET_ID)).toBe(false);
    expect(world.cases.filter((c) => c.type === 'BAN')).toHaveLength(1);
  });

  it('does not re-apply when the member is no longer banned and no automatic expiry lifted it', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      onBan: async (callIndex) => {
        if (callIndex !== 0) return;
        await world.ctx.redis.del(LEASE_KEY);
        world.banned.delete(TARGET_ID);
      },
    });

    await world.decideBan();

    expect(world.banCalls).toHaveLength(1);
    expect(world.banned.has(TARGET_ID)).toBe(false);
  });

  it('re-applies when the ban lookup fails for a reason other than "not banned"', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      fetchErrorCode: 50013,
      onBan: async (callIndex) => {
        if (callIndex === 0) await world.ctx.redis.del(LEASE_KEY);
      },
    });

    await world.decideBan();

    expect(world.banCalls).toHaveLength(2);
  });

  it('still records the case when the renew call errors', async () => {
    const world = buildWorld();
    const realEval = world.ctx.redis.eval.bind(world.ctx.redis) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(world.ctx.redis, 'eval').mockImplementation(((...args: unknown[]) =>
      typeof args[0] === 'string' && args[0].includes('PEXPIRE')
        ? Promise.reject(new Error('redis down'))
        : realEval(...args)) as never);

    await world.decideBan();

    expect(world.banCalls).toHaveLength(1);
    expect(world.cases.filter((c) => c.type === 'BAN')).toHaveLength(1);
  });

  it('records the case and throws nothing when Redis fails while taking the lease (fail-open)', async () => {
    const world = buildWorld();
    const realSet = world.ctx.redis.set.bind(world.ctx.redis) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(world.ctx.redis, 'set').mockImplementation(((key: string, ...rest: unknown[]) =>
      key === LEASE_KEY ? Promise.reject(new Error('redis down')) : realSet(key, ...rest)) as never);
    await world.decideBan();

    expect(world.banCalls).toHaveLength(1);
    expect(world.cases.filter((c) => c.type === 'BAN')).toHaveLength(1);
  });

  it('still bans and records when the moderation service has no settle step', async () => {
    const world: ReturnType<typeof buildWorld> = buildWorld({
      noSettle: true,
      onBan: async (callIndex) => {
        if (callIndex === 0) await world.ctx.redis.del(LEASE_KEY);
      },
    });

    await world.decideBan();

    expect(world.banCalls).toHaveLength(1);
    expect(world.cases.filter((c) => c.type === 'BAN')).toHaveLength(1);
  });
});
