import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ESTABLISHED,
  flood,
  incidentCount,
  syntheticHarness,
  useBucketClock,
  type JoinOptions,
} from './synthetic-joins';

// ioredis-mock shares one dataset across instances, so every test uses its own guild id.

afterEach(() => {
  vi.useRealTimers();
});

interface Workload {
  name: string;
  joins: JoinOptions[];
}

const joins = (count: number, options: JoinOptions = {}): JoinOptions[] =>
  Array.from({ length: count }, () => options);

const WORKLOADS: Workload[] = [
  { name: '4 new', joins: joins(4) },
  { name: '9 new', joins: joins(9) },
  { name: '10 new', joins: joins(10) },
  { name: '10 mixed, 5 new', joins: [...joins(5, ESTABLISHED), ...joins(5)] },
  { name: '10 mixed, 2 new', joins: [...joins(8, ESTABLISHED), ...joins(2)] },
  { name: '20 mixed, 8 new', joins: [...joins(12, ESTABLISHED), ...joins(8)] },
  { name: '20 new', joins: joins(20) },
];

const THRESHOLDS = [3, 5, 10, 20];
const SHARES = [0, 20, 50, 100];

/** Expected incident per workload, in THRESHOLDS x SHARES order (share 0, 20, 50, 100 for each threshold). */
const EXPECTED: Record<string, boolean[]> = {
  '4 new': [
    true,
    true,
    true,
    true, // threshold 3
    false,
    false,
    false,
    false, // threshold 5
    false,
    false,
    false,
    false, // threshold 10
    false,
    false,
    false,
    false, // threshold 20
  ],
  '9 new': [
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
  ],
  '10 new': [
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    false,
    false,
    false,
    false,
  ],
  '10 mixed, 5 new': [
    true,
    true,
    true,
    false,
    true,
    true,
    true,
    false,
    true,
    true,
    true,
    false,
    false,
    false,
    false,
    false,
  ],
  '10 mixed, 2 new': [
    true,
    true,
    false,
    false,
    true,
    true,
    false,
    false,
    true,
    true,
    false,
    false,
    false,
    false,
    false,
    false,
  ],
  '20 mixed, 8 new': [
    true,
    true,
    false,
    false,
    true,
    true,
    false,
    false,
    true,
    true,
    false,
    false,
    true,
    true,
    false,
    false,
  ],
  '20 new': [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true],
};

describe('threshold configurations', () => {
  let seq = 0;
  for (const workload of WORKLOADS) {
    it(`records which threshold and share settings start an incident for: ${workload.name}`, async () => {
      useBucketClock();
      const actual: boolean[] = [];
      for (const joinThreshold of THRESHOLDS) {
        for (const newAccountSharePct of SHARES) {
          seq += 1;
          const h = syntheticHarness(`syn-thresholds-${seq}`, { joinThreshold, newAccountSharePct });
          for (const options of workload.joins) await flood(h, 1, options);
          actual.push(incidentCount(h) > 0);
        }
      }
      expect(actual).toEqual(EXPECTED[workload.name]);
    });
  }

  it('starts an incident with the default settings for 10 new accounts in the window', async () => {
    useBucketClock();
    const h = syntheticHarness('syn-thresholds-defaults');
    await flood(h, 10);
    expect(incidentCount(h)).toBe(1);
    expect(h.db.incidents[0]).toMatchObject({ dryRun: true });
  });
});
