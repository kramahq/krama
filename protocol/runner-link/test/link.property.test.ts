import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  OutcomeUnknownError,
  ReplayRefusedError,
  StreamAbortedError,
  memoryReplayGuard,
  type FaultDecision,
  type ManualClock,
  type SessionInfo,
} from '../src/index.js';
import { AGENT, RUN, agentOpen, endpointOpen, harness } from './harness.js';

/**
 * Property tests of the link over the in-memory pipe, on a manual clock. Faults are what a real connection does: it
 * drops (everything in flight is lost) and loses nothing else, except frames without a number (ack, ping, pong), which
 * the protocol allows to be lost. Latency varies per message; order is kept within a connection.
 */

const RUNS = Number(process.env.KRAMA_PROPERTY_RUNS ?? 60);

/** What the runs exercised, so a property cannot pass by never meeting the case it is about. */
const seen = { resumes: 0, creditFrames: 0, resets: 0, uncertain: 0, certainRetries: 0 };

const UNNUMBERED = /^\{"t":"(ack|ping|pong)"/;

interface Faults {
  /** Message indices (counted over all connections) at which the connection drops. */
  dropAt: number[];
  /** Message indices at which an unnumbered frame is lost. */
  loseAt: number[];
  latencies: number[];
}

const faults = fc.record({
  dropAt: fc.uniqueArray(fc.integer({ min: 2, max: 400 }), { maxLength: 6 }),
  loseAt: fc.uniqueArray(fc.integer({ min: 0, max: 400 }), { maxLength: 40 }),
  latencies: fc.array(fc.integer({ min: 0, max: 40 }), { minLength: 1, maxLength: 16 }),
});

/**
 * Faults start once the first session is up. Before that a lost `welcome` makes the runner (which never learnt the
 * session id) say `hello` without resume, and the control plane must then start a new session: a reset, which the
 * never-resend property covers instead.
 */
function pipeFor(f: Faults) {
  let n = 0;
  let l = 0;
  const drops = new Set(f.dropAt);
  const losses = new Set(f.loseAt);
  const state = { armed: false };
  return {
    state,
    latencyMs: () => f.latencies[l++ % f.latencies.length]!,
    fault: (text: string): FaultDecision => {
      if (!state.armed) return 'deliver';
      const i = n++;
      if (drops.has(i)) return 'disconnect';
      if (losses.has(i) && UNNUMBERED.test(text)) return 'drop';
      return 'deliver';
    },
  };
}

async function runUntil(clock: ManualClock, done: () => boolean, limitMs = 120_000): Promise<void> {
  for (let t = 0; t < limitMs && !done(); t += 20) await clock.advance(20);
}

const sleep = (clock: ManualClock, ms: number) =>
  new Promise<void>((resolve) => clock.setTimeout(resolve, ms));

const chunk = fc.oneof(
  fc.string({ unit: 'binary', minLength: 1, maxLength: 80 }),
  fc.uint8Array({ minLength: 1, maxLength: 80 }),
);
const asText = (chunks: (string | Uint8Array)[]): Uint8Array =>
  Buffer.concat(
    chunks.map((c) => (typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c))),
  );

const statusEvent = (i: number) => ({
  agent: {
    agentInstanceId: AGENT as `agt_${string}`,
    runId: RUN as `run_${string}`,
    digest: `sha256:${'b'.repeat(64)}`,
    backend: 'a2a-codex',
    role: 'developer',
    status: 'busy' as const,
    startedAt: '2026-12-16T09:05:00Z',
    detail: `event ${i}`,
  },
  at: '2026-12-16T09:05:00Z',
});

describe('link properties', () => {
  it('delivers every numbered frame to the application once, in order, across drops and resumes', async () => {
    await fc.assert(
      fc.asyncProperty(
        faults,
        fc.array(chunk, { minLength: 1, maxLength: 12 }),
        fc.array(chunk, { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 0, max: 8 }),
        fc.record({
          maxChunkBytes: fc.integer({ min: 1, max: 64 }),
          initialStreamCredit: fc.integer({ min: 0, max: 200 }),
          maxUnackedFrames: fc.integer({ min: 1, max: 32 }),
        }),
        async (f, down, up, requests, events, small) => {
          const received: string[] = [];
          let downBody: Uint8Array | undefined;
          let upBody: Uint8Array | undefined;
          let opensSeen = 0;
          let listCalls = 0;
          const faulty = pipeFor(f);
          const h = harness({
            pipe: faulty,
            server: {
              limits: {
                maxFrameBytes: 64 * 1024,
                maxOpenStreams: 8,
                maxUnackedBytes: 1024 * 1024,
                ...small,
              },
              heartbeat: { intervalMs: 500, timeoutMs: 2000 },
              handlers: {
                event: (_s, e) =>
                  void received.push(e.event === 'agent.status' ? e.data.agent.detail! : ''),
                stream: (_s, s) => {
                  void (async () => {
                    upBody = await s.body.bytes();
                    await s.respond(204);
                    await s.end();
                  })().catch(() => undefined);
                },
              },
            },
            runner: {
              handlers: {
                request: (req) => {
                  if (req.method !== 'agent.list') throw new Error('unexpected');
                  listCalls++;
                  return { agents: [] };
                },
                stream: (s) => {
                  opensSeen++;
                  void (async () => {
                    downBody = await s.body.bytes();
                    await s.respond(200, [['content-type', 'application/octet-stream']]);
                    for (const c of up) await s.write(c);
                    await s.end();
                  })().catch(() => undefined);
                },
              },
            },
          });
          const sessions: SessionInfo[] = [];
          h.runner.on('session', (s) => sessions.push(s));
          void h.runner.start();
          await runUntil(h.clock, () => sessions.length > 0);
          faulty.state.armed = true;
          const server = h.serverSession();

          // Control plane to runner: one A2A send, never replayed, and control requests.
          const send = server.openStream(agentOpen('req_prop0001'));
          void (async () => {
            for (const c of down) await send.write(c);
            await send.end();
          })().catch(() => undefined);
          let echoed: Uint8Array | undefined;
          void send.response
            .then((r) => r.body.bytes())
            .then((b) => (echoed = b))
            .catch(() => undefined);
          const lists = Array.from({ length: requests }, () => server.request('agent.list', {}));
          const answered = lists.map(() => false);
          lists.forEach(
            (p, i) =>
              void p.then(
                () => (answered[i] = true),
                () => undefined,
              ),
          );

          // Runner to control plane: events and one call to an endpoint.
          for (let i = 0; i < events; i++)
            h.runner.emit('agent.status', statusEvent(i)).catch(() => undefined);
          const post = h.runner.openStream(endpointOpen('evt_prop0001'));
          void (async () => {
            for (const c of up) await post.write(c);
            await post.end();
          })().catch(() => undefined);
          let posted = false;
          void post.done.then(
            () => (posted = true),
            () => undefined,
          );

          await runUntil(
            h.clock,
            () =>
              echoed !== undefined &&
              posted &&
              answered.every(Boolean) &&
              received.length === events &&
              upBody !== undefined,
          );

          expect(sessions.map((s) => s.status).filter((s) => s !== 'resumed')).toEqual(['new']);
          seen.resumes += sessions.length - 1;
          expect(Buffer.from(downBody!)).toEqual(asText(down));
          expect(Buffer.from(echoed!)).toEqual(asText(up));
          expect(Buffer.from(upBody!)).toEqual(asText(up));
          expect(received).toEqual(Array.from({ length: events }, (_, i) => `event ${i}`));
          expect(listCalls).toBe(requests);
          expect(opensSeen).toBe(1);
          h.runner.close();
          await h.clock.flush();
        },
      ),
      { numRuns: RUNS },
    );
    expect(seen.resumes).toBeGreaterThan(0);
  }, 120_000);

  it('never sends body bytes beyond the credit, nor frames beyond the unacknowledged window', async () => {
    await fc.assert(
      fc.asyncProperty(
        faults,
        fc.array(chunk, { minLength: 1, maxLength: 16 }),
        fc.array(fc.integer({ min: 0, max: 60 }), { minLength: 1, maxLength: 8 }),
        fc.record({
          maxChunkBytes: fc.integer({ min: 1, max: 48 }),
          initialStreamCredit: fc.integer({ min: 0, max: 96 }),
          maxUnackedFrames: fc.integer({ min: 1, max: 12 }),
        }),
        async (f, body, pauses, small) => {
          const violations: string[] = [];
          // What each end ("a" runner, "b" server) has sent per stream, and the credit and acks it was given.
          const sent = { a: new Map<number, number>(), b: new Map<number, number>() };
          const credit = { a: new Map<number, number>(), b: new Map<number, number>() };
          const acked = { a: 0, b: 0 };
          const other = (x: 'a' | 'b') => (x === 'a' ? 'b' : 'a');
          const base = pipeFor(f);
          let received: Uint8Array | undefined;
          const h = harness({
            pipe: {
              ...base,
              observe: ({ type, from, text }) => {
                const frame = JSON.parse(text) as Record<string, unknown>;
                if (type === 'deliver') {
                  const to = other(from);
                  if (frame.t === 'credit') {
                    const s = frame.stream as number;
                    credit[to].set(s, (credit[to].get(s) ?? 0) + (frame.bytes as number));
                    seen.creditFrames++;
                  }
                  if (frame.t === 'ack') acked[to] = Math.max(acked[to], frame.ack as number);
                  if (frame.t === 'welcome') {
                    const r = (
                      frame.session as { resume: { status: string; lastReceivedSeq?: number } }
                    ).resume;
                    if (r.status === 'resumed') acked.a = Math.max(acked.a, r.lastReceivedSeq!);
                  }
                  if (frame.t === 'hello') {
                    const r = frame.resume as { lastReceivedSeq: number } | undefined;
                    if (r) acked.b = Math.max(acked.b, r.lastReceivedSeq);
                  }
                  return;
                }
                if (
                  typeof frame.seq === 'number' &&
                  frame.seq - acked[from] > small.maxUnackedFrames
                )
                  violations.push(`${from} sent seq ${frame.seq} with ${acked[from]} acknowledged`);
                if (frame.t === 'http.data') {
                  const s = frame.stream as number;
                  const n =
                    frame.encoding === 'utf8'
                      ? Buffer.byteLength(frame.data as string, 'utf8')
                      : Buffer.from(frame.data as string, 'base64').length;
                  if (n > small.maxChunkBytes) violations.push(`chunk of ${n}`);
                  const total = (sent[from].get(s) ?? 0) + n;
                  const window = small.initialStreamCredit + (credit[from].get(s) ?? 0);
                  // A frame sent again after a resume was already counted.
                  if ((frame.seq as number) > (sentSeq[from] ?? 0)) {
                    sent[from].set(s, total);
                    sentSeq[from] = frame.seq as number;
                    if (total > window)
                      violations.push(`${from} stream ${s}: ${total} > ${window}`);
                  }
                }
              },
            },
            server: {
              limits: {
                maxFrameBytes: 64 * 1024,
                maxOpenStreams: 8,
                maxUnackedBytes: 1024 * 1024,
                ...small,
              },
              heartbeat: { intervalMs: 500, timeoutMs: 2000 },
            },
            runner: {
              handlers: {
                stream: (s) => {
                  void (async () => {
                    // A slow reader: it pauses between chunks, so credit comes back slowly.
                    const parts: Uint8Array[] = [];
                    let i = 0;
                    for await (const c of s.body) {
                      parts.push(c);
                      await sleep(h.clock, pauses[i++ % pauses.length]!);
                    }
                    received = Buffer.concat(parts);
                    await s.respond(204);
                    await s.end();
                  })().catch(() => undefined);
                },
              },
            },
          });
          const sentSeq: { a?: number; b?: number } = {};
          void h.runner.start();
          await runUntil(h.clock, () => h.runner.state === 'connected');
          base.state.armed = true;
          const stream = h.serverSession().openStream(agentOpen('req_bp000001'));
          void (async () => {
            for (const c of body) await stream.write(c);
            await stream.end();
          })().catch(() => undefined);
          await runUntil(h.clock, () => received !== undefined);
          expect(violations).toEqual([]);
          expect(Buffer.from(received!)).toEqual(asText(body));
          h.runner.close();
          await h.clock.flush();
        },
      ),
      { numRuns: RUNS },
    );
    expect(seen.creditFrames).toBeGreaterThan(0);
  }, 120_000);

  it('never dispatches a "never" request twice, and calls a request certainly unsent only when it was', async () => {
    type Op = { at: number; kind: 'drop' | 'restart' };
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            at: fc.integer({ min: 1, max: 1500 }),
            kind: fc.constantFrom<'drop' | 'restart'>('drop', 'drop', 'restart'),
          }),
          { maxLength: 6 },
        ),
        fc.integer({ min: 1, max: 6 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
        fc.array(fc.integer({ min: 0, max: 2000 }), { minLength: 1, maxLength: 8 }),
        fc.array(fc.integer({ min: 0, max: 40 }), { minLength: 1, maxLength: 8 }),
        async (ops: Op[], count, refuse, delays, latencies) => {
          // The control plane's memory of what it opened outlives its restarts (it is the run's), as is the runner's.
          const guards = { opened: memoryReplayGuard(), received: memoryReplayGuard() };
          const dispatched = new Map<string, number>();
          const refused = new Set<string>();
          const handled = new Set<string>();
          let r = 0;
          let d = 0;
          let l = 0;
          const h = harness({
            pipe: { latencyMs: () => latencies[l++ % latencies.length]! },
            server: { replayGuards: () => guards, heartbeat: { intervalMs: 500, timeoutMs: 2000 } },
            runner: {
              handlers: {
                stream: (s) => {
                  const attempt = s.open.headers.find(([n]) => n === 'x-request-id')![1];
                  handled.add(attempt);
                  if (refuse[r++ % refuse.length]) {
                    refused.add(attempt);
                    return s.abort('agent_not_running', { dispatched: false });
                  }
                  dispatched.set(s.open.requestId, (dispatched.get(s.open.requestId) ?? 0) + 1);
                  void (async () => {
                    await sleep(h.clock, delays[d++ % delays.length]!);
                    await s.respond(200);
                    await s.end();
                  })().catch(() => undefined);
                },
              },
            },
          });
          for (const op of ops)
            h.clock.setTimeout(
              () =>
                op.kind === 'drop'
                  ? h.cut()
                  : h.restartServer({
                      replayGuards: () => guards,
                      heartbeat: { intervalMs: 500, timeoutMs: 2000 },
                    }),
              op.at,
            );
          let resets = 0;
          h.runner.on('session', (info) => void (info.status === 'reset' && resets++));
          void h.runner.start();

          const certainlyUnsent: string[] = [];
          const outcomes: string[] = [];
          let attempts = 0;
          const sendOnce = async (i: number): Promise<void> => {
            const requestId = `req_never${String(i).padStart(4, '0')}`;
            for (let attempt = 0; attempt < 10; attempt++) {
              const session = h.server.session('rnr_test');
              if (!session?.connected) {
                await sleep(h.clock, 20);
                attempt--;
                continue;
              }
              const tag = `${requestId}#${attempt}#${attempts++}`;
              let stream;
              try {
                stream = session.openStream({
                  ...agentOpen(requestId),
                  noBody: true,
                  headers: [['x-request-id', tag]],
                });
              } catch (err) {
                expect(err).toBeInstanceOf(ReplayRefusedError);
                outcomes.push('refused-locally');
                return;
              }
              try {
                await stream.response;
                await stream.done;
                outcomes.push('ok');
                return;
              } catch (err) {
                const certain =
                  (err instanceof OutcomeUnknownError && !err.uncertain) ||
                  (err instanceof StreamAbortedError && err.dispatched === false);
                if (!certain) {
                  outcomes.push('uncertain');
                  // ADR-0030: not opened again. The link refuses if the caller tries.
                  expect(() =>
                    session.openStream({ ...agentOpen(requestId), noBody: true }),
                  ).toThrow(ReplayRefusedError);
                  return;
                }
                certainlyUnsent.push(tag);
              }
            }
            outcomes.push('gave-up');
          };
          let finished = 0;
          for (let i = 0; i < count; i++)
            void sendOnce(i).then(
              () => finished++,
              () => finished++,
            );
          await runUntil(h.clock, () => finished === count, 60_000);

          expect(finished).toBe(count);
          for (const n of dispatched.values()) expect(n).toBe(1);
          // Whatever the link called certainly unsent never reached the runner's handler, or was refused there.
          for (const tag of certainlyUnsent)
            expect(!handled.has(tag) || refused.has(tag)).toBe(true);
          expect(outcomes).toHaveLength(count);
          seen.uncertain += outcomes.filter((o) => o === 'uncertain').length;
          seen.certainRetries += certainlyUnsent.length;
          // Let every scheduled fault happen, so a restart is met by the runner (as a reset) too.
          await h.clock.advance(2000);
          seen.resets += resets;
          h.runner.close();
          await h.clock.flush();
        },
      ),
      { numRuns: RUNS },
    );
    console.info('property coverage', seen);
    expect(seen.resets).toBeGreaterThan(0);
    expect(seen.uncertain).toBeGreaterThan(0);
    expect(seen.certainRetries).toBeGreaterThan(0);
  }, 120_000);
});
