import type { FastifyBaseLogger } from 'fastify';
import type Redis from 'ioredis';
import { withTimeout } from './queue';

const CACHE_CLEAR_TIMEOUT_MS = 2000;

/**
 * Drops a cached copy the bot reads, once the change behind it has committed. Never throws and never waits long:
 * the change is already saved, and an error here would make the dashboard report it as failed. If the clear
 * doesn't go through, the bot keeps using the old copy until it expires (5 minutes for tags and stickies).
 */
export async function clearCacheAfterSave(redis: Redis, key: string, log: FastifyBaseLogger): Promise<void> {
  const cleared = await withTimeout(redis.del(key), CACHE_CLEAR_TIMEOUT_MS);
  if (cleared === undefined) {
    log.warn(
      { key },
      'community: saved, but could not clear the cached copy; the bot may use it until it expires',
    );
  }
}
