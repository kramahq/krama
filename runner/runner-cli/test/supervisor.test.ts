import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { supervise, type ChildLike } from '../src/supervisor.js';

const child = (exit: () => { code: number | null }, delayMs = 0): ChildLike => {
  const e = new EventEmitter();
  setTimeout(() => e.emit('exit', exit().code, null), delayMs);
  return Object.assign(e, { kill: () => e.emit('exit', 0, 'SIGTERM') }) as unknown as ChildLike;
};

describe('the supervisor', () => {
  it('starts the runner again with a growing wait when it exits unexpectedly, and stops when it exits cleanly', async () => {
    const codes = [1, 137, 0];
    const waits: number[] = [];
    let t = 0;
    const result = await supervise({
      start: () => child(() => ({ code: codes.shift()! })),
      signal: new AbortController().signal,
      sleep: async (ms) => void waits.push(ms),
      now: () => (t += 10),
      log: () => undefined,
    });
    expect(result).toBe(0);
    expect(waits).toEqual([1000, 2000]);
  });

  it('does not restart a runner that must be attached again', async () => {
    let starts = 0;
    const result = await supervise({
      start: () => (starts++, child(() => ({ code: 10 }))),
      signal: new AbortController().signal,
      sleep: async () => undefined,
      now: () => 0,
      log: () => undefined,
    });
    expect(result).toBe(10);
    expect(starts).toBe(1);
  });

  it('starts the wait over after a healthy run, and caps it', async () => {
    const waits: number[] = [];
    let now = 0;
    const codes = [1, 1, 1, 1, 1, 0];
    await supervise({
      start: () => {
        // The fourth child runs for two minutes before it fails.
        if (codes.length === 3) now += 120_000;
        return child(() => ({ code: codes.shift()! }));
      },
      signal: new AbortController().signal,
      sleep: async (ms) => void waits.push(ms),
      now: () => now,
      log: () => undefined,
      maxDelayMs: 3000,
    });
    expect(waits).toEqual([1000, 2000, 3000, 1000, 2000]);
  });

  it('stops its child and returns when told to stop', async () => {
    const ac = new AbortController();
    const result = supervise({
      start: () => child(() => ({ code: 0 }), 10_000),
      signal: ac.signal,
      sleep: async () => undefined,
      now: () => 0,
      log: () => undefined,
    });
    ac.abort();
    expect(await result).toBe(0);
  });
});
