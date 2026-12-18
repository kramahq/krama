import { RESCUE_FEATURE, checkRescueMessage, type RescuePoll } from '@kramahq/runner-protocol';
import { describe, expect, it } from 'vitest';

import { RescueDesk, type RescueResponse, type RescueStatus } from '../src/index.js';
import { harness, identity, RUNNER_ID } from './harness.js';

/**
 * The rescue channel (feature `rescue`) on a virtual clock: a runner whose WebSocket is blocked polls the control plane's
 * desk over a fake HTTP poll, acts on one directive, and gets back onto the WebSocket when the block is removed.
 */
function rescueHarness(o: { serverFeatures?: string[]; holdMs?: number; keepMs?: number } = {}) {
  const polls: RescuePoll[] = [];
  const statuses: RescueStatus[] = [];
  const updates: string[] = [];
  const ref: { desk?: RescueDesk } = {};
  let answerWith: ((poll: RescuePoll) => RescueResponse | undefined) | undefined;
  const h = harness({
    server: { features: o.serverFeatures ?? [RESCUE_FEATURE] },
    runner: {
      rescue: {
        // What an HTTPS poller does: the body crosses as JSON, the answer comes back as JSON.
        poll: async (poll, { signal }) => {
          polls.push(poll);
          const now = answerWith?.(poll);
          if (now) return now;
          const r = await ref.desk!.poll(identity, JSON.parse(JSON.stringify(poll)), signal);
          return { status: r.status, body: JSON.parse(JSON.stringify(r.body)) };
        },
        classify: () => 'ws_refused',
        home: 'wss://krama.example/api/v1/runners/connect',
        onUpdate: (v) => updates.push(v),
        ...(o.keepMs ? { keepMs: o.keepMs } : {}),
      },
    },
  });
  const desk = (ref.desk = new RescueDesk({
    clock: h.clock,
    holdMs: o.holdMs ?? 50_000,
    now: () => new Date(1_800_000_000_000 + h.clock.now()).toISOString(),
  }));
  h.server.on('session', ({ session }) => desk.connected(session.runnerId));
  h.runner.on('rescue', (s) => statuses.push(s));
  return {
    ...h,
    desk,
    /** Starts the runner and lets the handshake happen. */
    async up() {
      const started = h.runner.start();
      await h.clock.flush();
      return started;
    },
    polls,
    statuses,
    updates,
    answer(fn: typeof answerWith) {
      answerWith = fn;
    },
  };
}

describe('rescue channel, runner side', () => {
  it('offers the feature in hello when it has a rescue channel', async () => {
    const h = rescueHarness();
    const s = await h.up();
    expect(s.features).toContain(RESCUE_FEATURE);
    expect(h.serverSession().hello.features).toContain(RESCUE_FEATURE);
    h.runner.close();
  });

  it('polls after three failed attempts, is listed as in rescue, and is back on the WebSocket when told', async () => {
    const h = rescueHarness();
    h.setOffline(true);
    void h.runner.start().catch(() => undefined);
    await h.clock.advance(200);
    expect(h.polls[0]).toMatchObject({ reason: 'ws_refused', attempts: 3, runnerVersion: '0.0.1' });
    expect(h.polls[0]!.sessionId).toBeUndefined();
    expect(checkRescueMessage('poll', h.polls[0]).ok).toBe(true);
    expect(h.runner.rescue.active).toBe(true);
    expect(h.desk.entry(RUNNER_ID)).toMatchObject({ reason: 'ws_refused', held: true });

    // The block is lifted; the control plane has work and says "connect now".
    h.setOffline(false);
    expect(h.desk.nudge(RUNNER_ID)).toBe(true);
    await h.clock.advance(1);
    expect(h.runner.state).toBe('connected');
    expect(h.runner.rescue.active).toBe(false);
    expect(h.desk.entry(RUNNER_ID)).toBeUndefined();
    expect(h.statuses.at(-1)).toEqual({ active: false });
    h.runner.close();
  });

  it('keeps trying the WebSocket on its own while a poll is held, and the block lifting is enough', async () => {
    const h = rescueHarness();
    h.setOffline(true);
    void h.runner.start().catch(() => undefined);
    await h.clock.advance(500);
    expect(h.polls).toHaveLength(1);
    h.setOffline(false);
    // No directive: the runner's own backoff (at most 200 ms here) finds the WebSocket open again.
    await h.clock.advance(250);
    expect(h.runner.state).toBe('connected');
    expect(h.desk.list()).toEqual([]);
    h.runner.close();
  });

  it('names the session it would resume, and counts a connection that does not stay up as a failure', async () => {
    const h = rescueHarness({ keepMs: 30_000 });
    await h.up();
    const id = h.runner.session!.id;
    h.setOffline(true);
    h.cut();
    await h.clock.advance(500);
    expect(h.polls[0]).toMatchObject({ sessionId: id, lastReceivedSeq: 0, attempts: 3 });
    h.runner.close();
  });

  it('a connection that stayed up long enough starts the count again', async () => {
    const h = rescueHarness({ keepMs: 1000 });
    await h.up();
    await h.clock.advance(5000);
    h.setOffline(true);
    h.cut();
    await h.clock.advance(30);
    // One drop after a good connection and one refused attempt: not yet in rescue.
    expect(h.polls).toHaveLength(0);
    h.runner.close();
  });

  it('a session whose WebSocket is cut over and over goes to the rescue channel with ws_closed', async () => {
    const h = rescueHarness({ keepMs: 30_000 });
    await h.up();
    for (let i = 0; i < 3; i++) {
      h.cut();
      await h.clock.advance(300);
    }
    expect(h.polls[0]).toMatchObject({ reason: 'ws_closed', attempts: 3 });
    h.runner.close();
  });

  it('does not poll a control plane that did not turn the feature on', async () => {
    const h = rescueHarness({ serverFeatures: [] });
    await h.up();
    h.setOffline(true);
    h.cut();
    await h.clock.advance(10_000);
    expect(h.polls).toEqual([]);
    h.runner.close();
  });

  it('stops polling a control plane without a rescue address (404), and still reconnects', async () => {
    const h = rescueHarness();
    h.answer(() => ({ status: 404 }));
    h.setOffline(true);
    void h.runner.start().catch(() => undefined);
    await h.clock.advance(10_000);
    expect(h.polls).toHaveLength(1);
    expect(h.runner.rescue).toEqual({ active: false, unsupported: true });
    h.setOffline(false);
    await h.clock.advance(300);
    expect(h.runner.state).toBe('connected');
    h.runner.close();
  });

  it('update: hands the version to the runner’s own update flow, and keeps going', async () => {
    const h = rescueHarness();
    let n = 0;
    h.answer(() =>
      n++ === 0
        ? { status: 200, body: { directive: { do: 'update', version: '1.5.0' } } }
        : undefined,
    );
    h.setOffline(true);
    void h.runner.start().catch(() => undefined);
    await h.clock.advance(3000);
    expect(h.updates).toEqual(['1.5.0']);
    expect(h.polls.length).toBeGreaterThanOrEqual(2);
    h.runner.close();
  });

  it('stop: the link stops for good with the reason', async () => {
    const h = rescueHarness();
    h.answer(() => ({
      status: 200,
      body: { directive: { do: 'stop', reason: 'revoked', message: 'removed' } },
    }));
    h.setOffline(true);
    const started = h.runner.start();
    await h.clock.advance(500);
    await expect(started).rejects.toMatchObject({ code: 'revoked' });
    expect(h.runner.state).toBe('stopped');
    const n = h.polls.length;
    await h.clock.advance(60_000);
    expect(h.polls).toHaveLength(n);
  });

  it('an answer that is not a directive is not acted on, and the poll backs off', async () => {
    const h = rescueHarness();
    h.answer(() => ({
      status: 200,
      body: { directive: { do: 'retry', afterMs: 0 }, frames: [{ t: 'req', seq: 1 }] },
    }));
    h.setOffline(true);
    void h.runner.start().catch(() => undefined);
    await h.clock.advance(5000);
    expect(h.statuses.some((s) => s.refused)).toBe(true);
    // 1 s, 2 s: a handful of polls in five seconds, not a tight loop.
    expect(h.polls.length).toBeLessThanOrEqual(4);
    h.runner.close();
  });

  it('a control plane that answers at once every time is not polled in a tight loop', async () => {
    const h = rescueHarness();
    h.answer(() => ({ status: 200, body: { directive: { do: 'none' } } }));
    h.setOffline(true);
    void h.runner.start().catch(() => undefined);
    await h.clock.advance(60_000);
    expect(h.polls.length).toBeLessThan(10);
    h.runner.close();
  });
});

describe('rescue desk, control plane side', () => {
  const desk = () => {
    let t = 0;
    const clock = {
      now: () => t,
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (h: unknown) => clearTimeout(h as never),
    };
    return {
      d: new RescueDesk({ clock, holdMs: 20, forgetAfterMs: 1000 }),
      at: (n: number) => (t = n),
    };
  };

  it('refuses a poll that carries a frame, an address or a credential, and records nothing', async () => {
    const { d } = desk();
    for (const extra of [
      { frame: { t: 'req', seq: 1 } },
      { host: '10.0.0.1', port: 22 },
      { authorization: 'DPoP x' },
    ]) {
      const r = await d.poll(identity, { reason: 'ws_refused', attempts: 3, ...extra });
      expect(r.status).toBe(400);
    }
    expect(d.list()).toEqual([]);
  });

  it('a newer poll of the same runner answers the older one with none', async () => {
    const { d } = desk();
    const first = d.poll(identity, { reason: 'ws_refused', attempts: 3 });
    const second = d.poll(identity, { reason: 'ws_refused', attempts: 4 });
    expect((await first).body).toMatchObject({ directive: { do: 'none' } });
    expect(d.nudge(RUNNER_ID, { do: 'wait', afterMs: 1000 })).toBe(true);
    expect((await second).body).toMatchObject({ directive: { do: 'wait', afterMs: 1000 } });
  });

  it('answers at once when the application decides, and forgets a runner that stopped polling', async () => {
    let t = 0;
    const clock = {
      now: () => t,
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (h: unknown) => clearTimeout(h as never),
    };
    const d = new RescueDesk({
      clock,
      holdMs: 20,
      forgetAfterMs: 1000,
      decide: (_who, poll) =>
        poll.runnerVersion === '0.1.0' ? { do: 'update', version: '1.5.0' } : undefined,
    });
    const r = await d.poll(identity, { reason: 'ws_refused', attempts: 3, runnerVersion: '0.1.0' });
    expect(r.body).toMatchObject({ directive: { do: 'update', version: '1.5.0' } });
    expect(d.entry(RUNNER_ID)).toMatchObject({ runnerVersion: '0.1.0', polls: 1 });
    t = 5000;
    expect(d.entry(RUNNER_ID)).toBeUndefined();
  });

  it('a request that went away ends its hold', async () => {
    const { d } = desk();
    const ctl = new AbortController();
    const p = d.poll(identity, { reason: 'ws_timeout', attempts: 3 }, ctl.signal);
    ctl.abort();
    expect((await p).body).toMatchObject({ directive: { do: 'none' } });
    expect(d.nudge(RUNNER_ID)).toBe(false);
  });
});
