/** Longest a caller waits for the ones ahead of it. After that it runs anyway, so one stalled write can't hold up a guild. */
export const MAX_TURN_WAIT_MS = 5_000;

/** The last queued caller for each key; an entry is removed once nobody is waiting behind it. */
const tails = new Map<string, Promise<void>>();

async function waitAtMost(ahead: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([ahead, timeout]);
  clearTimeout(timer);
}

/**
 * Runs `run` after the earlier callers with the same `key` have settled, whether they succeeded or failed.
 *
 * This only orders callers within one process, and only for up to MAX_TURN_WAIT_MS. It keeps callers from
 * competing for the same number; it is not a lock, so correctness must still come from the database.
 */
export function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const ahead = tails.get(key);
  const result = (ahead ? waitAtMost(ahead, MAX_TURN_WAIT_MS) : Promise.resolve()).then(run);
  const tail: Promise<void> = result
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
  tails.set(key, tail);
  return result;
}
