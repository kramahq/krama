import { DEFAULT_LINK_LIMITS, type LinkLimits } from '@kramahq/runner-protocol';
import { describe, expect, it } from 'vitest';

import {
  LinkServer,
  ManualClock,
  createMemoryPipe,
  type IncomingEvent,
  type ServerHandlers,
} from '../src/index.js';
import { AGENT, RUN, RUNNER_ID, capabilities, identity } from './harness.js';

/** A control plane driven by hand-written runner frames, to check what the receiving end enforces. */
async function rawRunner(
  options: {
    limits?: Partial<LinkLimits>;
    handlers?: ServerHandlers;
    heartbeat?: { intervalMs: number; timeoutMs: number };
  } = {},
) {
  const clock = new ManualClock();
  const events: IncomingEvent[] = [];
  const server = new LinkServer({
    clock,
    limits: { ...DEFAULT_LINK_LIMITS, ...options.limits },
    heartbeat: options.heartbeat ?? { intervalMs: 1000, timeoutMs: 3000 },
    handlers: { event: (_s, e) => void events.push(e), ...options.handlers },
  });
  const pipe = createMemoryPipe({ clock });
  server.accept(pipe.b, identity);
  const got: Record<string, unknown>[] = [];
  let closed = false;
  pipe.a.onMessage((t) => got.push(JSON.parse(t) as Record<string, unknown>));
  pipe.a.onClose(() => (closed = true));
  const send = (frame: Record<string, unknown>) => pipe.a.send(JSON.stringify(frame));
  send({
    t: 'hello',
    protocol: { min: 1, max: 1 },
    runner: { id: RUNNER_ID, kind: 'client', version: '0.0.1' },
    capabilities,
  });
  await clock.flush();
  expect(got[0]).toMatchObject({ t: 'welcome', session: { resume: { status: 'new' } } });
  return {
    clock,
    server,
    events,
    got,
    send,
    get closed() {
      return closed;
    },
    closeFrame: () => got.find((f) => f.t === 'close'),
  };
}

const status = (seq: number) => ({
  t: 'evt',
  seq,
  stream: 0,
  event: 'agent.status',
  data: {
    agent: {
      agentInstanceId: AGENT,
      runId: RUN,
      digest: `sha256:${'a'.repeat(64)}`,
      backend: 'a2a-codex',
      role: 'developer',
      status: 'idle',
      startedAt: '2026-12-16T09:05:00Z',
    },
    at: '2026-12-16T09:05:00Z',
  },
});

const open = (seq: number, stream: number, extra: Record<string, unknown> = {}) => ({
  t: 'http.open',
  seq,
  stream,
  requestId: `evt_0000000${stream}`,
  replay: 'idempotent',
  target: { kind: 'endpoint', endpoint: 'events' },
  binding: { runId: RUN, agentInstanceId: AGENT },
  method: 'POST',
  path: '/agent-events',
  ...extra,
});

describe('receiving end', () => {
  it('drops repeats and delivers each numbered frame once, in order, and acknowledges', async () => {
    const r = await rawRunner();
    r.send(status(1));
    r.send(status(1));
    r.send(status(2));
    r.send(status(1));
    await r.clock.advance(300);
    expect(r.events).toHaveLength(2);
    expect(r.got.filter((f) => f.t === 'ack').at(-1)).toEqual({ t: 'ack', ack: 2 });
    expect(r.closed).toBe(false);
  });

  it('closes with seq_gap when a number is skipped', async () => {
    const r = await rawRunner();
    r.send(status(1));
    r.send(status(3));
    await r.clock.flush();
    expect(r.events).toHaveLength(1);
    expect(r.closeFrame()).toMatchObject({ code: 'seq_gap' });
    expect(r.closed).toBe(true);
  });

  it('closes with invariant_violation on a stream that names an address', async () => {
    const r = await rawRunner();
    r.send(open(1, 2, { url: 'http://evil.example' }));
    await r.clock.flush();
    expect(r.closeFrame()).toMatchObject({ code: 'invariant_violation' });
    expect(r.closeFrame()!.reconnect).toBeUndefined();
  });

  it('closes with protocol_error on a frame that is not JSON or not a frame', async () => {
    const r = await rawRunner();
    r.send({ t: 'nonsense', seq: 1 });
    await r.clock.flush();
    expect(r.closeFrame()).toMatchObject({ code: 'protocol_error' });
  });

  it('closes with flow_control_violation when a sender runs past its credit', async () => {
    const r = await rawRunner({
      limits: { initialStreamCredit: 4 },
      handlers: { stream: () => undefined },
    });
    r.send(open(1, 2));
    r.send({ t: 'http.data', seq: 2, stream: 2, encoding: 'utf8', data: 'abcd' });
    r.send({ t: 'http.data', seq: 3, stream: 2, encoding: 'utf8', data: 'e' });
    await r.clock.flush();
    expect(r.closeFrame()).toMatchObject({ code: 'flow_control_violation' });
  });

  it('closes with frame_too_large and unacked_overflow at the limits', async () => {
    const big = await rawRunner({ limits: { maxFrameBytes: 200 } });
    big.send(status(1));
    await big.clock.flush();
    expect(big.closeFrame()).toMatchObject({ code: 'frame_too_large' });

    const over = await rawRunner({ limits: { maxUnackedBytes: 200 } });
    over.send(status(1));
    await over.clock.flush();
    expect(over.closeFrame()).toMatchObject({ code: 'unacked_overflow' });
  });

  it('refuses streams beyond maxOpenStreams without dispatching them', async () => {
    let served = 0;
    const r = await rawRunner({
      limits: { maxOpenStreams: 1 },
      handlers: { stream: () => void served++ },
    });
    r.send(open(1, 2, { noBody: true }));
    r.send(open(2, 4, { noBody: true }));
    await r.clock.flush();
    expect(served).toBe(1);
    expect(r.got.find((f) => f.t === 'http.abort')).toMatchObject({
      stream: 4,
      code: 'too_many_streams',
      dispatched: false,
    });
  });

  it('answers an unknown method and bad params without closing; ignores an unknown event', async () => {
    const r = await rawRunner();
    r.send({ t: 'req', seq: 1, stream: 0, id: 'a', method: 'agent.teleport', params: {} });
    r.send({ t: 'req', seq: 2, stream: 0, id: 'b', method: 'lease.renew', params: { runIds: [] } });
    r.send({ t: 'evt', seq: 3, stream: 0, event: 'agent.dreamed', data: {} });
    r.send(status(4));
    await r.clock.flush();
    const errs = r.got.filter((f) => f.t === 'err');
    expect(errs).toMatchObject([
      { id: 'a', method: 'agent.teleport', error: { code: 'method_not_found' } },
      { id: 'b', method: 'lease.renew', error: { code: 'invalid_params' } },
    ]);
    expect(r.events).toHaveLength(1);
    expect(r.closed).toBe(false);
  });

  it('never answers secret.request with values to a client runner', async () => {
    const r = await rawRunner({
      handlers: {
        request: () => ({ secrets: [{ ref: 'vault://x', secretValue: 'hunter2' }] }),
      },
    });
    r.send({
      t: 'req',
      seq: 1,
      stream: 0,
      id: 'a',
      method: 'secret.request',
      params: { runId: RUN, agentInstanceId: AGENT, refs: ['vault://x'] },
    });
    await r.clock.flush();
    expect(JSON.stringify(r.got)).not.toContain('hunter2');
    expect(r.got.find((f) => f.t === 'err')).toMatchObject({
      error: { code: 'secret_values_forbidden' },
    });
  });

  it('pings when idle, answers pings, and closes after the heartbeat timeout', async () => {
    const r = await rawRunner({ heartbeat: { intervalMs: 1000, timeoutMs: 3000 } });
    r.send({ t: 'ping', nonce: 'n1' });
    await r.clock.advance(1200);
    expect(r.got).toEqual(
      expect.arrayContaining([{ t: 'pong', nonce: 'n1' }, expect.objectContaining({ t: 'ping' })]),
    );
    expect(r.closed).toBe(false);
    await r.clock.advance(3000);
    expect(r.closeFrame()).toMatchObject({ code: 'heartbeat_timeout', reconnect: { afterMs: 0 } });
    // The session waits to be resumed.
    expect(r.server.session(RUNNER_ID)?.ended).toBe(false);
  });

  it('closes with protocol_error on an ack for a frame never sent', async () => {
    const r = await rawRunner();
    r.send({ t: 'ack', ack: 5 });
    await r.clock.flush();
    expect(r.closeFrame()).toMatchObject({ code: 'protocol_error' });
  });
});
