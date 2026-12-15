import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { QUEUE_JOB_RETENTION } from '@pavisie/core';
import { QueueRegistry } from '../../src/lib/queues';
import { cancelAnnouncementJob } from '../../src/lib/community/queue';

// BullMQ needs a real Redis (its Lua scripts don't run on ioredis-mock). CI provides one through REDIS_URL;
// locally these tests are skipped unless REDIS_URL is set. Every queue touched is obliterated afterwards.
const REDIS_URL = process.env.REDIS_URL;

describe.skipIf(!REDIS_URL)('API queue job retention', () => {
  let redis: Redis;
  let registry: QueueRegistry;
  const runId = randomUUID().slice(0, 8);

  beforeAll(() => {
    redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    registry = new QueueRegistry(redis);
  });

  afterAll(async () => {
    const q = registry.get(`retention-${runId}`);
    await q.obliterate({ force: true }).catch(() => undefined);
    await registry.closeAll();
    await redis.quit();
  });

  it('creates shared queues with bounded completed/failed retention as the default', async () => {
    const q = registry.get(`retention-${runId}`);
    expect(q.defaultJobOptions.removeOnComplete).toEqual(QUEUE_JOB_RETENTION.removeOnComplete);
    expect(q.defaultJobOptions.removeOnFail).toEqual(QUEUE_JOB_RETENTION.removeOnFail);

    const job = await q.add('x', {}, { delay: 60_000 });
    expect(job.opts.removeOnComplete).toEqual(QUEUE_JOB_RETENTION.removeOnComplete);
    expect(job.opts.removeOnFail).toEqual(QUEUE_JOB_RETENTION.removeOnFail);
  });
});

// The bot schedules announcements on `community.announcement-run` with the id `ann-<announcementId>`
// (packages/plugins/src/community/commands/announce.ts). The dashboard cancel must remove exactly those.
describe.skipIf(!REDIS_URL)('cancelAnnouncementJob', () => {
  let redis: Redis;
  let botSide: Queue;

  beforeAll(() => {
    redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    botSide = new Queue('community.announcement-run', { connection: redis });
  });

  afterAll(async () => {
    await botSide.close();
    await redis.quit();
  });

  it('removes the cron scheduler the bot created for the announcement', async () => {
    const id = `test-${randomUUID()}`;
    await botSide.upsertJobScheduler(
      `ann-${id}`,
      { pattern: '0 0 1 1 *' },
      { name: 'announcement-run', data: { announcementId: id } },
    );
    expect(await botSide.getJobScheduler(`ann-${id}`)).toBeTruthy();

    await cancelAnnouncementJob(redis, id, '0 0 1 1 *');

    expect(await botSide.getJobScheduler(`ann-${id}`)).toBeFalsy();
  });

  it('removes the delayed one-off job the bot created for the announcement', async () => {
    const id = `test-${randomUUID()}`;
    await botSide.add(
      'announcement-run',
      { announcementId: id },
      { jobId: `ann-${id}`, delay: 24 * 60 * 60 * 1000 },
    );
    expect(await botSide.getJob(`ann-${id}`)).toBeTruthy();

    await cancelAnnouncementJob(redis, id, null);

    expect(await botSide.getJob(`ann-${id}`)).toBeFalsy();
  });
});
