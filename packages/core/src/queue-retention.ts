/**
 * Default BullMQ job retention for every queue Pavisie creates (the bot's per-plugin `<pluginId>.<jobName>`
 * queues and the API's shared queues).
 *
 * BullMQ keeps completed and failed jobs in Redis forever unless a job says otherwise, and several repeatable
 * jobs run every minute (or every 15 seconds), so without a default those hashes accumulate without bound. These
 * defaults are passed as the queue's `defaultJobOptions`, which BullMQ merges under each job's own options on
 * `queue.add()` and into the stored template on `queue.upsertJobScheduler()`. A call site that sets its own
 * `removeOnComplete`/`removeOnFail` keeps that setting.
 *
 * Retention is capped by both age and count; BullMQ removes a job once either limit is exceeded. Failed jobs are
 * kept longer than completed ones so there is time to inspect them.
 *
 * Note: once a completed job is removed, adding another job with the same `jobId` is no longer a no-op. Call
 * sites that depend on `jobId` dedupe after a job has run must not rely on retention for it.
 */
export const QUEUE_JOB_RETENTION = {
  removeOnComplete: { age: 60 * 60 * 24, count: 1000 },
  removeOnFail: { age: 60 * 60 * 24 * 7, count: 5000 },
} as const;
