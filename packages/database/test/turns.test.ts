import { afterEach, describe, expect, it, vi } from 'vitest';
import { inTurn, MAX_TURN_WAIT_MS } from '../src/turns';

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
    const stalled = inTurn('guild-1', () => new Promise<never>(() => {}));
    void stalled;
    await expect(inTurn('guild-2', async () => 'done')).resolves.toBe('done');
  });

  it('stops waiting for a stalled call after the limit, however many are queued', async () => {
    vi.useFakeTimers();
    void inTurn('stalled', () => new Promise<never>(() => {}));
    const ran: string[] = [];
    const waiting = ['b', 'c'].map((name) => inTurn('stalled', async () => void ran.push(name)));

    await vi.advanceTimersByTimeAsync(MAX_TURN_WAIT_MS - 1);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(waiting);
    expect(ran.sort()).toEqual(['b', 'c']);
  });
});
