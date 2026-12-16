import type { OrgId } from '@kramahq/contract';
import { MemoryReplicaNetwork, Membership, Relay } from '@kramahq/engine';
import { MemoryReplicaDirectory } from '@kramahq/engine/testing';
import {
  ControlFailure,
  ControlRequestError,
  RunnerLink,
  StreamAbortedError,
  memoryConnector,
  type MemoryPipe,
} from '@kramahq/runner-link';
import { RELAY_AGENT_FEATURE } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RemoteAgentRuntime,
  RunnerHub,
  RunnerUnavailableError,
  hubTransport,
  agentAddress,
  type HubEndpointRequest,
} from '../src/index.js';

const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};
const ORG = 'org_local';
const links: RunnerLink[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const l of links.splice(0)) l.close();
  for (const c of closers.splice(0).reverse()) await c();
});
const settle = (ms = 25) => new Promise<void>((r) => setTimeout(r, ms));

/** Several replicas of the control plane: one network, one directory, each with its own hub. */
async function replicas(
  ids: string[],
  o: {
    sessionTtlMs?: number;
    endpoints?: Record<string, (req: HubEndpointRequest) => Promise<never>>;
  } = {},
) {
  const net = new MemoryReplicaNetwork();
  const directory = new MemoryReplicaDirectory();
  const owners = new Map<string, string>();
  const out: { id: string; hub: RunnerHub; relay: Relay; membership: Membership }[] = [];
  for (const id of ids) {
    const bus = net.join(id);
    const membership = new Membership({ bus, directory, heartbeatMs: 0, ttlMs: 60_000 });
    const relay = new Relay(bus, { deadlineMs: 2_000 });
    const hub = new RunnerHub({
      ...(o.sessionTtlMs ? { link: { sessionTtlMs: o.sessionTtlMs } } : {}),
      relay: { waitMs: 0 },
      ...(o.endpoints ? { endpoints: o.endpoints as never } : {}),
      replicas: {
        bus,
        relay,
        membership,
        announceEveryMs: 0,
        ownerOf: async (_org, runId) => (owners.get(runId) === id ? undefined : owners.get(runId)),
      },
    });
    await membership.start();
    out.push({ id, hub, relay, membership });
    closers.push(() => {
      hub.close();
      relay.close();
    });
  }
  for (const r of out) await r.membership.tick();
  await settle();
  return { net, owners, replicas: out, [Symbol.iterator]: () => out[Symbol.iterator]() };
}

async function connect(
  hub: RunnerHub,
  id: string,
  handlers: ConstructorParameters<typeof RunnerLink>[0]['handlers'] = {},
  orgId = ORG,
): Promise<RunnerLink> {
  const link = new RunnerLink({
    connect: memoryConnector((t) => hub.accept(t, { orgId, runnerId: id, kind: 'client' })),
    runner: { id: id as `rnr_${string}`, kind: 'client', version: '1.0.0' },
    capabilities,
    handlers,
  });
  links.push(link);
  await link.start();
  return link;
}

describe('runners held by another replica', () => {
  it('are listed by every replica, and a control request reaches them through the replica that holds the socket', async () => {
    const {
      replicas: [a, b],
    } = await replicas(['rep_a', 'rep_b']);
    await connect(a!.hub, 'rnr_one', { request: () => ({ agents: [] }) });
    await settle();
    expect(b!.hub.runner('rnr_one')).toMatchObject({ connected: true, orgId: ORG, kind: 'client' });
    expect(b!.hub.runners({ orgId: ORG, connected: true }).map((r) => r.runnerId)).toEqual([
      'rnr_one',
    ]);
    expect(b!.hub.supports('rnr_one', 'spawn-inputs')).toBe(
      a!.hub.supports('rnr_one', 'spawn-inputs'),
    );
    expect(await b!.hub.request('rnr_one', 'agent.list', {})).toEqual({ agents: [] });
  });

  it('answer with the runner’s own refusal, as if the request had not left the replica', async () => {
    const {
      replicas: [a, b],
    } = await replicas(['rep_a', 'rep_b']);
    await connect(a!.hub, 'rnr_one', {
      request: () => {
        throw new ControlFailure({ code: 'capacity_exhausted', message: 'full', retryable: true });
      },
    });
    await settle();
    const e = await b!.hub.request('rnr_one', 'agent.list', {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ControlRequestError);
    expect((e as ControlRequestError).error).toMatchObject({
      code: 'capacity_exhausted',
      message: 'full',
    });
  });

  it('are gone from the others when the replica that held them leaves, and requests say so', async () => {
    const {
      replicas: [a, b],
    } = await replicas(['rep_a', 'rep_b']);
    await connect(a!.hub, 'rnr_one', { request: () => ({ agents: [] }) });
    await settle();
    await a!.membership.stop();
    await settle();
    expect(b!.hub.runner('rnr_one')).toBeUndefined();
    await expect(b!.hub.request('rnr_one', 'agent.list', {})).rejects.toBeInstanceOf(
      RunnerUnavailableError,
    );
  });

  it('move with the runner: the replica it connects to next holds it, and the old one lets go', async () => {
    const {
      replicas: [a, b, c],
    } = await replicas(['rep_a', 'rep_b', 'rep_c']);
    const via: string[] = [];
    const one = await connect(a!.hub, 'rnr_one', {
      request: () => (via.push('a'), { agents: [] }),
    });
    await settle();
    expect(c!.hub.runner('rnr_one')?.connected).toBe(true);
    one.close();
    await connect(b!.hub, 'rnr_one', { request: () => (via.push('b'), { agents: [] }) });
    await settle(60);
    await c!.hub.request('rnr_one', 'agent.list', {});
    expect(via).toEqual(['b']);
  });

  it('are told to leave on every replica when one revokes the runner', async () => {
    const {
      replicas: [a, b, c],
    } = await replicas(['rep_a', 'rep_b', 'rep_c']);
    const link = await connect(a!.hub, 'rnr_one');
    await settle();
    // The revocation is made on a replica that does not hold the runner.
    expect(c!.hub.runner('rnr_one')?.connected).toBe(true);
    c!.hub.revoke('rnr_one');
    for (let i = 0; i < 50 && link.state !== 'stopped'; i++) await settle(10);
    expect(link.state).toBe('stopped');
    await settle();
    expect(a!.hub.runner('rnr_one')).toBeUndefined();
    expect(b!.hub.runner('rnr_one')).toBeUndefined();
  });

  it('report a link that dropped to the registry of every replica, so a run waits out the grace period wherever it is driven', async () => {
    const {
      replicas: [a, b],
    } = await replicas(['rep_a', 'rep_b']);
    const link = await connect(a!.hub, 'rnr_one');
    await settle();
    expect(b!.hub.registry.get('rnr_one')?.state).toBe('connected');
    // The runner's connection drops without the session ending.
    const server = a!.hub.server.session('rnr_one')!;
    server.close('going_away', 'test', { afterMs: 60_000 });
    await settle();
    expect(b!.hub.registry.get('rnr_one')?.state).toBe('disconnected');
    link.close();
  });
});

describe('events from a runner held by another replica', () => {
  it('reach the replica that drives the run (agent status, consent), and are not heard twice', async () => {
    const {
      replicas: [a, b],
    } = await replicas(['rep_a', 'rep_b']);
    const heardOnB: unknown[] = [];
    const heardOnA: unknown[] = [];
    b!.hub.on('agent.status', (e) => heardOnB.push(e));
    a!.hub.on('agent.status', (e) => heardOnA.push(e));
    const link = await connect(a!.hub, 'rnr_one');
    await settle();
    await link.emit('agent.status', {
      agent: {
        agentInstanceId: 'agt_1',
        runId: 'run_1',
        digest: `sha256:${'a'.repeat(64)}`,
        backend: 'x',
        role: 'author',
        status: 'idle',
        startedAt: new Date().toISOString(),
        restarts: 0,
      },
      at: new Date().toISOString(),
    } as never);
    await settle();
    expect(heardOnA).toHaveLength(1);
    expect(heardOnB).toHaveLength(1);
    expect(heardOnB[0]).toMatchObject({ runnerId: 'rnr_one' });
  });
});

describe('calls between an agent and the run that drives it, when different replicas hold each end', () => {
  const endpoints = (seen: HubEndpointRequest[]) => ({
    mcp: async (req: HubEndpointRequest) => {
      seen.push(req);
      return {
        status: 200,
        headers: [['content-type', 'application/json']] as [string, string][],
        body: (async function* () {
          yield new TextEncoder().encode('{"served":"by owner"}');
        })(),
      };
    },
  });

  it('serves an agent’s MCP call on the replica that drives the run, against that replica’s own record of the agent', async () => {
    const seen: HubEndpointRequest[] = [];
    const {
      replicas: [a, b],
      owners,
    } = await replicas(['rep_a', 'rep_b'], { endpoints: endpoints(seen) as never });
    owners.set('run_1', 'rep_b');
    // The runner is held by A; B drives the run and started the agent.
    const link = await connect(a!.hub, 'rnr_one');
    await settle();
    b!.hub.bind({
      agentInstanceId: 'agt_A1',
      runnerId: 'rnr_one',
      orgId: ORG,
      runId: 'run_1',
      endpoints: ['mcp'],
      digest: `sha256:${'a'.repeat(64)}`,
      secretRefs: [],
      credentials: { mcp: 'tok-a1' },
    });
    const s = link.openStream({
      target: { kind: 'endpoint', endpoint: 'mcp' },
      binding: { runId: 'run_1', agentInstanceId: 'agt_A1' } as never,
      method: 'POST',
      path: '/mcp',
      headers: [['content-type', 'application/json']],
      requestId: 'req-1-xxxxxxxx',
      replay: 'never',
    });
    await s.write('{"hello":1}');
    await s.end();
    const res = await s.response;
    expect(res.status).toBe(200);
    expect(await res.body.text()).toBe('{"served":"by owner"}');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.binding).toMatchObject({ runId: 'run_1', runnerId: 'rnr_one', orgId: ORG });
    expect(seen[0]!.binding.credentials.mcp).toBe('tok-a1');
    expect(new TextDecoder().decode(seen[0]!.body)).toBe('{"hello":1}');
  });

  it('still refuses a call for an agent the owner did not start on that runner', async () => {
    const seen: HubEndpointRequest[] = [];
    const {
      replicas: [a, b],
      owners,
    } = await replicas(['rep_a', 'rep_b', 'rep_c'], { endpoints: endpoints(seen) as never });
    owners.set('run_1', 'rep_b');
    await connect(b!.hub, 'rnr_other'); // a different runner, also known to the replicas
    const link = await connect(a!.hub, 'rnr_one');
    await settle();
    b!.hub.bind({
      agentInstanceId: 'agt_A1',
      runnerId: 'rnr_other',
      orgId: ORG,
      runId: 'run_1',
      endpoints: ['mcp'],
      digest: `sha256:${'a'.repeat(64)}`,
      secretRefs: [],
      credentials: {},
    });
    const s = link.openStream({
      target: { kind: 'endpoint', endpoint: 'mcp' },
      binding: { runId: 'run_1', agentInstanceId: 'agt_A1' } as never,
      method: 'POST',
      path: '/mcp',
      headers: [],
      requestId: 'req-2-xxxxxxxx',
      replay: 'never',
      noBody: true,
    });
    const e = await s.response.catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'binding_invalid' });
    expect(seen).toEqual([]);
  });

  it('opens the gateway’s A2A stream to an agent through the replica that holds its runner', async () => {
    const {
      replicas: [a, b],
      owners,
    } = await replicas(['rep_a', 'rep_b']);
    owners.set('run_1', 'rep_b');
    const asked: string[] = [];
    await connect(a!.hub, 'rnr_one', {
      stream: (stream) => {
        void (async () => {
          const body = await stream.body.text();
          asked.push(`${stream.open.method} ${stream.open.path} ${body}`);
          await stream.respond(200, [['content-type', 'application/json']]);
          await stream.write('{"echo":"ok"}');
          await stream.end();
        })();
      },
    });
    await settle();
    b!.hub.bind({
      agentInstanceId: 'agt_A1',
      runnerId: 'rnr_one',
      orgId: ORG,
      runId: 'run_1',
      endpoints: [],
      digest: `sha256:${'a'.repeat(64)}`,
      secretRefs: [],
      credentials: {},
    });
    const transport = hubTransport(b!.hub);
    const res = await transport(new URL(`${agentAddress('agt_A1')}/message:send`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'SendMessage', params: { message: { messageId: 'm1' } } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ echo: 'ok' });
    expect(asked).toEqual([
      'POST /message:send {"method":"SendMessage","params":{"message":{"messageId":"m1"}}}',
    ]);
    // The same message is not sent twice, whichever replica sends it.
    await expect(
      transport(new URL(`${agentAddress('agt_A1')}/message:send`), {
        method: 'POST',
        headers: {},
        body: JSON.stringify({ method: 'SendMessage', params: { message: { messageId: 'm1' } } }),
      }),
    ).rejects.toThrow(/replay|opened again|already opened/i);
  });

  it('answers a runner’s lease renewal for a run another replica placed, from that replica’s record', async () => {
    const {
      replicas: [a, b],
      owners,
    } = await replicas(['rep_a', 'rep_b']);
    owners.set('run_1', 'rep_b');
    owners.set('run_2', 'rep_b');
    const link = await connect(a!.hub, 'rnr_one');
    await settle();
    b!.hub.place('run_1', { runnerId: 'rnr_one', orgId: ORG });
    b!.hub.releaseRun('run_2');
    b!.hub.place('run_2', { runnerId: 'rnr_one', orgId: ORG });
    b!.hub.releaseRun('run_2');
    const r = await link.request(
      'lease.renew',
      { runIds: ['run_1', 'run_2', 'run_3'] as never },
      { deadlineMs: 2_000 },
    );
    expect(
      (r as { leases: { runId: string; state: string }[] }).leases.map(
        (l) => `${l.runId}:${l.state}`,
      ),
    ).toEqual(['run_1:held', 'run_2:released', 'run_3:released']);
  });
});

describe('RemoteAgentRuntime on the replica that drives a run, with its runner on another', () => {
  it('starts an agent on the runner through the other replica and reads its card back through the same path', async () => {
    const {
      replicas: [a, b],
      owners,
    } = await replicas(['rep_a', 'rep_b']);
    owners.set('run_1', 'rep_b');
    const spawned: string[] = [];
    await connect(a!.hub, 'rnr_one', {
      request: (req) => {
        const p = req.params as never as {
          agentInstanceId: string;
          runId: string;
          backend: string;
          role: string;
          bundle: { digest: string };
        };
        spawned.push(`${req.method}:${p.agentInstanceId}`);
        return {
          agent: {
            agentInstanceId: p.agentInstanceId,
            runId: p.runId,
            digest: p.bundle.digest,
            backend: p.backend,
            role: p.role,
            status: 'idle',
            startedAt: new Date().toISOString(),
            restarts: 0,
          },
          alreadyRunning: false,
        };
      },
      stream: (stream) => {
        void (async () => {
          await stream.respond(200, [['content-type', 'application/json']]);
          await stream.write(JSON.stringify({ name: 'Author', url: 'http://127.0.0.1:9' }));
          await stream.end();
        })();
      },
    });
    await settle();
    const rt = new RemoteAgentRuntime({
      hub: b!.hub,
      orgId: ORG,
      ids: { next: (p) => `${p}_1` },
      endpoints: () => ({ mcp: 'http://127.0.0.1:1', events: 'http://127.0.0.1:2' }),
      sweepEveryMs: 0,
    });
    const agent = await rt.spawn({
      definition: {
        id: 'author/default',
        role: 'author',
        name: 'Author',
        description: 'Writes',
        backend: { wrapper: 'a2a-demo' },
      },
      workspace: { mode: 'shared', key: 'run_1' },
      assignment: { runId: 'run_1' },
      systemPrompt: 'Be brief',
      orgId: ORG as OrgId,
    } as never);
    expect(agent).toMatchObject({ runnerId: 'rnr_one', status: 'idle' });
    expect(spawned).toEqual(['agent.spawn:agt_1']);
    expect(agent.card).toMatchObject({ name: 'Author' });
    await rt.shutdown(); // stops the agent through the same path, before the runner goes
  });
});

describe('a call between agents on different runners, when the replicas are different too', () => {
  const RUN = 'run_1';
  const CALLER = 'agt_Lead1';
  const CALLEE = 'agt_Coder1';
  const bindAgent = (hub: RunnerHub, agentInstanceId: string, runnerId: string, peers?: string[]) =>
    hub.bind({
      agentInstanceId,
      runnerId,
      orgId: ORG,
      runId: RUN,
      endpoints: [],
      digest: `sha256:${'a'.repeat(64)}`,
      secretRefs: [],
      credentials: {},
      ...(peers ? { peers } : {}),
    });
  const open = (link: RunnerLink, body: string) => {
    const s = link.openStream({
      target: { kind: 'agent', agentInstanceId: CALLEE as `agt_${string}` },
      binding: { runId: RUN as `run_${string}`, agentInstanceId: CALLER as `agt_${string}` },
      method: 'POST',
      path: '/',
      headers: [['content-type', 'application/json']],
      requestId: 'req-relay-1-xxxxxxxx',
      replay: 'never',
    });
    s.done.catch(() => undefined);
    void s.write(body).then(() => s.end());
    return s;
  };
  const message = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'message/stream',
    params: {
      message: { messageId: 'msg-x', role: 'user', parts: [{ kind: 'text', text: 'go' }] },
    },
  });

  it('is relayed by the replica that drives the run, between runners held by two others, and an answer that breaks off is uncertain, never sent again', async () => {
    const {
      replicas: [a, b, c],
      owners,
    } = await replicas(['rep_a', 'rep_b', 'rep_c'], { sessionTtlMs: 40 });
    owners.set(RUN, 'rep_b');
    // The caller's runner is held by A, the callee's by C, and B drives the run and holds both agents' records.
    const caller = new RunnerLink({
      connect: memoryConnector((t) =>
        a!.hub.accept(t, { orgId: ORG, runnerId: 'rnr_hosted', kind: 'client' }),
      ),
      runner: { id: 'rnr_hosted' as `rnr_${string}`, kind: 'client', version: '1.0.0' },
      capabilities,
      features: [RELAY_AGENT_FEATURE],
    });
    links.push(caller);
    await caller.start();
    const pipes: MemoryPipe[] = [];
    let offline = false;
    const dial = memoryConnector(
      (t) => c!.hub.accept(t, { orgId: ORG, runnerId: 'rnr_laptop', kind: 'client' }),
      { onPipe: (p) => pipes.push(p) },
    );
    const seen: string[] = [];
    const callee = new RunnerLink({
      connect: () => (offline ? Promise.reject(new Error('offline')) : dial()),
      runner: { id: 'rnr_laptop' as `rnr_${string}`, kind: 'client', version: '1.0.0' },
      capabilities,
      features: [RELAY_AGENT_FEATURE],
      backoff: { initialMs: 5, maxMs: 20 },
      handlers: {
        stream: (st) =>
          void (async () => {
            seen.push(await st.body.text());
            await st.respond(200, [['content-type', 'text/event-stream']]);
            await st.write('data: {"kind":"status-update"}\n\n');
            // ...and the answer never ends: the runner's link is lost mid-answer.
          })().catch(() => undefined),
      },
    });
    links.push(callee);
    await callee.start();
    await settle(50);
    bindAgent(b!.hub, CALLER, 'rnr_hosted', [CALLEE]);
    bindAgent(b!.hub, CALLEE, 'rnr_laptop');

    const s = open(caller, message);
    const res = await s.response;
    expect(res.status).toBe(200);
    for (let i = 0; i < 100 && seen.length === 0; i++) await settle(10);
    expect(seen).toEqual([message]);

    // The callee's link goes and stays away longer than C keeps the session: the answer cannot be finished.
    offline = true;
    pipes.at(-1)!.disconnect();
    const e = await res.body.text().then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(StreamAbortedError);
    // Uncertain: the caller is told the connection was lost, and not that nothing was delivered.
    expect(e).toMatchObject({ code: 'stream_lost', byPeer: true });
    expect((e as StreamAbortedError).dispatched).toBeUndefined();
    // The same message is not sent again, by this caller or through any replica.
    offline = false;
    await settle(120);
    expect(() => open(caller, message)).toThrow(/already opened|replay/i);
    expect(seen).toHaveLength(1);
  });
});
