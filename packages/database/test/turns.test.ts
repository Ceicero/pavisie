import { afterEach, describe, expect, it, vi } from 'vitest';
import { inTurn, MAX_STALL_MS } from '../src/turns';

afterEach(() => vi.useRealTimers());

describe('inTurn', () => {
  it('runs calls with the same key one at a time, in order, even after one fails', async () => {
    const log: string[] = [];
    const call = (name: string, fails = false) =>
      inTurn('same', async () => {
        log.push(`${name} start`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        log.push(`${name} end`);
        if (fails) throw new Error(`${name} failed`);
        return name;
      });

    const results = await Promise.allSettled([call('a'), call('b', true), call('c')]);

    expect(log).toEqual(['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });

  it('does not make different keys wait for each other', async () => {
    vi.useFakeTimers(); // so guild-2 can't get through by waiting out the stall limit
    void inTurn('guild-1', () => new Promise<never>(() => {}));
    await expect(inTurn('guild-2', async () => 'done')).resolves.toBe('done');
  });

  it('stops waiting once the queue has stalled for the limit, however many are queued', async () => {
    vi.useFakeTimers();
    void inTurn('stalled', () => new Promise<never>(() => {}));
    const ran: string[] = [];
    const waiting = ['b', 'c'].map((name) => inTurn('stalled', async () => void ran.push(name)));

    await vi.advanceTimersByTimeAsync(MAX_STALL_MS - 1);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(waiting);
    expect(ran.sort()).toEqual(['b', 'c']);
  });

  it('keeps the order of a queue that is slow but moving, even past the stall limit', async () => {
    vi.useFakeTimers();
    let running = 0;
    let mostAtOnce = 0;
    const calls = Array.from({ length: 10 }, () =>
      inTurn('slow', async () => {
        mostAtOnce = Math.max(mostAtOnce, ++running);
        await new Promise((resolve) => setTimeout(resolve, MAX_STALL_MS - 1_000));
        running--;
      }),
    );

    await vi.advanceTimersByTimeAsync(MAX_STALL_MS * 10);
    await Promise.all(calls);
    expect(mostAtOnce).toBe(1);
  });
});
