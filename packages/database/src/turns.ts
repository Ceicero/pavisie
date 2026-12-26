/**
 * How long a queue may go without any call finishing before those waiting stop waiting and run anyway, so one
 * stalled write can't hold up a guild for good. It is not a limit on the total wait: a long queue that is still
 * moving keeps its order.
 */
export const MAX_STALL_MS = 5_000;

interface Queue {
  /** Settles when the last queued call has settled. */
  tail: Promise<void>;
  /** When a call in this queue last settled, or when the queue started. */
  progressAt: number;
}

/** One queue per key; removed once its last call settles. */
const queues = new Map<string, Queue>();

async function waitForTurn(queue: Queue, ahead: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const stalled = new Promise<void>((resolve) => {
    const check = () => {
      const remaining = queue.progressAt + MAX_STALL_MS - Date.now();
      if (remaining <= 0) resolve();
      else timer = setTimeout(check, remaining);
    };
    check();
  });
  await Promise.race([ahead, stalled]);
  clearTimeout(timer);
}

/**
 * Runs `run` after the earlier callers with the same `key` have settled, whether they succeeded or failed.
 *
 * This only orders callers within one process, and gives up on a queue that stalls (see MAX_STALL_MS). It keeps
 * callers from competing for the same number; it is not a lock, so correctness must still come from the database.
 */
export function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = queues.get(key);
  const queue: Queue = existing ?? { tail: Promise.resolve(), progressAt: Date.now() };
  if (!existing) queues.set(key, queue);

  const result = (existing ? waitForTurn(queue, queue.tail) : Promise.resolve()).then(run);
  const settled = () => {
    queue.progressAt = Date.now();
    if (queue.tail === tail) queues.delete(key);
  };
  const tail: Promise<void> = result.then(settled, settled);
  queue.tail = tail;
  return result;
}
