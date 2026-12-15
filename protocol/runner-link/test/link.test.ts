import { describe, expect, it } from 'vitest';

import {
  ControlFailure,
  ControlRequestError,
  FrameRefusedError,
  OutcomeUnknownError,
  ReplayRefusedError,
  StreamAbortedError,
  type IncomingStream,
  type SessionInfo,
} from '../src/index.js';
import { AGENT, RUN, agentOpen, endpointOpen, harness } from './harness.js';

describe('handshake', () => {
  it('starts a new session and answers requests both ways', async () => {
    const h = harness({
      runner: {
        handlers: {
          request: (req) => {
            if (req.method === 'agent.list') return { agents: [] };
            throw new ControlFailure({ code: 'not_found', message: 'no', retryable: false });
          },
        },
      },
      server: {
        handlers: {
          request: (_s, req) =>
            req.method === 'lease.renew'
              ? { leases: req.params.runIds.map((runId) => ({ runId, state: 'held' })) }
              : undefined,
        },
      },
    });
    const started = h.runner.start();
    await h.clock.flush();
    const info = await started;
    expect(info.status).toBe('new');
    expect(info.protocol).toBe(1);

    const listed = h.serverSession().request('agent.list', {});
    const renewed = h.runner.request('lease.renew', { runIds: [RUN] });
    const failed = h.serverSession().request('agent.stop', { agentInstanceId: AGENT });
    failed.catch(() => undefined);
    await h.clock.flush();
    expect(await listed).toEqual({ agents: [] });
    expect(await renewed).toEqual({ leases: [{ runId: RUN, state: 'held' }] });
    await expect(failed).rejects.toBeInstanceOf(ControlRequestError);
    await expect(failed).rejects.toMatchObject({ error: { code: 'not_found' } });
  });

  it('refuses a runner whose versions do not meet, and says which end to update', async () => {
    const h = harness({ runner: { protocol: { min: 2, max: 3 } } });
    const rejected: string[] = [];
    h.runner.on('rejected', (r) => rejected.push(`${r.code}:${r.message}`));
    const started = h.runner.start();
    await h.clock.flush();
    await expect(started).rejects.toMatchObject({ code: 'version_unsupported' });
    expect(rejected[0]).toMatch(/Update the server/);
    expect(h.runner.state).toBe('stopped');
  });

  it('refuses a runner whose kind is not what its credential says', async () => {
    const h = harness({ identity: { orgId: 'org_test', runnerId: 'rnr_test', kind: 'hosted' } });
    const started = h.runner.start();
    await h.clock.flush();
    await expect(started).rejects.toMatchObject({ code: 'runner_kind_not_allowed' });
  });

  it('turns on only the features both ends know', async () => {
    const h = harness({
      runner: { features: ['relay.agents', 'binary'] },
      server: { features: ['binary', 'other'] },
    });
    const started = h.runner.start();
    await h.clock.flush();
    expect((await started).features).toEqual(['binary']);
    expect(h.serverSession().link.features).toEqual(['binary']);
  });

  it('resumes after a drop, and resets when the control plane lost the session', async () => {
    const h = harness();
    const sessions: SessionInfo[] = [];
    h.runner.on('session', (s) => sessions.push(s));
    void h.runner.start();
    await h.clock.flush();
    h.cut();
    await h.clock.advance(1000);
    expect(sessions.map((s) => s.status)).toEqual(['new', 'resumed']);
    expect(sessions[1]!.id).toBe(sessions[0]!.id);

    h.restartServer();
    await h.clock.advance(1000);
    expect(sessions.map((s) => s.status)).toEqual(['new', 'resumed', 'reset']);
    expect(sessions[2]!.reason).toBe('unknown_session');
    expect(sessions[2]!.id).not.toBe(sessions[0]!.id);
  });

  it('resets with "expired" when the runner comes back after the session ended', async () => {
    const h = harness({ server: { sessionTtlMs: 500 } });
    const sessions: SessionInfo[] = [];
    const ended: string[] = [];
    h.runner.on('session', (s) => sessions.push(s));
    h.server.on('ended', (e) => ended.push(e.reason));
    void h.runner.start();
    await h.clock.flush();
    h.setOffline(true);
    h.cut();
    await h.clock.advance(1000);
    expect(ended).toEqual(['expired']);
    h.setOffline(false);
    await h.clock.advance(1000);
    expect(sessions.map((s) => s.status)).toEqual(['new', 'reset']);
    expect(sessions[1]!.reason).toBe('expired');
  });
});

describe('control requests', () => {
  it('a request without a response by its deadline is uncertain, and a late answer is dropped', async () => {
    let answer: (() => void) | undefined;
    const h = harness({
      runner: {
        handlers: {
          request: () => new Promise((resolve) => (answer = () => resolve({ agents: [] }))),
        },
      },
    });
    void h.runner.start();
    await h.clock.flush();
    const listed = h.serverSession().request('agent.list', {}, { deadlineMs: 100 });
    listed.catch(() => undefined);
    await h.clock.advance(150);
    await expect(listed).rejects.toBeInstanceOf(OutcomeUnknownError);
    await expect(listed).rejects.toMatchObject({ reason: 'deadline', uncertain: true });
    answer!();
    await h.clock.advance(1000);
    expect(h.serverSession().connected).toBe(true);
  });

  it('pending requests fail as uncertain on a reset, and not-yet-sent ones as certain', async () => {
    const h = harness({ server: { handlers: { request: () => new Promise(() => undefined) } } });
    void h.runner.start();
    await h.clock.flush();
    const sent = h.runner.request('lease.renew', { runIds: [RUN] });
    sent.catch(() => undefined);
    await h.clock.flush();
    h.cut();
    const spooled = h.runner.request('lease.renew', { runIds: [RUN] });
    spooled.catch(() => undefined);
    h.restartServer();
    await h.clock.advance(1000);
    await expect(sent).rejects.toMatchObject({ reason: 'reset', uncertain: true });
    await expect(spooled).rejects.toMatchObject({ reason: 'reset', uncertain: false });
  });

  it('refuses to send a method the protocol does not have (the receiving end is tested in raw.test.ts)', async () => {
    const h = harness();
    void h.runner.start();
    await h.clock.flush();
    // Bypass the typed API.
    const pending = h.serverSession().link.request('agent.teleport', {});
    pending.catch(() => undefined);
    await h.clock.flush();
    await expect(pending).rejects.toBeInstanceOf(FrameRefusedError);
    expect(h.serverSession().connected).toBe(true);
  });
});

describe('HTTP streams', () => {
  it('carries a request and a streamed response, with credit', async () => {
    const h = harness({
      server: {
        limits: {
          maxFrameBytes: 4096,
          maxChunkBytes: 16,
          initialStreamCredit: 32,
          maxOpenStreams: 4,
          maxUnackedFrames: 8,
          maxUnackedBytes: 64 * 1024,
        },
      },
      runner: {
        handlers: {
          stream: (s) => {
            void (async () => {
              const body = await s.body.text();
              await s.respond(200, [
                ['content-type', 'text/event-stream'],
                ['set-cookie', 'dropped'],
              ]);
              await s.write(`echo:${body}:${'é'.repeat(50)}`);
              await s.end();
            })();
          },
        },
      },
    });
    void h.runner.start();
    await h.clock.flush();
    const stream = h.serverSession().openStream(agentOpen('req_00000001'));
    void stream.write('x'.repeat(100));
    void stream.end();
    const responded = stream.response;
    await h.clock.advance(2000);
    const res = await responded;
    expect(res.status).toBe(200);
    expect(res.headers).toEqual([['content-type', 'text/event-stream']]);
    const text = res.body.text();
    await h.clock.advance(2000);
    expect(await text).toBe(`echo:${'x'.repeat(100)}:${'é'.repeat(50)}`);
    await h.clock.flush();
    await expect(stream.done).resolves.toBeUndefined();
  });

  it('never opens a replay "never" request twice; an abort with dispatched: false allows it', async () => {
    let calls = 0;
    const h = harness({
      runner: {
        handlers: {
          stream: (s) => {
            calls++;
            if (calls === 1) return s.abort('agent_not_running', { dispatched: false });
            void s.respond(204).then(() => s.end());
          },
        },
      },
    });
    void h.runner.start();
    await h.clock.flush();
    const session = h.serverSession();
    const first = session.openStream({ ...agentOpen('req_00000002'), noBody: true });
    expect(() => session.openStream({ ...agentOpen('req_00000002'), noBody: true })).toThrow(
      ReplayRefusedError,
    );
    await h.clock.flush();
    await expect(first.response).rejects.toMatchObject({
      code: 'agent_not_running',
      dispatched: false,
    });
    const second = session.openStream({ ...agentOpen('req_00000002'), noBody: true });
    await h.clock.flush();
    expect((await second.response).status).toBe(204);
    expect(() => session.openStream({ ...agentOpen('req_00000002'), noBody: true })).toThrow(
      ReplayRefusedError,
    );
    expect(calls).toBe(2);
  });

  it('a receiver aborts a second "never" request with duplicate_request', async () => {
    const seen: IncomingStream[] = [];
    const h = harness({
      runner: { handlers: { stream: (s) => void seen.push(s) } },
      server: {
        // The control plane forgets what it opened (as a new process would), the runner does not.
        replayGuards: () => ({
          opened: { claim: () => true, release: () => undefined },
          received: { claim: () => true, release: () => undefined },
        }),
      },
    });
    void h.runner.start();
    await h.clock.flush();
    const a = h.serverSession().openStream({ ...agentOpen('req_00000003'), noBody: true });
    const b = h.serverSession().openStream({ ...agentOpen('req_00000003'), noBody: true });
    await h.clock.flush();
    expect(seen).toHaveLength(1);
    await expect(b.response).rejects.toMatchObject({
      code: 'duplicate_request',
      dispatched: undefined,
    });
    a.abort('canceled');
  });

  it('after a reset, an open that was sent is uncertain and cannot be opened again', async () => {
    const h = harness({ runner: { handlers: { stream: () => undefined } } });
    void h.runner.start();
    await h.clock.flush();
    const old = h.serverSession();
    const s = old.openStream({ ...agentOpen('req_00000004'), noBody: true });
    await h.clock.flush();
    // The runner restarts without its queue: a new session, the old one ends on the control plane.
    h.runner.close();
    await h.clock.flush();
    old.close('revoked');
    await expect(s.response).rejects.toBeInstanceOf(OutcomeUnknownError);
    await expect(s.response).rejects.toMatchObject({ uncertain: true });
  });

  it('a runner stream to an endpoint is bound, and a refused one is not dispatched', async () => {
    const h = harness({
      server: {
        handlers: {
          stream: (_session, s) => {
            expect(s.open.binding).toEqual({ runId: RUN, agentInstanceId: AGENT });
            s.abort('binding_invalid', { dispatched: false });
          },
        },
      },
    });
    void h.runner.start();
    await h.clock.flush();
    const s = h.runner.openStream(endpointOpen('evt_00000001'));
    void s.end();
    await h.clock.flush();
    const err = await s.response.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StreamAbortedError);
    expect(err).toMatchObject({ code: 'binding_invalid', dispatched: false, byPeer: true });
  });
});
