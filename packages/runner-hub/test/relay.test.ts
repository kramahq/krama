import {
  FeatureOffError,
  OutcomeUnknownError,
  ReplayRefusedError,
  RunnerLink,
  StreamAbortedError,
  classifyA2A,
  memoryConnector,
  type IncomingStream,
  type MemoryPipe,
  type OutgoingStream,
} from '@kramahq/runner-link';
import { RELAY_AGENT_FEATURE, type AgentStreamOpen } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerHub, type RelayOptions, type RelayTapEvent } from '../src/index.js';

/**
 * Two runners and the hub on the in-memory link (ADR-0035, "Placement is per agent"): an agent on one calls an agent on
 * the other, and the hub relays. The runners here are their link ends: the caller's opens the stream its stand-in would
 * open, the callee's serves the agent stream as its agent would. Nothing starts a process.
 */
const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};
const ORG = 'org_local';
const RUN = 'run_1';
const CALLER = 'agt_Lead1';
const CALLEE = 'agt_Coder1';

const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 2));
  expect(cond()).toBe(true);
};

type Served = IncomingStream & { open: AgentStreamOpen };
type Behaviour = (stream: Served, body: string) => Promise<void>;

const sse = (...events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
const answerWith =
  (...events: unknown[]): Behaviour =>
  async (s) => {
    await s.respond(200, [['content-type', 'text/event-stream']]);
    for (const e of events) await s.write(sse(e));
    await s.end();
  };

function side(hub: RunnerHub, id: string, o: { orgId?: string; features?: string[] } = {}) {
  const pipes: MemoryPipe[] = [];
  let offline = false;
  const dial = memoryConnector(
    (t) => hub.accept(t, { orgId: o.orgId ?? ORG, runnerId: id, kind: 'client' }),
    { onPipe: (p) => pipes.push(p) },
  );
  const seen: { open: AgentStreamOpen; body: string }[] = [];
  const ended: string[] = [];
  let behave: Behaviour = answerWith({ kind: 'status-update', final: true });
  const link = new RunnerLink({
    connect: () => (offline ? Promise.reject(new Error('offline')) : dial()),
    runner: { id: id as `rnr_${string}`, kind: 'client', version: '1.0.0' },
    capabilities,
    features: o.features ?? [RELAY_AGENT_FEATURE],
    backoff: { initialMs: 5, maxMs: 20 },
    handlers: {
      stream: (s) =>
        void (async () => {
          s.done.catch((e: unknown) =>
            ended.push(e instanceof StreamAbortedError ? e.code : 'lost'),
          );
          const body = await s.body.text();
          seen.push({ open: s.open, body });
          await behave(s, body);
        })().catch(() => undefined),
    },
  });
  stops.push(() => link.close());
  return {
    link,
    seen,
    ended,
    start: () => link.start(),
    behave: (b: Behaviour) => (behave = b),
    cut: () => pipes.at(-1)!.disconnect(),
    offline: (v: boolean) => (offline = v),
    /** Drops the link for longer than the hub keeps the session: the runner comes back to a reset. */
    async reset(ttlMs: number) {
      offline = true;
      pipes.at(-1)!.disconnect();
      await until(() => hub.runner(id)?.connected === false);
      await new Promise((r) => setTimeout(r, ttlMs + 30));
      offline = false;
      await until(() => link.state === 'connected');
    },
  };
}

async function rig(o: { relay?: RelayOptions; sessionTtlMs?: number } = {}) {
  const taps: RelayTapEvent[] = [];
  const hub = new RunnerHub({
    ...(o.sessionTtlMs ? { link: { sessionTtlMs: o.sessionTtlMs } } : {}),
    relay: { waitMs: 0, tap: (e) => taps.push(e), ...o.relay },
  });
  stops.push(() => hub.close());
  const a = side(hub, 'rnr_hosted');
  const b = side(hub, 'rnr_laptop');
  await a.start();
  await b.start();
  const bind = (agentInstanceId: string, runnerId: string, over: object = {}) =>
    hub.bind({
      agentInstanceId,
      runnerId,
      orgId: ORG,
      runId: RUN,
      endpoints: [],
      digest: `sha256:${'a'.repeat(64)}`,
      secretRefs: [],
      credentials: {},
      ...over,
    });
  bind(CALLER, 'rnr_hosted', { peers: [CALLEE] });
  bind(CALLEE, 'rnr_laptop');
  return { hub, a, b, taps, bind };
}

const send = (messageId: string, text = 'write the parser') =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'message/stream',
    params: { message: { messageId, role: 'user', parts: [{ kind: 'text', text }] } },
  });

/** Opens what a caller's stand-in opens for one request of its agent, classified as the runner classifies it. */
function call(
  link: RunnerLink,
  body: string | undefined,
  o: {
    callee?: string;
    caller?: string;
    runId?: string;
    path?: string;
    requestId?: string;
    replay?: 'never' | 'idempotent';
  } = {},
): OutgoingStream {
  const callee = o.callee ?? CALLEE;
  const method = body === undefined ? 'GET' : 'POST';
  const path = o.path ?? '/';
  const c = classifyA2A(callee, method, path, body);
  const s = link.openStream({
    target: { kind: 'agent', agentInstanceId: callee as `agt_${string}` },
    binding: {
      runId: (o.runId ?? RUN) as `run_${string}`,
      agentInstanceId: (o.caller ?? CALLER) as `agt_${string}`,
    },
    method,
    path,
    headers: [['content-type', 'application/json']],
    requestId: o.requestId ?? c.requestId,
    replay: o.replay ?? c.replay,
    noBody: body === undefined,
  });
  s.done.catch(() => undefined);
  if (body !== undefined) void s.write(body).then(() => s.end());
  return s;
}

const failure = async (s: OutgoingStream) => {
  const e = await s.response.then(
    async (r) => r.body.text().then(() => undefined),
    (x: unknown) => x,
  );
  if (e instanceof StreamAbortedError)
    return { code: e.code, dispatched: e.dispatched, message: e.message };
  if (e instanceof OutcomeUnknownError) return { code: 'unknown', uncertain: e.uncertain };
  return e;
};

describe('a call from an agent to an agent on another runner', () => {
  it('is relayed to the runner that holds the callee, answered piece by piece, and recorded once with both ends', async () => {
    const { a, b, taps } = await rig();
    b.behave(
      answerWith(
        { kind: 'status-update', status: { state: 'working' } },
        { kind: 'status-update', status: { state: 'completed' }, final: true },
      ),
    );
    const body = send('msg-1');
    const res = await call(a.link, body).response;
    expect(res.status).toBe(200);
    expect(res.headers).toEqual([['content-type', 'text/event-stream']]);
    expect(await res.body.text()).toBe(
      sse(
        { kind: 'status-update', status: { state: 'working' } },
        { kind: 'status-update', status: { state: 'completed' }, final: true },
      ),
    );

    // The callee's runner got an ordinary agent stream, bound to the run, named as the hub names its own sends.
    expect(b.seen).toHaveLength(1);
    expect(b.seen[0]!.body).toBe(body);
    expect(b.seen[0]!.open).toMatchObject({
      target: { kind: 'agent', agentInstanceId: CALLEE },
      runId: RUN,
      method: 'POST',
      path: '/',
      replay: 'never',
      requestId: classifyA2A(CALLEE, 'POST', '/', body).requestId,
      headers: [['content-type', 'application/json']],
    });
    expect(a.seen).toEqual([]);

    // One record of the request, one per frame, each with who called whom and for which organisation.
    expect(taps.map((t) => `${t.direction}:${t.kind}:${t.index}`)).toEqual([
      'out:request:0',
      'in:frame:1',
      'in:frame:2',
    ]);
    expect(new Set(taps.map((t) => t.callId)).size).toBe(1);
    expect(taps[0]).toMatchObject({
      orgId: ORG,
      runId: RUN,
      caller: { agentInstanceId: CALLER, runnerId: 'rnr_hosted' },
      callee: { agentInstanceId: CALLEE, runnerId: 'rnr_laptop' },
      rpc: 'message/stream',
      messageId: 'msg-1',
      replay: 'never',
      body: JSON.parse(body),
    });
    expect(taps[2]!.body).toEqual({
      kind: 'status-update',
      status: { state: 'completed' },
      final: true,
    });
  });

  it('relays the card and reads as idempotent, and does not write a card read to the transcript', async () => {
    const { a, b, taps } = await rig();
    b.behave(async (s) => {
      await s.respond(200, [['content-type', 'application/json']]);
      await s.write('{"name":"Coder","url":"http://127.0.0.1:4101/a2a"}');
      await s.end();
    });
    const res = await call(a.link, undefined, { path: '/.well-known/agent-card.json' }).response;
    expect(JSON.parse(await res.body.text())).toMatchObject({ name: 'Coder' });
    expect(b.seen[0]!.open).toMatchObject({ method: 'GET', replay: 'idempotent', noBody: true });

    const get = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tasks/get',
      params: { id: 't1' },
    });
    b.behave(async (s) => {
      await s.respond(200, [['content-type', 'application/json']]);
      await s.write('{"jsonrpc":"2.0","id":2,"result":{"id":"t1"}}');
      await s.end();
    });
    await (await call(a.link, get).response).body.text();
    expect(b.seen[1]!.open.replay).toBe('idempotent');
    expect(taps.map((t) => t.kind)).toEqual(['request', 'response']);
    expect(taps[1]!.body).toEqual({
      status: 200,
      body: { jsonrpc: '2.0', id: 2, result: { id: 't1' } },
    });
  });

  it('keeps a send `never` even when the calling runner says it may be repeated', async () => {
    const { a, b } = await rig();
    const body = send('msg-strict');
    await (
      await call(a.link, body, { replay: 'idempotent', requestId: 'r-first-0001' }).response
    ).body.text();
    expect(b.seen[0]!.open.replay).toBe('never');
    // The same message again, under another request id: the hub knows the message and does not relay it twice.
    const again = await failure(
      call(a.link, body, { replay: 'idempotent', requestId: 'r-second-0002' }),
    );
    expect(again).toMatchObject({ code: 'duplicate_request' });
    expect((again as { dispatched?: boolean }).dispatched).toBeUndefined();
    expect(b.seen).toHaveLength(1);
  });
});

describe('a run on two runners', () => {
  it('is held by both: neither is told to release it while it holds agents of the run', async () => {
    const { hub, a, b } = await rig();
    // The hub remembers one last placement per run; the lease follows the agents, wherever they are.
    for (const [link, id] of [
      [a.link, 'rnr_hosted'],
      [b.link, 'rnr_laptop'],
    ] as const) {
      const { leases } = await link.request('lease.renew', { runIds: [RUN as `run_${string}`] });
      expect(leases).toEqual([expect.objectContaining({ runId: RUN, state: 'held' })]);
      expect(hub.leaseOf(id, RUN)).toBe('held');
    }
    // A runner that holds none of the run's agents, and where the run was not placed, is told it is not its run.
    const c = side(hub, 'rnr_other');
    await c.start();
    expect(
      (await c.link.request('lease.renew', { runIds: [RUN as `run_${string}`] })).leases,
    ).toEqual([{ runId: RUN, state: 'released' }]);
    // Once the engine says the run is over, every runner is told so.
    hub.releaseRun(RUN);
    expect(hub.leaseOf('rnr_hosted', RUN)).toBe('released');
    expect(hub.leaseOf('rnr_laptop', RUN)).toBe('released');
  });
});

describe('who may call whom is the hub’s own record', () => {
  it('refuses an agent that is not a declared peer, another run, another organisation, a stopped callee and a caller of another runner, and nothing reaches any runner', async () => {
    const { hub, a, b, bind, taps } = await rig();
    bind('agt_Reviewer1', 'rnr_laptop');
    bind('agt_OtherRun', 'rnr_laptop', { runId: 'run_2' });
    const c = side(hub, 'rnr_theirs', { orgId: 'org_other' });
    await c.start();
    bind('agt_Foreign', 'rnr_theirs', { orgId: 'org_other' });
    // Even named as peers, agents of another run or organisation are not reachable.
    bind(CALLER, 'rnr_hosted', { peers: [CALLEE, 'agt_OtherRun', 'agt_Foreign'] });
    const body = send('msg-x');

    expect(await failure(call(a.link, body, { callee: 'agt_Reviewer1' }))).toMatchObject({
      code: 'not_allowed',
      dispatched: false,
    });
    expect(await failure(call(a.link, body, { callee: 'agt_OtherRun' }))).toMatchObject({
      code: 'agent_not_found',
      dispatched: false,
    });
    expect(await failure(call(a.link, body, { callee: 'agt_Foreign' }))).toMatchObject({
      code: 'agent_not_found',
      dispatched: false,
    });
    expect(await failure(call(a.link, body, { callee: 'agt_Nobody' }))).toMatchObject({
      code: 'agent_not_found',
      dispatched: false,
    });
    // The laptop's runner cannot speak for the hosted orchestrator, nor for a run the agent is not in.
    expect(await failure(call(b.link, body))).toMatchObject({
      code: 'binding_invalid',
      dispatched: false,
    });
    expect(await failure(call(a.link, body, { runId: 'run_2' }))).toMatchObject({
      code: 'binding_invalid',
    });
    // The callee does not get to call back: its spawn named no peers.
    expect(await failure(call(b.link, body, { caller: CALLEE, callee: CALLER }))).toMatchObject({
      code: 'not_allowed',
    });
    hub.setStopped(CALLEE, true);
    expect(await failure(call(a.link, body))).toMatchObject({
      code: 'agent_not_running',
      dispatched: false,
    });
    expect([...a.seen, ...b.seen, ...c.seen]).toEqual([]);
    // What a real caller was refused is on its run's record; a caller the hub cannot vouch for has no run.
    expect(taps.every((t) => t.kind === 'refused' && t.runId === RUN)).toBe(true);
    expect(taps.map((t) => (t.body as { code: string }).code)).toEqual([
      'not_allowed',
      'agent_not_found',
      'agent_not_found',
      'agent_not_found',
      'not_allowed',
      'agent_not_running',
    ]);

    // Refused undelivered, so the same send goes through once the callee runs again.
    hub.setStopped(CALLEE, false);
    expect((await call(a.link, body).response).status).toBe(200);
    expect(b.seen).toHaveLength(1);
  });

  it('is not opened at all by a runner whose session does not have the feature', async () => {
    const { hub } = await rig();
    const old = side(hub, 'rnr_old', { features: [] });
    await old.start();
    expect(hub.supports('rnr_old', RELAY_AGENT_FEATURE)).toBe(false);
    expect(hub.supports('rnr_hosted', RELAY_AGENT_FEATURE)).toBe(true);
    expect(() => call(old.link, send('msg-old'))).toThrow(FeatureOffError);
  });
});

describe('a send is relayed at most once, whatever drops', () => {
  const hold = (b: ReturnType<typeof side>) => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    b.behave(async (s) => {
      await s.respond(200, [['content-type', 'text/event-stream']]);
      await s.write(sse({ kind: 'status-update', status: { state: 'working' } }));
      await held;
      await s.write(sse({ kind: 'status-update', final: true }));
      await s.end();
    });
    return release;
  };

  it('continues after a drop and resume on each link, and the callee saw one request', async () => {
    const { a, b } = await rig();
    const release = hold(b);
    const s = call(a.link, send('msg-resume'));
    const res = await s.response;
    await until(() => b.seen.length === 1);
    a.cut();
    await until(() => a.link.state === 'connected');
    b.cut();
    await until(() => b.link.state === 'connected');
    release();
    expect(await res.body.text()).toBe(
      sse({ kind: 'status-update', status: { state: 'working' } }) +
        sse({ kind: 'status-update', final: true }),
    );
    expect(b.seen).toHaveLength(1);
  });

  it('is uncertain after a reset of the caller’s link: the second hop is canceled and nothing is opened again', async () => {
    const { hub, a, b, taps } = await rig({ sessionTtlMs: 40 });
    hold(b);
    const body = send('msg-caller-reset');
    const s = call(a.link, body);
    await s.response;
    await until(() => b.seen.length === 1);
    await a.reset(40);

    // The caller's runner: outcome unknown, and it will not open the same message again.
    const e = await s.done.then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(OutcomeUnknownError);
    expect((e as OutcomeUnknownError).uncertain).toBe(true);
    expect(() => call(a.link, body)).toThrow(ReplayRefusedError);
    // The hub canceled its stream to the callee's runner; the agent there keeps whatever it started.
    await until(() => b.ended.includes('canceled'));
    expect(taps.at(-1)).toMatchObject({ kind: 'error', body: { code: 'canceled' } });

    // A runner that forgot (a new process) and sends the message again is stopped by the hub's own record.
    const forgetful = side(hub, 'rnr_hosted');
    a.link.close();
    await forgetful.start();
    expect(await failure(call(forgetful.link, body))).toMatchObject({ code: 'duplicate_request' });
    expect(b.seen).toHaveLength(1);
  });

  it('is uncertain after a reset of the callee’s link: the caller is told without `dispatched: false`, and nothing is opened again', async () => {
    const { a, b, taps } = await rig({ sessionTtlMs: 40 });
    hold(b);
    const body = send('msg-callee-reset');
    const s = call(a.link, body);
    const res = await s.response;
    await until(() => b.seen.length === 1);
    await b.reset(40);

    const e = await res.body.text().then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(StreamAbortedError);
    expect(e).toMatchObject({ code: 'stream_lost', byPeer: true });
    expect((e as StreamAbortedError).dispatched).toBeUndefined();
    expect(taps.at(-1)).toMatchObject({
      kind: 'error',
      body: { code: 'stream_lost', delivered: 'unknown' },
    });
    // Not by the caller's runner, and not by the hub for a runner that tries anyway under a new request id.
    expect(() => call(a.link, body)).toThrow(ReplayRefusedError);
    expect(
      await failure(call(a.link, body, { requestId: 'r-try-again-01', replay: 'idempotent' })),
    ).toMatchObject({ code: 'duplicate_request' });
    expect(b.seen).toHaveLength(1);

    // Finding out is a read, on a new stream, and that is relayed.
    b.behave(async (st) => {
      await st.respond(200, [['content-type', 'application/json']]);
      await st.write('{"jsonrpc":"2.0","id":3,"result":{"status":{"state":"working"}}}');
      await st.end();
    });
    const get = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { id: 't' } });
    expect((await call(a.link, get).response).status).toBe(200);
  });

  it('may be made again when the callee’s runner promised nothing was delivered', async () => {
    const { a, b } = await rig();
    b.behave(async (s) => s.abort('lease_lapsed', { dispatched: false }));
    const body = send('msg-fenced');
    expect(await failure(call(a.link, body))).toMatchObject({
      code: 'lease_lapsed',
      dispatched: false,
    });
    b.behave(answerWith({ kind: 'status-update', final: true }));
    expect((await call(a.link, body).response).status).toBe(200);
    expect(b.seen).toHaveLength(2);
  });

  it('holds back the callee when the caller does not read', async () => {
    const hub = new RunnerHub({
      link: {
        limits: {
          maxFrameBytes: 1024 * 1024,
          maxChunkBytes: 1024,
          initialStreamCredit: 2048,
          maxOpenStreams: 16,
          maxUnackedFrames: 4096,
          maxUnackedBytes: 16 * 1024 * 1024,
        },
      },
    });
    stops.push(() => hub.close());
    const a = side(hub, 'rnr_hosted');
    const b = side(hub, 'rnr_laptop');
    await a.start();
    await b.start();
    const base = {
      orgId: ORG,
      runId: RUN,
      endpoints: [],
      digest: `sha256:${'a'.repeat(64)}`,
      secretRefs: [],
      credentials: {},
    };
    hub.bind({ ...base, agentInstanceId: CALLER, runnerId: 'rnr_hosted', peers: [CALLEE] });
    hub.bind({ ...base, agentInstanceId: CALLEE, runnerId: 'rnr_laptop' });
    let written = 0;
    const total = 24 * 1024;
    b.behave(async (s) => {
      await s.respond(200, [['content-type', 'application/octet-stream']]);
      for (; written < total; written += 1024) await s.write(new Uint8Array(1024));
      await s.end();
    });
    const res = await call(a.link, send('msg-slow')).response;
    // The callee's writes come to a stop while the caller reads nothing: wait until they have stood still for a while.
    let still = 0;
    while (still < 8) {
      const before = written;
      await new Promise((r) => setTimeout(r, 10));
      still = written === before ? still + 1 : 0;
    }
    // About one window per link is in flight, and no more.
    expect(written).toBeLessThanOrEqual(8 * 1024);
    expect((await res.body.bytes()).length).toBe(total);
    expect(written).toBe(total);
  });
});

describe('the callee’s runner is away', () => {
  it('refuses the call undelivered, in the words of the run’s waiting rules, and takes it once the runner is back', async () => {
    const { hub, a, b, taps } = await rig();
    b.offline(true);
    b.cut();
    await until(() => hub.runner('rnr_laptop')?.connected === false);
    const body = send('msg-away');
    const refused = (await failure(call(a.link, body))) as { code: string; message: string };
    expect(refused).toMatchObject({ code: 'upstream_unreachable', dispatched: false });
    expect(refused.message).toMatch(
      /rnr_laptop\) is away\. The run waits for it for up to 15 more minutes/,
    );
    expect(taps.at(-1)).toMatchObject({ kind: 'refused', body: { code: 'upstream_unreachable' } });
    expect(b.seen).toEqual([]);

    b.offline(false);
    await until(() => b.link.state === 'connected');
    expect((await call(a.link, body).response).status).toBe(200);
    expect(b.seen).toHaveLength(1);
  });

  it('waits a little for a runner that is coming back, and then delivers once', async () => {
    const { hub, a, b } = await rig({ relay: { waitMs: 2000 } });
    b.offline(true);
    b.cut();
    await until(() => hub.runner('rnr_laptop')?.connected === false);
    const s = call(a.link, send('msg-wait'));
    await new Promise((r) => setTimeout(r, 30));
    expect(b.seen).toEqual([]);
    b.offline(false);
    expect((await s.response).status).toBe(200);
    expect(b.seen).toHaveLength(1);
  });

  it('says the run is paused once the runner has been away past its grace period', async () => {
    let now = Date.parse('2026-12-16T09:00:00Z');
    const hub = new RunnerHub({
      clock: {
        now: () => now,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
      },
    });
    stops.push(() => hub.close());
    const b = side(hub, 'rnr_laptop');
    await b.start();
    b.offline(true);
    b.cut();
    await until(() => hub.registry.get('rnr_laptop')?.state === 'disconnected');
    const { describeAway } = await import('../src/index.js');
    const callee = { agentInstanceId: CALLEE, runnerId: 'rnr_laptop' };
    now += 5 * 60_000;
    expect(describeAway(hub, callee)).toMatch(/up to 10 more minutes/);
    now += 11 * 60_000;
    expect(describeAway(hub, callee)).toMatch(/the run is paused until it is back/);
    expect(describeAway(hub, { ...callee, runnerId: 'rnr_never' })).toMatch(/is not connected/);
  });
});
