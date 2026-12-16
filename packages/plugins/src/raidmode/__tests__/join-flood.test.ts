import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleJoin } from '../incident';
import { configSchema } from '../manifest';
import {
  BUCKET_MS,
  ESTABLISHED,
  advance,
  flood,
  incidentCount,
  join,
  runUpdate,
  syntheticHarness,
  syntheticMember,
  useBucketClock,
  type H,
} from './synthetic-joins';

// ioredis-mock shares one dataset across instances, so every test uses its own guild id.

afterEach(() => {
  vi.useRealTimers();
});

describe('synthetic join flood with the default thresholds', () => {
  it('uses the schema defaults for detection', () => {
    const defaults = configSchema.parse({});
    expect(defaults).toMatchObject({
      joinThreshold: 10,
      windowSeconds: 30,
      newAccountMaxAgeHours: 72,
      newAccountSharePct: 50,
      dryRun: true,
    });
  });

  it('starts no incident with 9 joins, one below the threshold', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-flood-under');
    await flood(h, 9);
    expect(incidentCount(h)).toBe(0);
    expect(h.alert.sent).toHaveLength(0);
  });

  it('starts one incident at the threshold (10 joins)', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-flood-at');
    await flood(h, 10);
    expect(incidentCount(h)).toBe(1);
    expect(h.db.incidents[0]).toMatchObject({ status: 'ACTIVE', joinsTotal: 10, joinsFlagged: 10 });
    expect(h.alert.sent).toHaveLength(1);
    expect(h.jobs.filter((j) => j.name === 'auto-lockdown')).toHaveLength(0); // dry run by default
  });

  it('keeps a single incident when joins go over the threshold (15 joins)', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-flood-over');
    await flood(h, 15);
    expect(incidentCount(h)).toBe(1);
    expect(h.alert.sent).toHaveLength(1);
  });

  it('starts one incident when 10 joins are spread evenly across the window', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-flood-spread');
    await flood(h, 10, { stepMs: 2_500 });
    expect(incidentCount(h)).toBe(1);
  });

  it('starts one incident when the threshold is crossed by concurrent joins', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-flood-concurrent');
    await Promise.all(Array.from({ length: 12 }, () => join(h)));
    expect(incidentCount(h)).toBe(1);
    expect(h.alert.sent).toHaveLength(1);
  });

  it('starts at the lowest configurable threshold (3 joins) and not below it', async () => {
    useBucketClock();
    const below = syntheticHarness('syn-flood-min-below', { joinThreshold: 3 });
    await flood(below, 2);
    expect(incidentCount(below)).toBe(0);

    const at = syntheticHarness('syn-flood-min-at', { joinThreshold: 3 });
    await flood(at, 3);
    expect(incidentCount(at)).toBe(1);
  });
});

describe('new-account share', () => {
  it('starts an incident when half of 10 joins are new accounts (50%)', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-share-half');
    await flood(h, 5);
    await flood(h, 5, ESTABLISHED);
    expect(incidentCount(h)).toBe(1);
  });

  it('starts no incident when 4 of 10 joins are new accounts (40%)', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-share-under');
    await flood(h, 4);
    await flood(h, 6, ESTABLISHED);
    expect(incidentCount(h)).toBe(0);
  });

  it('counts every join toward the threshold when the share is 0%', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-share-zero', { newAccountSharePct: 0 });
    await flood(h, 10, ESTABLISHED);
    expect(incidentCount(h)).toBe(1);
  });

  it('records the new-account count as the flagged count when an incident starts', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-share-flagged');
    await flood(h, 6);
    await flood(h, 4, ESTABLISHED);
    expect(h.db.incidents[0]).toMatchObject({ joinsTotal: 10, joinsFlagged: 6 });
  });
});

describe('window boundaries', () => {
  it('counts joins within the window: 9 joins, then a 10th 29 seconds later', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-window-inside');
    await flood(h, 9);
    advance(29_000);
    await join(h);
    expect(incidentCount(h)).toBe(1);
  });

  it('does not count joins from the previous window: 9 joins, then a 10th 30 seconds later', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-window-outside');
    await flood(h, 9);
    advance(30_000);
    await join(h);
    expect(incidentCount(h)).toBe(0);
  });

  it('counts joins within the window when the first joins land late in their bucket', async () => {
    // Documents current bucket rounding: joins late in a bucket leave the window sooner than windowSeconds.
    useBucketClock(BUCKET_MS - 1);
    const h = syntheticHarness('syn-window-late-inside');
    await flood(h, 9);
    advance(25_000);
    await join(h);
    expect(incidentCount(h)).toBe(1);
  });

  it('does not count joins from the previous window when the first joins land late in their bucket', async () => {
    // Documents current bucket rounding: joins late in a bucket leave the window sooner than windowSeconds.
    useBucketClock(BUCKET_MS - 1);
    const h = syntheticHarness('syn-window-late-outside');
    await flood(h, 9);
    advance(25_001);
    await join(h);
    expect(incidentCount(h)).toBe(0);
  });

  it('rounds a window that is not a whole number of buckets up', async () => {
    // Documents current bucket rounding: a 7-second window spans two 5-second buckets.
    useBucketClock();
    const inside = syntheticHarness('syn-window-7s-inside', { windowSeconds: 7 });
    await flood(inside, 9);
    advance(9_000);
    await join(inside);
    expect(incidentCount(inside)).toBe(1);

    const outside = syntheticHarness('syn-window-7s-outside', { windowSeconds: 7 });
    await flood(outside, 9);
    advance(10_000);
    await join(outside);
    expect(incidentCount(outside)).toBe(0);
  });
});

describe('reset after the window', () => {
  it('starts no incident from two groups of 9 joins separated by a full window', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-reset-two-groups');
    await flood(h, 9);
    advance(30_000);
    await flood(h, 9);
    expect(incidentCount(h)).toBe(0);
  });

  it('counts only the joins after the reset: 9 joins, a full window, then 10 more', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-reset-then-ten');
    await flood(h, 9);
    advance(35_000);
    await flood(h, 9, { stepMs: 1_000 });
    expect(incidentCount(h)).toBe(0);
    await join(h);
    expect(incidentCount(h)).toBe(1);
    expect(h.db.incidents[0]).toMatchObject({ joinsTotal: 10 });
  });

  it('counts one member once while the window lasts', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-reset-seen');
    const member = syntheticMember(h);
    for (let i = 0; i < 9; i += 1) await handleJoin(h.ctx, member);
    await join(h);
    expect(incidentCount(h)).toBe(0);
  });
});

describe('bots', () => {
  it('ignores bot joins', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-bots');
    await flood(h, 10, { bot: true });
    expect(incidentCount(h)).toBe(0);
  });

  it('does not count bot joins toward the threshold', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-bots-mixed');
    await flood(h, 9);
    await flood(h, 5, { bot: true });
    expect(incidentCount(h)).toBe(0);
    await join(h);
    expect(incidentCount(h)).toBe(1);
  });
});

describe('multiple guilds', () => {
  const pair = (a: string, b: string): [H, H] => [syntheticHarness(a), syntheticHarness(b)];

  it('counts each guild separately: 9 joins in each of two guilds start nothing', async () => {
    useBucketClock();
    const [a, b] = pair('syn-guilds-a1', 'syn-guilds-b1');
    await flood(a, 9);
    await flood(b, 9);
    expect(incidentCount(a)).toBe(0);
    expect(incidentCount(b)).toBe(0);
  });

  it('starts an incident only in the guild that reaches the threshold', async () => {
    useBucketClock();
    const [a, b] = pair('syn-guilds-a2', 'syn-guilds-b2');
    await flood(b, 9);
    await flood(a, 10);
    expect(incidentCount(a)).toBe(1);
    expect(a.alert.sent).toHaveLength(1);
    expect(incidentCount(b)).toBe(0);
    expect(b.alert.sent).toHaveLength(0);

    await join(b);
    expect(incidentCount(b)).toBe(1);
    expect(b.db.incidents[0]).toMatchObject({ guildId: 'syn-guilds-b2', joinsTotal: 10 });
  });

  it('starts separate incidents when both guilds reach the threshold', async () => {
    useBucketClock();
    const [a, b] = pair('syn-guilds-a3', 'syn-guilds-b3');
    await flood(a, 10);
    await flood(b, 10);
    expect(incidentCount(a)).toBe(1);
    expect(incidentCount(b)).toBe(1);
    expect(a.db.incidents[0]!.id).not.toBe(b.db.incidents[0]!.id);
    expect(a.db.incidents[0]).toMatchObject({ guildId: 'syn-guilds-a3' });
    expect(b.db.incidents[0]).toMatchObject({ guildId: 'syn-guilds-b3' });
  });

  it('does not let an active incident in one guild affect another guild', async () => {
    useBucketClock();
    const [a, b] = pair('syn-guilds-a4', 'syn-guilds-b4');
    await flood(a, 10);
    await flood(a, 5);
    await runUpdate(a);
    await flood(b, 10);
    expect(incidentCount(a)).toBe(1);
    expect(incidentCount(b)).toBe(1);
    expect(b.db.incidents[0]).toMatchObject({ joinsTotal: 10 });
  });
});
