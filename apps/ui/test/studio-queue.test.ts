import type { StudioChange, StudioChangeResult } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangeQueue, isRetryable } from '@/api/studio';

const KEY = 'krama.studio.queue.local.demo';
const result = (n: number) =>
  ({ document: { n }, diff: {}, exact: true }) as unknown as StudioChangeResult;
const describe1 = (d: string): StudioChange => ({ op: 'describe', description: d });

/** A server that answers when told to, and records what it was sent. */
function server() {
  const calls: StudioChange[][] = [];
  const pending: { resolve: (r: StudioChangeResult) => void; reject: (e: unknown) => void }[] = [];
  const post = vi.fn((changes: StudioChange[]) => {
    calls.push(changes);
    return new Promise<StudioChangeResult>((resolve, reject) => pending.push({ resolve, reject }));
  });
  const answer = async (how: StudioChangeResult | Error) => {
    const p = pending.shift()!;
    if (how instanceof Error) p.reject(how);
    else p.resolve(how);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { calls, post, answer };
}

const handlers = () => ({ saved: vi.fn(), refused: vi.fn() });

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());

describe('the change queue', () => {
  it('sends one entry at a time, in order', async () => {
    const s = server();
    const q = new ChangeQueue(KEY, s.post);
    const h = handlers();
    q.attach(h);
    const a = q.send(describe1('one'));
    const b = q.send([describe1('two'), describe1('three')]);
    expect(s.calls).toHaveLength(1);
    expect(q.getSnapshot()).toMatchObject({ state: 'saving', pending: 2 });
    await s.answer(result(1));
    expect(await a).toEqual(result(1));
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1]).toHaveLength(2);
    await s.answer(result(2));
    expect(await b).toEqual(result(2));
    expect(h.saved).toHaveBeenCalledTimes(2);
    expect(q.getSnapshot()).toMatchObject({ state: 'saved', pending: 0 });
    expect(q.getSnapshot().lastSavedAt).toBeTypeOf('number');
  });

  it('replaces a queued entry with the same key, and both callers get its answer', async () => {
    const s = server();
    const q = new ChangeQueue(KEY, s.post);
    q.attach(handlers());
    void q.send(describe1('first'));
    const t1 = q.send(describe1('ty'), { key: 'desc' });
    const t2 = q.send(describe1('typ'), { key: 'desc' });
    const t3 = q.send(describe1('typed'), { key: 'desc' });
    expect(q.getSnapshot().pending).toBe(2);
    expect(q.getSnapshot().keys).toEqual(['desc']);
    await s.answer(result(1));
    expect(s.calls[1]).toEqual([describe1('typed')]);
    await s.answer(result(2));
    expect(await t1).toEqual(result(2));
    expect(await t2).toEqual(result(2));
    expect(await t3).toEqual(result(2));
    expect(s.calls).toHaveLength(2);
  });

  it('does not replace an entry that is already on its way', async () => {
    const s = server();
    const q = new ChangeQueue(KEY, s.post);
    q.attach(handlers());
    void q.send(describe1('a'), { key: 'k' });
    void q.send(describe1('b'), { key: 'k' });
    expect(s.calls[0]).toEqual([describe1('a')]);
    await s.answer(result(1));
    expect(s.calls[1]).toEqual([describe1('b')]);
  });

  it('keeps the queue in storage, and a new page sends what it found first', async () => {
    const s = server();
    const q = new ChangeQueue(KEY, s.post);
    // Nobody attached yet: nothing is sent, everything is stored.
    void q.send(describe1('kept'));
    void q.send(describe1('also kept'), { key: 'x' });
    expect(s.calls).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(KEY)!)).toHaveLength(2);

    // The tab was closed: another page opens the same pack.
    const s2 = server();
    const q2 = new ChangeQueue(KEY, s2.post);
    expect(q2.getSnapshot()).toMatchObject({ pending: 2, restored: true, keys: ['x'] });
    q2.attach(handlers());
    expect(s2.calls[0]).toEqual([describe1('kept')]);
    await s2.answer(result(1));
    await s2.answer(result(2));
    expect(s2.calls[1]).toEqual([describe1('also kept')]);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(q2.getSnapshot()).toMatchObject({ pending: 0, restored: false, state: 'saved' });
  });

  it('waits and tries again while offline, with a growing wait, and at once when asked', async () => {
    const s = server();
    const q = new ChangeQueue(KEY, s.post);
    q.attach(handlers());
    const p = q.send(describe1('x'));
    await s.answer(new ApiError('Cannot reach the Krama server', 0));
    expect(q.getSnapshot().state).toBe('offline');
    expect(s.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(s.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.calls).toHaveLength(2);
    await s.answer(new ApiError('Bad gateway', 502));
    await vi.advanceTimersByTimeAsync(1999);
    expect(s.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.calls).toHaveLength(3);
    await s.answer(new TypeError('Failed to fetch'));
    // The network came back: no need to wait the five seconds.
    q.retryNow();
    expect(s.calls).toHaveLength(4);
    expect(JSON.parse(localStorage.getItem(KEY)!)).toHaveLength(1);
    await s.answer(result(9));
    expect(await p).toEqual(result(9));
    expect(q.getSnapshot().state).toBe('saved');
  });

  it('drops a refused change, reports it, and goes on with the next', async () => {
    const s = server();
    const q = new ChangeQueue(KEY, s.post);
    const h = handlers();
    q.attach(h);
    const refused = q.send(describe1('bad'));
    const next = q.send(describe1('good'));
    const caught = refused.catch((e: unknown) => e);
    await s.answer(new ApiError('An agent with this id is already in the team', 422));
    expect(await caught).toBeInstanceOf(ApiError);
    // The caller awaited the promise, so it shows the error itself.
    expect(h.refused).toHaveBeenCalledWith(expect.any(ApiError), true);
    expect(q.getSnapshot().state).toBe('saving');
    expect(s.calls[1]).toEqual([describe1('good')]);
    await s.answer(result(2));
    await next;
    expect(q.getSnapshot()).toMatchObject({ state: 'saved', error: undefined });
  });

  it('says a change was refused until the next save, and lets the queue report it when nobody waits', async () => {
    const s = server();
    const q = new ChangeQueue(KEY, s.post);
    const h = handlers();
    q.attach(h);
    void q.send(describe1('bad'));
    await s.answer(new ApiError('Refused', 409));
    expect(h.refused).toHaveBeenCalledWith(expect.any(ApiError), false);
    expect(q.getSnapshot()).toMatchObject({ state: 'refused', error: 'Refused', pending: 0 });
    expect(localStorage.getItem(KEY)).toBeNull();
    void q.send(describe1('fine'));
    await s.answer(result(1));
    expect(q.getSnapshot()).toMatchObject({ state: 'saved', error: undefined });
  });

  it('flushes pending text fields and resolves once everything is sent', async () => {
    const s = server();
    const q = new ChangeQueue(KEY, s.post);
    q.attach(handlers());
    const field = vi.fn(() => void q.send(describe1('typed'), { key: 'f' }));
    q.registerDebounce(field);
    let done = false;
    const flushed = q.flush().then(() => (done = true));
    expect(field).toHaveBeenCalledTimes(1);
    expect(s.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await s.answer(result(1));
    await flushed;
    expect(done).toBe(true);
  });

  it('keeps what a person wrote when it is refused, until something newer is sent or it is let go', async () => {
    const s = server();
    const q = new ChangeQueue(KEY, s.post);
    q.attach(handlers());
    void q.send(describe1('one'), { key: 'd', draft: 'one' });
    await s.answer(new ApiError('Refused', 422));
    expect(q.getSnapshot().refusedDrafts.get('d')).toEqual({ draft: 'one', error: 'Refused' });
    void q.send(describe1('two'), { key: 'd', draft: 'two' });
    expect(q.getSnapshot().refusedDrafts.size).toBe(0);
    // A newer text waits already when this one is refused: only the newer one counts.
    void q.send(describe1('three'), { key: 'd', draft: 'three' });
    await s.answer(new ApiError('Refused', 422));
    expect(q.getSnapshot().refusedDrafts.size).toBe(0);
    await s.answer(new ApiError('Again', 422));
    expect(q.getSnapshot().refusedDrafts.get('d')).toEqual({ draft: 'three', error: 'Again' });
    q.forgetRefused('d');
    expect(q.getSnapshot().refusedDrafts.size).toBe(0);
  });

  it('keeps a refused text of a tab that was closed before the answer', async () => {
    const q = new ChangeQueue(KEY, server().post);
    void q.send(describe1('kept'), { key: 'd', draft: 'kept' });
    const s2 = server();
    const q2 = new ChangeQueue(KEY, s2.post);
    q2.attach(handlers());
    await s2.answer(new ApiError('Refused', 422));
    expect(q2.getSnapshot().refusedDrafts.get('d')?.draft).toBe('kept');
  });

  it('tells what to try again from what to drop', () => {
    expect(isRetryable(new ApiError('x', 0))).toBe(true);
    expect(isRetryable(new ApiError('x', 429))).toBe(true);
    expect(isRetryable(new ApiError('x', 503))).toBe(true);
    expect(isRetryable(new TypeError('Failed to fetch'))).toBe(true);
    expect(isRetryable(new ApiError('x', 400))).toBe(false);
    expect(isRetryable(new ApiError('x', 422))).toBe(false);
  });
});
