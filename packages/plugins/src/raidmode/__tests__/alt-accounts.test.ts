import { afterEach, describe, expect, it, vi } from 'vitest';
import { scoreJoin } from '../scoring';
import {
  ESTABLISHED,
  flood,
  incidentCount,
  join,
  raidMix,
  runUpdate,
  syntheticHarness,
  useBucketClock,
} from './synthetic-joins';

// ioredis-mock shares one dataset across instances, so every test uses its own guild id.

const HOUR_MS = 3_600_000;

afterEach(() => {
  vi.useRealTimers();
});

describe('account-age classification for detection', () => {
  it('counts accounts just under 72 hours old as new accounts', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-age-under');
    await flood(h, 10, { ageMs: 72 * HOUR_MS - 1, avatar: true });
    expect(incidentCount(h)).toBe(1);
  });

  it('counts accounts exactly 72 hours old as established accounts', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-age-exact');
    await flood(h, 10, { ageMs: 72 * HOUR_MS, avatar: true });
    expect(incidentCount(h)).toBe(0);
  });

  it('counts accounts just over 72 hours old as established accounts', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-age-over');
    await flood(h, 10, { ageHours: 72.1, avatar: true });
    expect(incidentCount(h)).toBe(0);
  });

  it('starts an incident when 6 of 10 joins are new accounts', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-age-mixed-six');
    await flood(h, 6);
    await flood(h, 4, ESTABLISHED);
    expect(incidentCount(h)).toBe(1);
  });

  it('starts no incident when 4 of 10 joins are new accounts', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-age-mixed-four');
    await flood(h, 4);
    await flood(h, 6, ESTABLISHED);
    expect(incidentCount(h)).toBe(0);
  });

  it('uses the configured new-account age: with 1 hour, 2-hour-old accounts are established', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-age-custom', { newAccountMaxAgeHours: 1 });
    await flood(h, 10, { ageHours: 2, avatar: true });
    expect(incidentCount(h)).toBe(0);

    const young = syntheticHarness('syn-age-custom-young', { newAccountMaxAgeHours: 1 });
    await flood(young, 10, { ageMs: HOUR_MS - 1, avatar: true });
    expect(incidentCount(young)).toBe(1);
  });

  it('starts one incident for a seeded mix of young and older accounts', async () => {
    useBucketClock();
    const mix = raidMix(20261110, 20);
    expect(raidMix(20261110, 20)).toEqual(mix);
    const young = mix.filter((m) => (m.ageHours ?? 0) < 72).length;
    expect(young).toBeGreaterThanOrEqual(10);

    const h = syntheticHarness('syn-age-mix');
    for (const options of mix) await join(h, options);
    expect(incidentCount(h)).toBe(1);
  });
});

describe('risk signals during an incident', () => {
  it('decides detection by count and account age, with the same result for default and custom avatars', async () => {
    useBucketClock();
    const plain = syntheticHarness('syn-signal-avatar-default');
    await flood(plain, 10, { ageHours: 24 * 10, avatar: false });
    const custom = syntheticHarness('syn-signal-avatar-custom');
    await flood(custom, 10, { ageHours: 24 * 10, avatar: true });
    expect(incidentCount(plain)).toBe(0);
    expect(incidentCount(custom)).toBe(0);
  });

  it('decides detection by count and account age, with the same result for numbered usernames and the spammer flag', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-signal-names');
    for (let i = 0; i < 10; i += 1) {
      await join(h, { ...ESTABLISHED, username: `user${10_000 + i}`, spammer: true });
    }
    expect(incidentCount(h)).toBe(0);
  });

  it('scores joins after detection by account age, avatar, username and the spammer flag', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-signal-scores');
    await flood(h, 10);
    await join(h, { ageHours: 0.1, avatar: false, username: 'player12345' }); // high: 45 + 15 + 10
    await join(h, { ageHours: 12, avatar: true }); // medium: 30
    await join(h, { ageHours: 3 * 24, avatar: false }); // medium: 15 + 15
    await join(h, { ...ESTABLISHED, spammer: true }); // high: 60
    await join(h, { ageHours: 3 * 24, avatar: true }); // low: 15
    await join(h, ESTABLISHED); // low: 0

    await runUpdate(h);

    const byScore = [...h.db.scores].map((s) => ({ score: s.score, reasons: s.reasons }));
    expect(byScore).toHaveLength(4);
    expect(byScore).toEqual(
      expect.arrayContaining([
        { score: 70, reasons: ['account_age_lt_1h', 'default_avatar', 'numbered_username'] },
        { score: 30, reasons: ['account_age_lt_1d'] },
        { score: 30, reasons: ['account_age_lt_7d', 'default_avatar'] },
        { score: 60, reasons: ['discord_spammer_flag'] },
      ]),
    );
    expect(h.db.incidents[0]).toMatchObject({ joinsTotal: 16, riskHigh: 2, riskMedium: 2, riskLow: 2 });
  });

  it('records the flagged count when the incident is updated', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-signal-flagged');
    // New for detection (under 72 hours) but low risk: 15 points for the age, custom avatar.
    await flood(h, 10, { ageHours: 48, avatar: true });
    expect(h.db.incidents[0]).toMatchObject({ joinsTotal: 10, joinsFlagged: 10 });

    await join(h, { ageHours: 0.1, username: 'player12345' }); // high
    await runUpdate(h);
    // Documents the current flagged count after an update.
    expect(h.db.incidents[0]).toMatchObject({ joinsTotal: 11, joinsFlagged: 11, riskHigh: 1 });
  });

  it('uses the scoring age buckets of 1 hour, 1 day and 7 days', () => {
    const joinedAt = new Date('2026-12-15T00:00:00Z');
    const at = (ageMs: number) =>
      scoreJoin({
        accountCreatedAt: new Date(joinedAt.getTime() - ageMs),
        joinedAt,
        hasCustomAvatar: true,
        username: 'playerone',
        flaggedSpammer: false,
      }).reasons;
    expect(at(HOUR_MS - 1)).toEqual(['account_age_lt_1h']);
    expect(at(HOUR_MS)).toEqual(['account_age_lt_1d']);
    expect(at(24 * HOUR_MS)).toEqual(['account_age_lt_7d']);
    expect(at(7 * 24 * HOUR_MS)).toEqual([]);
  });
});
