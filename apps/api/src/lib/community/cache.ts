import type { FastifyBaseLogger } from 'fastify';
import type Redis from 'ioredis';
import { withTimeout } from './queue';

const CACHE_CLEAR_TIMEOUT_MS = 2000;

/**
 * Drops a cached copy the bot reads, once the change behind it has committed. Never throws and never waits long:
 * the change is already saved, and an error here would make the dashboard report it as failed. If the clear
 * doesn't go through, a new tag or a changed trigger can take until the copy expires (5 minutes) to apply.
 */
export async function clearCacheAfterSave(redis: Redis, key: string, log: FastifyBaseLogger): Promise<void> {
  let err: unknown = new Error(`No answer from Redis within ${CACHE_CLEAR_TIMEOUT_MS}ms.`);
  const clearing = redis.del(key).catch((reason: unknown) => {
    err = reason;
    throw reason;
  });
  if ((await withTimeout(clearing, CACHE_CLEAR_TIMEOUT_MS)) === undefined) {
    log.warn({ err, key }, 'community: change saved, but clearing the cached copy failed or timed out');
  }
}
