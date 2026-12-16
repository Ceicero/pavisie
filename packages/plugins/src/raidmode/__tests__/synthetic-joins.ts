// Helpers for synthetic raid mode tests: a clock pinned to the start of a 5-second window bucket, joins with a
// chosen account age, avatar and username, and a seeded generator for a mixed set of joins.
import type { Job } from 'bullmq';
import { vi } from 'vitest';
import { handleJoin, updateJob, type UpdateJobData } from '../incident';
import type { RaidModeConfig } from '../manifest';
import { harness, type HarnessOptions } from './harness';

export type H = ReturnType<typeof harness>;

export const BUCKET_MS = 5_000;
/** A timestamp exactly at the start of a 5-second bucket. */
export const BUCKET_START = 1_800_000_000_000;

/** The schema defaults for detection, spelled out so tests do not inherit the harness's joinThreshold of 5. */
export const DEFAULT_DETECTION: Partial<RaidModeConfig> = {
  joinThreshold: 10,
  windowSeconds: 30,
  newAccountMaxAgeHours: 72,
  newAccountSharePct: 50,
};

export interface JoinOptions {
  /** Account age in hours at join time. Default 1 (a new account). */
  ageHours?: number;
  /** Account age in milliseconds; overrides `ageHours`. */
  ageMs?: number;
  /** True for a custom avatar. Default false (the default avatar). */
  avatar?: boolean;
  username?: string;
  bot?: boolean;
  spammer?: boolean;
}

export const ESTABLISHED: JoinOptions = { ageHours: 24 * 400, avatar: true };

/** Pins Date to the start of a bucket (plus `offsetMs`) and turns on fake Date timers. */
export function useBucketClock(offsetMs = 0): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BUCKET_START + offsetMs);
}

export function advance(ms: number): void {
  vi.advanceTimersByTime(ms);
}

export function syntheticHarness(guildId: string, config: Partial<RaidModeConfig> = {}): H {
  const options: HarnessOptions = { config: { ...DEFAULT_DETECTION, ...config } };
  return harness(guildId, options);
}

type MutableMember = { user: { createdAt: Date; flags: { has: (flag: string) => boolean } } };

export function syntheticMember(h: H, options: JoinOptions = {}) {
  const ageHours = options.ageMs !== undefined ? options.ageMs / 3_600_000 : options.ageHours;
  const member = h.member({
    ageHours,
    avatar: options.avatar,
    username: options.username,
    bot: options.bot,
  });
  if (options.spammer) {
    (member as unknown as MutableMember).user.flags = { has: (flag: string) => flag === 'Spammer' };
  }
  return member;
}

export async function join(h: H, options: JoinOptions = {}): Promise<void> {
  await handleJoin(h.ctx, syntheticMember(h, options));
}

/** `n` joins in a row, optionally `stepMs` apart. */
export async function flood(h: H, n: number, options: JoinOptions & { stepMs?: number } = {}): Promise<void> {
  const { stepMs = 0, ...member } = options;
  for (let i = 0; i < n; i += 1) {
    await join(h, member);
    if (stepMs > 0 && i < n - 1) advance(stepMs);
  }
}

/** Runs the latest queued update job for this harness, as the worker would. */
export function runUpdate(h: H): Promise<unknown> {
  return updateJob.processor(h.ctx, { data: h.queued[h.queued.length - 1] } as Job<UpdateJobData>);
}

export const incidentCount = (h: H): number => h.db.incidents.length;

/** mulberry32, the seeded PRNG used by the automod raid benchmark. */
export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A seeded mix of joins: about 90% accounts under a day old, the rest 30 to 330 days old. */
export function raidMix(seed: number, n: number): JoinOptions[] {
  const random = createRandom(seed);
  return Array.from({ length: n }, (_, i) => {
    const young = random() < 0.9;
    const ageHours = young ? Math.floor(random() * 20) : 24 * (30 + Math.floor(random() * 300));
    return { ageHours, avatar: !young, username: `member${i + 1}` };
  });
}
