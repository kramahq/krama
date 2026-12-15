import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '@kramahq/engine';
import { createTicker, RetryLater, type TickerOptions } from '../src/index.js';
import { MemoryJobQueue } from './memory-queue.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');

function setup(overrides: Partial<TickerOptions> = {}) {
  const jobs = new MemoryJobQueue();
  let now = T0.getTime();
  const clock = { now: () => new Date(now) };
  const advance = (ms: number) => {
    now += ms;
  };
  const onError = vi.fn();
  const handler = vi.fn(async (job: Job) => void job);
  const ticker = createTicker({ jobs, clock, handlers: { work: handler }, onError, ...overrides });
  const add = (kind = 'work', dueAt = T0.toISOString()) =>
    jobs.enqueue({ kind, dueAt, payload: {} });
  return { jobs, clock, advance, onError, handler, ticker, add };
}

describe('ticker.tick', () => {
  it('runs due jobs and completes them', async () => {
    const { jobs, handler, ticker, add } = setup();
    const job = await add();
    expect(await ticker.tick()).toBe(1);
    expect(handler).toHaveBeenCalledTimes(1);
    expect((await jobs.get(job.id))?.status).toBe('done');
  });

  it('skips a claimed job whose lease ran out while earlier jobs in the same look were handled', async () => {
    const s = setup({ leaseMs: 60_000 });
    const first = await s.add();
    const second = await s.add();
    s.handler.mockImplementationOnce(async () => s.advance(61_000));
    expect(await s.ticker.tick()).toBe(1);
    expect(s.handler).toHaveBeenCalledTimes(1);
    expect((await s.jobs.get(first.id))?.status).toBe('done');
    expect((await s.jobs.get(second.id))?.status).toBe('claimed');
    // The lapsed claim is taken again on the next look.
    expect(await s.ticker.tick()).toBe(1);
    expect((await s.jobs.get(second.id))?.status).toBe('done');
  });

  it('leaves jobs that are not yet due', async () => {
    const { jobs, handler, ticker, add } = setup();
    const job = await add('work', '2026-01-01T01:00:00.000Z');
    expect(await ticker.tick()).toBe(0);
    expect(handler).not.toHaveBeenCalled();
    expect((await jobs.get(job.id))?.status).toBe('pending');
  });

  it('puts a RetryLater job back for its time and never gives it up', async () => {
    const at = new Date('2026-01-01T00:10:00.000Z');
    const { jobs, onError, advance, handler, ticker, add } = setup({ maxAttempts: 1 });
    handler.mockRejectedValue(new RetryLater('not yet', at));
    const job = await add();
    await ticker.tick();
    advance(10 * 60_000);
    await ticker.tick();
    advance(10 * 60_000);
    await ticker.tick();
    const stored = await jobs.get(job.id);
    expect(stored?.status).toBe('pending');
    expect(stored?.lastError).toBe('not yet');
    expect(stored?.dueAt).toBe(at.toISOString());
    expect(stored?.attempts).toBeGreaterThan(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('retries with backoff, then gives up at maxAttempts', async () => {
    const { jobs, onError, advance, handler, ticker, add } = setup({
      maxAttempts: 3,
      backoffMs: (attempt) => attempt * 1000,
    });
    handler.mockRejectedValue(new Error('boom'));
    const job = await add();

    await ticker.tick();
    let stored = await jobs.get(job.id);
    expect(stored?.status).toBe('pending');
    expect(stored?.dueAt).toBe(new Date(T0.getTime() + 1000).toISOString());
    expect(onError).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: job.id }),
      expect.any(Error),
      false,
    );

    // Not due again until the backoff has passed.
    expect(await ticker.tick()).toBe(0);
    advance(1000);
    await ticker.tick();
    stored = await jobs.get(job.id);
    expect(stored?.dueAt).toBe(new Date(T0.getTime() + 1000 + 2000).toISOString());

    advance(2000);
    await ticker.tick();
    stored = await jobs.get(job.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.lastError).toBe('boom');
    expect(onError).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenLastCalledWith(expect.anything(), expect.any(Error), true);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('fails a job with no handler and reports it as given up', async () => {
    const { jobs, onError, ticker, add } = setup();
    const job = await add('mystery');
    await ticker.tick();
    const stored = await jobs.get(job.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.lastError).toBe('No handler for job kind "mystery"');
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'mystery' }),
      expect.any(Error),
      true,
    );
  });

  it('does not treat inherited object keys as handlers', async () => {
    const { jobs, ticker, add } = setup();
    const job = await add('toString');
    await ticker.tick();
    expect((await jobs.get(job.id))?.status).toBe('failed');
  });

  it('keeps going when onError throws', async () => {
    const { jobs, handler, ticker, add, onError } = setup();
    onError.mockImplementation(() => {
      throw new Error('reporter broke');
    });
    handler.mockRejectedValueOnce(new Error('first'));
    const a = await add();
    const b = await add();
    await expect(ticker.tick()).resolves.toBe(2);
    expect((await jobs.get(a.id))?.status).toBe('pending');
    expect((await jobs.get(b.id))?.status).toBe('done');
  });

  it('truncates stored error messages to 500 characters', async () => {
    const { jobs, handler, ticker, add } = setup({ maxAttempts: 1 });
    handler.mockRejectedValue(new Error('x'.repeat(2000)));
    const job = await add();
    await ticker.tick();
    expect((await jobs.get(job.id))?.lastError).toHaveLength(500);
  });

  it('claims a job again after its lease lapses', async () => {
    const { jobs, advance, handler, ticker, add } = setup({ leaseMs: 1000 });
    const job = await add();
    // Another server claimed it and died.
    await jobs.claimDue(T0, 10, 1000);
    expect(await ticker.tick()).toBe(0);
    advance(1000);
    expect(await ticker.tick()).toBe(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ id: job.id, attempts: 2 }));
    expect((await jobs.get(job.id))?.status).toBe('done');
  });

  it('passes batch and leaseMs to claimDue', async () => {
    const { jobs, ticker } = setup({ batch: 7, leaseMs: 1234 });
    const spy = vi.spyOn(jobs, 'claimDue');
    await ticker.tick();
    expect(spy).toHaveBeenCalledWith(T0, 7, 1234);
  });

  it('rejects when the queue itself fails', async () => {
    const { jobs, ticker } = setup();
    vi.spyOn(jobs, 'claimDue').mockRejectedValue(new Error('db down'));
    await expect(ticker.tick()).rejects.toThrow('db down');
  });
});

describe('ticker start/stop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('looks every intervalMs and stops cleanly', async () => {
    const { jobs, ticker } = setup({ intervalMs: 1000 });
    const spy = vi.spyOn(jobs, 'claimDue');
    ticker.start();
    ticker.start();
    expect(spy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(spy).toHaveBeenCalledTimes(3);
    await ticker.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(spy).toHaveBeenCalledTimes(3);
    await ticker.stop();
  });

  it('never overlaps looks, and stop waits for the look in progress', async () => {
    const { jobs, handler, ticker, add } = setup({ intervalMs: 100 });
    let release!: () => void;
    let active = 0;
    let maxActive = 0;
    handler.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => (release = resolve));
      active -= 1;
    });
    const job = await add();
    const spy = vi.spyOn(jobs, 'claimDue');
    ticker.start();
    await vi.advanceTimersByTimeAsync(1000);
    // The first look is stuck in the handler, so no second look has begun.
    expect(spy).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = ticker.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
    expect(maxActive).toBe(1);
    expect((await jobs.get(job.id))?.status).toBe('done');
    await vi.advanceTimersByTimeAsync(1000);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('survives a queue error in the timer path', async () => {
    const { jobs, ticker } = setup({ intervalMs: 100 });
    const spy = vi.spyOn(jobs, 'claimDue').mockRejectedValueOnce(new Error('db down'));
    ticker.start();
    await vi.advanceTimersByTimeAsync(350);
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
    await ticker.stop();
  });

  it('unrefs its timer', async () => {
    const { ticker } = setup();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    ticker.start();
    const handle = spy.mock.results[0]?.value as { hasRef(): boolean };
    expect(handle.hasRef()).toBe(false);
    await ticker.stop();
    spy.mockRestore();
  });
});
