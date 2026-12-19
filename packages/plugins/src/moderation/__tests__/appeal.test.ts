import { describe, expect, it, vi } from 'vitest';
import type { PluginContext } from '../../sdk';
import { buildCustomId } from '../../sdk/custom-id';
import { createTestContext } from '../../sdk/testing';
import { ModerationServiceImpl } from '../service';
import { CHANNEL_ID, createFakeGuild } from './fakes';

interface FakeAppealRow {
  id: string;
  guildId: string;
  caseId: string | null;
  userId: string;
  content: string;
  status: 'PENDING' | 'ACCEPTED' | 'DENIED';
  reviewedBy: string | null;
  reviewedAt: Date | null;
  decisionNote: string | null;
  staffMessageId: string | null;
  effectsAppliedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface FakeCaseRow {
  id: string;
  guildId: string;
  caseNumber: number;
  type: string;
  targetId: string;
  expiredAt: Date | null;
}

interface HarnessOptions {
  /** Configured appeals channel; with it, the guild is a real-permissions fake guild that has that channel. */
  appealsChannelId?: string;
}

function buildHarness(options: HarnessOptions = {}) {
  const appeals = new Map<string, FakeAppealRow>();
  const cases = new Map<string, FakeCaseRow>();
  let nextAppealId = 1;

  const timeoutFn = vi.fn(async () => undefined);
  const sendFn = vi.fn(async () => undefined);

  const moderationAppeal = {
    create: async ({ data }: { data: Partial<FakeAppealRow> }) => {
      const row: FakeAppealRow = {
        id: `appeal-${nextAppealId++}`,
        guildId: data.guildId!,
        caseId: data.caseId ?? null,
        userId: data.userId!,
        content: data.content!,
        status: 'PENDING',
        reviewedBy: null,
        reviewedAt: null,
        decisionNote: null,
        staffMessageId: null,
        effectsAppliedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      appeals.set(row.id, row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeAppealRow> }) => {
      const existing = appeals.get(where.id);
      if (!existing) throw new Error('not found');
      const updated = { ...existing, ...data };
      appeals.set(where.id, updated);
      return updated;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; guildId: string; status: string };
      data: Partial<FakeAppealRow>;
    }) => {
      const existing = appeals.get(where.id);
      if (!existing || existing.guildId !== where.guildId || existing.status !== where.status)
        return { count: 0 };
      appeals.set(where.id, { ...existing, ...data });
      return { count: 1 };
    },
    findUnique: async ({ where }: { where: { id: string } }) => appeals.get(where.id) ?? null,
    findMany: async ({
      where,
      take,
    }: {
      where: { status: { in: string[] }; effectsAppliedAt: null; reviewedAt?: { gte: Date } };
      orderBy?: { reviewedAt: 'asc' | 'desc' };
      take?: number;
    }) =>
      // Mirrors Prisma: `gte` never matches a null `reviewedAt`, rows are sorted by `reviewedAt` desc, and
      // `take` caps the page. A missing window admits every row, so dropping it in the service shows up as
      // too many rows rather than a TypeError here.
      [...appeals.values()]
        .filter(
          (a) =>
            where.status.in.includes(a.status) &&
            a.effectsAppliedAt === where.effectsAppliedAt &&
            (!where.reviewedAt || (a.reviewedAt !== null && a.reviewedAt >= where.reviewedAt.gte)),
        )
        .sort((a, b) => (b.reviewedAt?.getTime() ?? 0) - (a.reviewedAt?.getTime() ?? 0))
        .slice(0, take ?? Infinity),
  };

  const moderationCase = {
    findUnique: async ({ where }: { where: { id: string } }) => cases.get(where.id) ?? null,
    updateMany: async ({
      where,
      data,
    }: {
      where: { guildId: string; targetId: string; type: string };
      data: { expiredAt: Date };
    }) => {
      let count = 0;
      for (const row of cases.values()) {
        if (
          row.guildId === where.guildId &&
          row.targetId === where.targetId &&
          row.type === where.type &&
          row.expiredAt === null
        ) {
          row.expiredAt = data.expiredAt;
          count += 1;
        }
      }
      return { count };
    },
  };

  const auditLog = { create: async () => ({}) };
  const prisma = {
    moderationAppeal,
    moderationCase,
    auditLog,
    $transaction: async (cb: (tx: unknown) => unknown) => cb({ moderationAppeal, moderationCase, auditLog }),
  } as unknown as PluginContext['prisma'];

  const member = { timeout: timeoutFn };
  const guild = { name: 'Test Guild', members: { fetch: vi.fn(async () => member) } };
  const client = {
    guilds: { fetch: vi.fn(async () => guild), cache: new Map([['g1', guild]]) },
    users: { fetch: vi.fn(async () => ({ id: 'u1', send: sendFn })) },
  } as unknown as PluginContext['client'];

  const unbanFns = { banRemove: vi.fn(async () => undefined), memberUnban: vi.fn(async () => undefined) };
  const fake = options.appealsChannelId ? createFakeGuild() : null;
  if (fake) {
    const fakeGuild = fake.guild as unknown as Record<string, unknown>;
    fakeGuild.bans = { remove: unbanFns.banRemove };
    (fakeGuild.members as Record<string, unknown>).unban = unbanFns.memberUnban;
    (client.guilds as unknown as Record<string, unknown>).fetch = vi.fn(async () => fake.guild);
  }

  const { ctx } = createTestContext({
    config: options.appealsChannelId ? { appealsChannelId: options.appealsChannelId } : {},
    overrides: { prisma, client },
  });
  const service = new ModerationServiceImpl(ctx);

  return { service, appeals, cases, timeoutFn, sendFn, ctx, channel: fake?.channel, ...unbanFns };
}

/**
 * `ioredis-mock` simulates a single shared in-memory server across every `new Redis()` instance in the process
 * (mirroring real Redis, where distinct clients connect to the same server) — so each harness must flush before
 * use, or the `appeal-applied` Redis marker from an earlier test (which reuses the same `appeal-1` id, since
 * `nextAppealId` resets per harness) leaks into this one.
 */
async function buildFlushedHarness(options: HarnessOptions = {}) {
  const harness = buildHarness(options);
  await harness.ctx.redis.flushall();
  return harness;
}

describe('appeal state transitions', () => {
  it('openAppeal creates a PENDING row linked to the case', async () => {
    const { service, appeals } = await buildFlushedHarness();
    const { appealId } = await service.openAppeal({
      guildId: 'g1',
      userId: 'u1',
      caseId: 'case-1',
      content: 'Please reconsider.',
      source: 'bot',
    });

    const row = appeals.get(appealId);
    expect(row).toBeDefined();
    expect(row?.status).toBe('PENDING');
    expect(row?.userId).toBe('u1');
  });

  it('decideAppeal(accept) on a TIMEOUT case removes the timeout and DMs the user', async () => {
    const { service, cases, timeoutFn, sendFn } = await buildFlushedHarness();
    cases.set('case-1', {
      id: 'case-1',
      guildId: 'g1',
      caseNumber: 5,
      type: 'TIMEOUT',
      targetId: 'u1',
      expiredAt: null,
    });
    const { appealId } = await service.openAppeal({
      guildId: 'g1',
      userId: 'u1',
      caseId: 'case-1',
      content: 'x',
      source: 'bot',
    });

    const updated = await service.decideAppeal({
      guildId: 'g1',
      appealId,
      accept: true,
      reviewerId: 'staff-1',
    });

    expect(updated.status).toBe('ACCEPTED');
    expect(updated.reviewedBy).toBe('staff-1');
    expect(timeoutFn).toHaveBeenCalledWith(null, expect.stringContaining('case #5'));
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(cases.get('case-1')?.expiredAt).not.toBeNull();
  });

  it('decideAppeal(deny) does not touch the case, but still DMs the user', async () => {
    const { service, cases, timeoutFn, sendFn } = await buildFlushedHarness();
    cases.set('case-1', {
      id: 'case-1',
      guildId: 'g1',
      caseNumber: 5,
      type: 'TIMEOUT',
      targetId: 'u1',
      expiredAt: null,
    });
    const { appealId } = await service.openAppeal({
      guildId: 'g1',
      userId: 'u1',
      caseId: 'case-1',
      content: 'x',
      source: 'bot',
    });

    const updated = await service.decideAppeal({
      guildId: 'g1',
      appealId,
      accept: false,
      reviewerId: 'staff-1',
    });

    expect(updated.status).toBe('DENIED');
    expect(timeoutFn).not.toHaveBeenCalled();
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(cases.get('case-1')?.expiredAt).toBeNull();
  });

  it('syncDashboardDecidedAppeals applies dashboard-written decisions exactly once', async () => {
    const { service, appeals, cases, timeoutFn } = await buildFlushedHarness();
    cases.set('case-1', {
      id: 'case-1',
      guildId: 'g1',
      caseNumber: 9,
      type: 'TIMEOUT',
      targetId: 'u1',
      expiredAt: null,
    });
    const { appealId } = await service.openAppeal({
      guildId: 'g1',
      userId: 'u1',
      caseId: 'case-1',
      content: 'x',
      source: 'bot',
    });

    // Simulate the dashboard deciding it directly in the database (no Discord side effects yet).
    const row = appeals.get(appealId)!;
    appeals.set(appealId, {
      ...row,
      status: 'ACCEPTED',
      reviewedBy: 'dashboard-user',
      reviewedAt: new Date(),
    });

    const firstRun = await service.syncDashboardDecidedAppeals();
    expect(firstRun).toBe(1);
    expect(timeoutFn).toHaveBeenCalledTimes(1);

    const secondRun = await service.syncDashboardDecidedAppeals();
    expect(secondRun).toBe(0); // already applied — durable `effectsAppliedAt` DB column prevents re-applying
    expect(timeoutFn).toHaveBeenCalledTimes(1);
  });

  it('does not re-apply after the in-flight Redis lock has been flushed (unlike the old 30-day TTL cache)', async () => {
    const { service, appeals, cases, timeoutFn, ctx } = await buildFlushedHarness();
    cases.set('case-1', {
      id: 'case-1',
      guildId: 'g1',
      caseNumber: 9,
      type: 'TIMEOUT',
      targetId: 'u1',
      expiredAt: null,
    });
    const { appealId } = await service.openAppeal({
      guildId: 'g1',
      userId: 'u1',
      caseId: 'case-1',
      content: 'x',
      source: 'bot',
    });

    const row = appeals.get(appealId)!;
    appeals.set(appealId, {
      ...row,
      status: 'ACCEPTED',
      reviewedBy: 'dashboard-user',
      reviewedAt: new Date(),
    });

    expect(await service.syncDashboardDecidedAppeals()).toBe(1);
    expect(timeoutFn).toHaveBeenCalledTimes(1);

    // Simulates a Redis flush/eviction/restart — the old implementation relied entirely on a Redis TTL key for
    // "already applied", so this would have re-fired the DM/timeout-removal/ledger effects a second time.
    await ctx.redis.flushall();

    expect(await service.syncDashboardDecidedAppeals()).toBe(0);
    expect(timeoutFn).toHaveBeenCalledTimes(1);
    expect(appeals.get(appealId)?.effectsAppliedAt).toBeInstanceOf(Date);
  });

  it('does not re-apply effects for an appeal reviewed more than 24h ago even if effectsAppliedAt were somehow missing', async () => {
    const { service, appeals, cases, timeoutFn } = await buildFlushedHarness();
    cases.set('case-1', {
      id: 'case-1',
      guildId: 'g1',
      caseNumber: 9,
      type: 'TIMEOUT',
      targetId: 'u1',
      expiredAt: null,
    });
    const { appealId } = await service.openAppeal({
      guildId: 'g1',
      userId: 'u1',
      caseId: 'case-1',
      content: 'x',
      source: 'bot',
    });

    const row = appeals.get(appealId)!;
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    appeals.set(appealId, {
      ...row,
      status: 'ACCEPTED',
      reviewedBy: 'dashboard-user',
      reviewedAt: twoDaysAgo,
    });

    expect(await service.syncDashboardDecidedAppeals()).toBe(0);
    expect(timeoutFn).not.toHaveBeenCalled();
  });
});

/** What the API's decide route leaves behind for the bot: a decided row, `reviewedAt` set, `effectsAppliedAt` null. */
function dashboardDecide(
  appeals: Map<string, FakeAppealRow>,
  appealId: string,
  status: 'ACCEPTED' | 'DENIED' = 'ACCEPTED',
  reviewedAt: Date = new Date(),
) {
  appeals.set(appealId, {
    ...appeals.get(appealId)!,
    status,
    reviewedBy: 'dashboard-user',
    reviewedAt,
    decisionNote: 'From the dashboard.',
  });
}

describe('dashboard appeal sync: BAN offer, failure isolation, lease fail-open', () => {
  it('a dashboard-accepted BAN appeal posts the "Unban now" offer to the appeals channel and never unbans', async () => {
    const { service, appeals, cases, channel, banRemove, memberUnban } = await buildFlushedHarness({
      appealsChannelId: CHANNEL_ID,
    });
    cases.set('case-ban', {
      id: 'case-ban',
      guildId: 'g1',
      caseNumber: 12,
      type: 'BAN',
      targetId: 'u1',
      expiredAt: null,
    });
    const { appealId } = await service.openAppeal({
      guildId: 'g1',
      userId: 'u1',
      caseId: 'case-ban',
      content: 'x',
      source: 'bot',
    });
    // openAppeal itself posts the staff review message; only what sync adds matters here.
    const before = channel!.sent.length;
    dashboardDecide(appeals, appealId);

    expect(await service.syncDashboardDecidedAppeals()).toBe(1);

    const offers = channel!.sent.slice(before) as {
      content?: string;
      components?: { components: { label: string; custom_id: string }[] }[];
    }[];
    expect(offers).toHaveLength(1);
    const button = offers[0]!.components![0]!.components[0]!;
    expect(button.label).toBe('Unban now');
    expect(button.custom_id).toBe(buildCustomId('moderation', 'appeal-unban', appealId));
    expect(offers[0]!.content).toContain('case #12');
    expect(banRemove).not.toHaveBeenCalled();
    expect(memberUnban).not.toHaveBeenCalled();
    expect(appeals.get(appealId)?.effectsAppliedAt).toBeInstanceOf(Date);

    // Applied once: a later tick must not post a second offer.
    expect(await service.syncDashboardDecidedAppeals()).toBe(0);
    expect(channel!.sent.slice(before)).toHaveLength(1);
  });

  it('one failing appeal does not block the next, stays unapplied, and is retried once the fault clears', async () => {
    const { service, appeals, cases, ctx, timeoutFn } = await buildFlushedHarness();
    for (const [id, num] of [
      ['case-bad', 1],
      ['case-good', 2],
    ] as const) {
      cases.set(id, {
        id,
        guildId: 'g1',
        caseNumber: num,
        type: 'TIMEOUT',
        targetId: id === 'case-bad' ? 'u2' : 'u1',
        expiredAt: null,
      });
    }
    const bad = (
      await service.openAppeal({
        guildId: 'g1',
        userId: 'u2',
        caseId: 'case-bad',
        content: 'x',
        source: 'bot',
      })
    ).appealId;
    const good = (
      await service.openAppeal({
        guildId: 'g1',
        userId: 'u1',
        caseId: 'case-good',
        content: 'x',
        source: 'bot',
      })
    ).appealId;
    // Sync works newest-first, so the failing appeal (decided later) is processed first: only per-appeal
    // isolation lets the older one still run.
    dashboardDecide(appeals, good, 'ACCEPTED', new Date(Date.now() - 60_000));
    dashboardDecide(appeals, bad, 'ACCEPTED', new Date());
    let broken = true;
    const realFind = ctx.prisma.moderationCase.findUnique.bind(ctx.prisma.moderationCase);
    vi.spyOn(ctx.prisma.moderationCase, 'findUnique').mockImplementation(((args: {
      where: { id: string };
    }) => {
      if (broken && args.where.id === 'case-bad') return Promise.reject(new Error('db down'));
      return realFind(args as never);
    }) as never);

    expect(await service.syncDashboardDecidedAppeals()).toBe(1);
    expect(appeals.get(good)?.effectsAppliedAt).toBeInstanceOf(Date);
    expect(appeals.get(bad)?.effectsAppliedAt).toBeNull();
    expect(timeoutFn).toHaveBeenCalledTimes(1);

    // Still failing: retried, still not marked, and the already-applied one is not re-applied.
    expect(await service.syncDashboardDecidedAppeals()).toBe(0);
    expect(appeals.get(bad)?.effectsAppliedAt).toBeNull();

    broken = false;
    expect(await service.syncDashboardDecidedAppeals()).toBe(1);
    expect(appeals.get(bad)?.effectsAppliedAt).toBeInstanceOf(Date);
    expect(timeoutFn).toHaveBeenCalledTimes(2);
    expect(await service.syncDashboardDecidedAppeals()).toBe(0);
  });

  it('still applies effects and marks them done when the Redis lease is unavailable (fail-open)', async () => {
    const { service, appeals, cases, ctx, timeoutFn } = await buildFlushedHarness();
    cases.set('case-1', {
      id: 'case-1',
      guildId: 'g1',
      caseNumber: 3,
      type: 'TIMEOUT',
      targetId: 'u1',
      expiredAt: null,
    });
    const { appealId } = await service.openAppeal({
      guildId: 'g1',
      userId: 'u1',
      caseId: 'case-1',
      content: 'x',
      source: 'bot',
    });
    dashboardDecide(appeals, appealId);
    vi.spyOn(ctx.redis, 'set').mockRejectedValue(new Error('redis down') as never);

    expect(await service.syncDashboardDecidedAppeals()).toBe(1);
    expect(timeoutFn).toHaveBeenCalledTimes(1);
    expect(appeals.get(appealId)?.effectsAppliedAt).toBeInstanceOf(Date);
    expect(await service.syncDashboardDecidedAppeals()).toBe(0);
  });
});
