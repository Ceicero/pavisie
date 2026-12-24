const ENQUEUE_TIMEOUT_MS = 5000;

/** Rejects if `enqueue` hasn't settled in time: the shared Redis client retries forever, so an outage never rejects by itself. */
export async function withEnqueueTimeout(enqueue: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out adding the job to the queue.')), ENQUEUE_TIMEOUT_MS);
  });
  try {
    await Promise.race([enqueue, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
