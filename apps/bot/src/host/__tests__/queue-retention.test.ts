import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { Queue } from 'bullmq';
import { QUEUE_JOB_RETENTION } from '@pavisie/core';
import type { PluginId } from '@pavisie/types';
import { getOrCreateQueue, type BuildContextDeps } from '../context';

// BullMQ needs a real Redis (its Lua scripts don't run on ioredis-mock). CI provides one through REDIS_URL;
// locally these tests are skipped unless REDIS_URL is set. Queue names are unique per run, and every queue
// is obliterated afterwards, so nothing else in that Redis is touched.
const REDIS_URL = process.env.REDIS_URL;

describe.skipIf(!REDIS_URL)('plugin queue job retention', () => {
  const runId = randomUUID().slice(0, 8);
  const created: Queue[] = [];

  function deps(): BuildContextDeps {
    const url = new URL(REDIS_URL!);
    return {
      bullConnectionOptions: {
        host: url.hostname,
        port: Number(url.port || 6379),
        maxRetriesPerRequest: null,
      },
      queueCache: new Map<string, Queue>(),
    } as unknown as BuildContextDeps;
  }

  function queueFor(d: BuildContextDeps, jobName: string): Queue {
    const q = getOrCreateQueue(d, 'test' as PluginId, `${jobName}-${runId}`);
    if (!created.includes(q)) created.push(q);
    return q;
  }

  afterAll(async () => {
    for (const q of created) {
      await q.obliterate({ force: true }).catch(() => undefined);
      await q.close();
    }
  });

  it('creates plugin queues with bounded completed/failed retention as the default', () => {
    const q = queueFor(deps(), 'defaults');
    expect(q.defaultJobOptions.removeOnComplete).toEqual(QUEUE_JOB_RETENTION.removeOnComplete);
    expect(q.defaultJobOptions.removeOnFail).toEqual(QUEUE_JOB_RETENTION.removeOnFail);
  });

  it('caches one queue per <pluginId>.<jobName>', () => {
    const d = deps();
    expect(queueFor(d, 'cached')).toBe(queueFor(d, 'cached'));
  });

  it('applies the retention to repeatable jobs registered by the loader', async () => {
    const q = queueFor(deps(), 'every-minute');
    // Same call the loader makes for a plugin job with `repeat` (apps/bot/src/host/loader.ts).
    await q.upsertJobScheduler(q.name, { pattern: '* * * * *' }, { name: q.name });

    const scheduler = await q.getJobScheduler(q.name);
    expect(scheduler?.template?.opts?.removeOnComplete).toEqual(QUEUE_JOB_RETENTION.removeOnComplete);
    expect(scheduler?.template?.opts?.removeOnFail).toEqual(QUEUE_JOB_RETENTION.removeOnFail);

    const [next] = await q.getDelayed();
    expect(next?.opts.removeOnComplete).toEqual(QUEUE_JOB_RETENTION.removeOnComplete);
    expect(next?.opts.removeOnFail).toEqual(QUEUE_JOB_RETENTION.removeOnFail);
  });

  it('applies the retention to plain jobs that set no options of their own', async () => {
    const q = queueFor(deps(), 'plain');
    const job = await q.add('plain', { x: 1 }, { delay: 60_000 });
    expect(job.opts.removeOnComplete).toEqual(QUEUE_JOB_RETENTION.removeOnComplete);
    expect(job.opts.removeOnFail).toEqual(QUEUE_JOB_RETENTION.removeOnFail);
  });

  it("keeps a job's own removeOnComplete/removeOnFail over the default", async () => {
    const q = queueFor(deps(), 'override');
    const job = await q.add('override', {}, { delay: 60_000, removeOnComplete: true, removeOnFail: 100 });
    expect(job.opts.removeOnComplete).toBe(true);
    expect(job.opts.removeOnFail).toBe(100);
  });
});
