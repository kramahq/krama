import type { SpawnSpec } from '@kramahq/engine';
import { RunnerLink, StreamAbortedError, memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOUND_BY_RUNNER,
  RunnerHub,
  SpawnMappingError,
  agentAddress,
  classifyA2A,
  rewriteCard,
  toSpawnParams,
  type HubEndpointRequest,
} from '../src/index.js';

const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};
const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

async function runner(hub: RunnerHub, id: string, orgId = 'org_local'): Promise<RunnerLink> {
  const link = new RunnerLink({
    connect: memoryConnector((t) => hub.accept(t, { orgId, runnerId: id, kind: 'client' })),
    runner: { id: id as `rnr_${string}`, kind: 'client', version: '1.0.0' },
    capabilities,
  });
  links.push(link);
  await link.start();
  return link;
}

describe('calls from agents: the hub serves only the agents it started on that runner for that run', () => {
  const setup = async () => {
    const seen: HubEndpointRequest[] = [];
    const hub = new RunnerHub({
      endpoints: {
        mcp: async (req) => {
          seen.push(req);
          return {
            status: 200,
            headers: [['content-type', 'application/json']],
            body: (async function* () {
              yield new TextEncoder().encode('{"ok":true}');
            })(),
          };
        },
      },
    });
    const a = await runner(hub, 'rnr_a');
    const b = await runner(hub, 'rnr_b');
    hub.bind({
      agentInstanceId: 'agt_A1',
      runnerId: 'rnr_a',
      orgId: 'org_local',
      runId: 'run_1',
      endpoints: ['mcp'],
      digest: `sha256:${'a'.repeat(64)}`,
      secretRefs: [],
      credentials: { mcp: 'tok-a1' },
    });
    return { hub, a, b, seen };
  };
  let n = 0;
  const call = (
    link: RunnerLink,
    binding: { runId: string; agentInstanceId: string },
    endpoint: 'mcp' | 'events' = 'mcp',
  ) => {
    const s = link.openStream({
      target: { kind: 'endpoint', endpoint },
      binding: binding as never,
      method: 'POST',
      path: endpoint === 'mcp' ? '/mcp' : '/agent-events',
      headers: [['content-type', 'application/json']],
      requestId: `req-${++n}-xxxxxxxx`,
      replay: endpoint === 'mcp' ? 'never' : 'idempotent',
    });
    void s.write('{}').then(() => s.end());
    return s.response;
  };
  const refused = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(StreamAbortedError);
    return {
      code: (e as StreamAbortedError).code,
      dispatched: (e as StreamAbortedError).dispatched,
    };
  };

  it('serves its own agent, with the credential the hub kept (none crossed the link)', async () => {
    const { a, seen } = await setup();
    const res = await call(a, { runId: 'run_1', agentInstanceId: 'agt_A1' });
    expect(res.status).toBe(200);
    expect(await res.body.text()).toBe('{"ok":true}');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.binding).toMatchObject({ runId: 'run_1', runnerId: 'rnr_a' });
    expect(seen[0]!.binding.credentials.mcp).toBe('tok-a1');
  });

  it('refuses another run, another runner, an endpoint not granted and a stopped agent, before anything is served', async () => {
    const { hub, a, b, seen } = await setup();
    expect(await refused(call(a, { runId: 'run_2', agentInstanceId: 'agt_A1' }))).toEqual({
      code: 'binding_invalid',
      dispatched: false,
    });
    expect(await refused(call(b, { runId: 'run_1', agentInstanceId: 'agt_A1' }))).toEqual({
      code: 'binding_invalid',
      dispatched: false,
    });
    expect(await refused(call(a, { runId: 'run_1', agentInstanceId: 'agt_nobody' }))).toEqual({
      code: 'binding_invalid',
      dispatched: false,
    });
    expect(await refused(call(a, { runId: 'run_1', agentInstanceId: 'agt_A1' }, 'events'))).toEqual(
      {
        code: 'not_allowed',
        dispatched: false,
      },
    );
    hub.setStopped('agt_A1', true);
    expect((await refused(call(a, { runId: 'run_1', agentInstanceId: 'agt_A1' }))).code).toBe(
      'binding_invalid',
    );
    expect(seen).toEqual([]);
  });

  it('keeps its registry of runners, their organisation and kind', async () => {
    const { hub } = await setup();
    await runner(hub, 'rnr_c', 'org_other');
    expect(
      hub
        .runners({ orgId: 'org_local' })
        .map((r) => r.runnerId)
        .sort(),
    ).toEqual(['rnr_a', 'rnr_b']);
    expect(hub.runner('rnr_c')).toMatchObject({
      orgId: 'org_other',
      kind: 'client',
      connected: true,
    });
  });

  it('closes a revoked runner at once, without a way back, and leaves the others', async () => {
    const { hub } = await setup();
    const a = await runner(hub, 'rnr_a2');
    expect(hub.revoke('rnr_a2')).toBe(true);
    // The runner is told it was revoked: it stops trying, and the hub no longer lists it.
    for (let i = 0; i < 50 && a.state !== 'stopped'; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(a.state).toBe('stopped');
    expect(hub.runner('rnr_a2')).toBeUndefined();
    expect(() => hub.sessionOf('rnr_a2')).toThrow(/not connected/);
    expect(hub.runner('rnr_b')?.connected).toBe(true);
    expect(hub.revoke('rnr_a2')).toBe(false); // nothing left to end: not an error
  });
});

describe('a SpawnSpec as the protocol spawn', () => {
  const MCP = 'http://127.0.0.1:5000';
  const EVENTS = 'http://127.0.0.1:6000';
  const spec = (over: Partial<SpawnSpec> = {}): SpawnSpec =>
    ({
      definition: {
        id: 'author/default',
        role: 'author',
        name: 'Author',
        description: 'Writes',
        backend: { wrapper: 'a2a-demo', secrets: { VENDOR_TOKEN: 'vendor-token' } },
      },
      workspace: { mode: 'shared', key: 'run_1' },
      assignment: { runId: 'run_1' },
      systemPrompt: 'Be brief',
      mcp: {
        krama: {
          type: 'http',
          url: `${MCP}/mcp`,
          headers: { Authorization: 'Bearer ${KRAMA_MCP_TOKEN}' },
        },
      },
      overrides: {
        events: {
          enabled: true,
          transport: 'http',
          httpUrl: `${EVENTS}/agent-events`,
          httpHeaders: { Authorization: 'Bearer krm_evt_abcdefghijklmnopqrstuvwxyz' },
        },
        subAgents: {
          agents: [
            {
              name: 'reviewer',
              agentCardUrl: `${agentAddress('agt_Peer1')}/.well-known/agent-card.json`,
            },
          ],
        },
      },
      env: { KRAMA_MCP_TOKEN: 'krm_mcp_0123456789abcdefghijkl', A2A_MCP_PARENT_AGENT_ID: 'author' },
      ...over,
    }) as SpawnSpec;
  const ctx = {
    orgId: 'org_local',
    runId: 'run_1',
    agentInstanceId: 'agt_Me',
    endpoints: { mcp: MCP, events: EVENTS },
    leaseTtlMs: 60_000,
    agentOfHost: (host: string) => (host.startsWith('agt_peer1') ? 'agt_Peer1' : undefined),
  };

  it('names endpoints and peers by stand-in, keeps the credentials on the server and secrets by reference', () => {
    const m = toSpawnParams(spec(), ctx);
    const config = m.params.overlay.config as Record<string, never>;
    expect(config).toMatchObject({
      mcp: { krama: { url: 'krama-standin://endpoint/mcp/mcp' } },
      events: { httpUrl: 'krama-standin://endpoint/events/agent-events' },
      subAgents: {
        agents: [{ agentCardUrl: 'krama-standin://agent/agt_Peer1/.well-known/agent-card.json' }],
      },
    });
    expect((config as { events: Record<string, unknown> }).events.httpHeaders).toBeUndefined();
    expect(m.params.endpoints?.sort()).toEqual(['events', 'mcp']);
    expect(m.params.peers).toEqual([{ name: 'reviewer', agentInstanceId: 'agt_Peer1' }]);
    expect(m.params.env).toEqual({
      KRAMA_MCP_TOKEN: BOUND_BY_RUNNER,
      A2A_MCP_PARENT_AGENT_ID: 'author',
    });
    expect(m.params.secrets).toEqual([{ env: 'VENDOR_TOKEN', ref: 'vendor-token' }]);
    expect(m.credentials).toEqual({
      mcp: 'krm_mcp_0123456789abcdefghijkl',
      events: 'krm_evt_abcdefghijklmnopqrstuvwxyz',
    });
    expect(JSON.stringify(m.params)).not.toMatch(/krm_|127\.0\.0\.1/);
    // The same agent definition is the same bundle.
    expect(Buffer.from(m.bundle).equals(Buffer.from(toSpawnParams(spec(), ctx).bundle))).toBe(true);
  });

  it('sends the files a run was given by reference, and grants the artifacts endpoint they come through', () => {
    const inputs = [
      {
        artifactId: 'art_1',
        name: 'brief.txt',
        mediaType: 'text/plain',
        size: 9,
        sha256: 'a'.repeat(64),
      },
    ];
    const shared = toSpawnParams(spec(), { ...ctx, inputs });
    expect(shared.params.inputs).toEqual(inputs);
    expect(shared.params.endpoints?.sort()).toEqual(['artifacts', 'events', 'mcp']);
    // Only the run's shared workspace has an inputs folder; a private one is not given any.
    const isolated = toSpawnParams(spec({ workspace: { mode: 'isolated', key: 'run_1' } }), {
      ...ctx,
      inputs,
    });
    expect(isolated.params.inputs).toBeUndefined();
    expect(toSpawnParams(spec(), ctx).params.inputs).toBeUndefined();
  });

  it('refuses a value in the environment, a dangerous key and a key outside the allow-list', () => {
    expect(() => toSpawnParams(spec({ env: { VENDOR_TOKEN: 'tok' } }), ctx)).toThrow(
      SpawnMappingError,
    );
    expect(() =>
      toSpawnParams(spec({ overrides: { mcp: { local: { type: 'stdio', command: 'sh' } } } }), ctx),
    ).toThrow(/program/);
    expect(() => toSpawnParams(spec(), { ...ctx, overlayAllow: ['events', 'subAgents'] })).toThrow(
      /may not set "mcp"/,
    );
    expect(() =>
      toSpawnParams(spec(), { ...ctx, overlayAllow: ['events', 'subAgents', 'mcp'] }),
    ).not.toThrow();
  });
});

describe('A2A over the link: what may be opened again', () => {
  const body = (method: string) =>
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { message: { messageId: 'm-1' } } });

  it('sends, cancels and replies are `never`; the card, GetTask and SubscribeToTask are `idempotent`', () => {
    for (const m of [
      'SendStreamingMessage',
      'SendMessage',
      'message/stream',
      'CancelTask',
      'tasks/cancel',
    ])
      expect(classifyA2A('agt_1', 'POST', '/', body(m)).replay).toBe('never');
    for (const m of ['GetTask', 'SubscribeToTask', 'ListTasks', 'tasks/get', 'tasks/resubscribe'])
      expect(classifyA2A('agt_1', 'POST', '/', body(m)).replay).toBe('idempotent');
    expect(classifyA2A('agt_1', 'GET', '/.well-known/agent-card.json', undefined).replay).toBe(
      'idempotent',
    );
    expect(classifyA2A('agt_1', 'POST', '/a2a/rest/message:stream', '{}').replay).toBe('never');
    expect(classifyA2A('agt_1', 'POST', '/a2a/rest/tasks/t1:subscribe', undefined).replay).toBe(
      'idempotent',
    );
    expect(classifyA2A('agt_1', 'POST', '/', 'not json').replay).toBe('never');
  });

  it('names a send by its messageId, so the same message to the same agent is one request', () => {
    const a = classifyA2A('agt_1', 'POST', '/', body('SendStreamingMessage')).requestId;
    expect(classifyA2A('agt_1', 'POST', '/', body('SendStreamingMessage')).requestId).toBe(a);
    expect(classifyA2A('agt_2', 'POST', '/', body('SendStreamingMessage')).requestId).not.toBe(a);
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it('gives the card the hub address instead of the agent’s own', () => {
    const card = rewriteCard(
      {
        url: 'http://127.0.0.1:4100/',
        supportedInterfaces: [
          { url: 'http://127.0.0.1:4100/a2a/jsonrpc', protocolBinding: 'JSONRPC' },
        ],
      },
      agentAddress('agt_X'),
    );
    expect(card).toEqual({
      url: 'http://agt_x.agents.krama.invalid',
      supportedInterfaces: [
        { url: 'http://agt_x.agents.krama.invalid/a2a/jsonrpc', protocolBinding: 'JSONRPC' },
      ],
    });
  });
});

describe('artifacts by reference go through the hub like any call of an agent', () => {
  const setup = async () => {
    const seen: HubEndpointRequest[] = [];
    const hub = new RunnerHub({
      endpoints: {
        artifacts: async (req) => {
          seen.push(req);
          return {
            status: 200,
            headers: [['content-type', 'text/plain']],
            body: (async function* () {
              yield new TextEncoder().encode('artifact ');
              yield new TextEncoder().encode('bytes');
            })(),
          };
        },
      },
    });
    const a = await runner(hub, 'rnr_a');
    const b = await runner(hub, 'rnr_b');
    const agent = (id: string, endpoints: ('mcp' | 'artifacts')[], runId = 'run_1') =>
      hub.bind({
        agentInstanceId: id,
        runnerId: 'rnr_a',
        orgId: 'org_local',
        runId,
        endpoints,
        digest: `sha256:${'a'.repeat(64)}`,
        secretRefs: [],
        credentials: {},
      });
    agent('agt_A1', ['artifacts']);
    agent('agt_A2', ['mcp']);
    return { hub, a, b, seen };
  };
  let n = 0;
  const read = (link: RunnerLink, binding: { runId: string; agentInstanceId: string }) => {
    const s = link.openStream({
      target: { kind: 'endpoint', endpoint: 'artifacts' },
      binding: binding as never,
      method: 'GET',
      path: '/api/v1/artifacts/art_1/content?ticket=tk_once',
      headers: [],
      requestId: `art-${++n}-xxxxxxxx`,
      replay: 'idempotent',
      noBody: true,
    });
    return s.response;
  };
  const code = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(StreamAbortedError);
    return (e as StreamAbortedError).code;
  };

  it('streams the content to the agent whose spawn granted the endpoint, with the path and ticket as asked', async () => {
    const { a, seen } = await setup();
    const res = await read(a, { runId: 'run_1', agentInstanceId: 'agt_A1' });
    expect(res.status).toBe(200);
    expect(await res.body.text()).toBe('artifact bytes');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      endpoint: 'artifacts',
      method: 'GET',
      path: '/api/v1/artifacts/art_1/content?ticket=tk_once',
      binding: { agentInstanceId: 'agt_A1', runId: 'run_1', runnerId: 'rnr_a' },
    });
  });

  it('refuses another run, another runner, an agent that was not granted it, a stopped agent and a forgotten one', async () => {
    const { hub, a, b, seen } = await setup();
    expect(await code(read(a, { runId: 'run_2', agentInstanceId: 'agt_A1' }))).toBe(
      'binding_invalid',
    );
    expect(await code(read(b, { runId: 'run_1', agentInstanceId: 'agt_A1' }))).toBe(
      'binding_invalid',
    );
    expect(await code(read(a, { runId: 'run_1', agentInstanceId: 'agt_A2' }))).toBe('not_allowed');
    hub.setStopped('agt_A1', true);
    expect(await code(read(a, { runId: 'run_1', agentInstanceId: 'agt_A1' }))).toBe(
      'binding_invalid',
    );
    hub.setStopped('agt_A1', false);
    hub.unbind('agt_A1');
    expect(await code(read(a, { runId: 'run_1', agentInstanceId: 'agt_A1' }))).toBe(
      'binding_invalid',
    );
    expect(seen).toEqual([]);
  });

  it('grants the endpoint in a spawn when the control plane has an address for it', () => {
    const spec = {
      definition: {
        id: 'author/default',
        role: 'author',
        name: 'Author',
        description: 'Writes',
        backend: { wrapper: 'a2a-demo' },
      },
      workspace: { mode: 'shared', key: 'run_1' },
    } as SpawnSpec;
    const ctx = {
      orgId: 'org_local',
      runId: 'run_1',
      agentInstanceId: 'agt_Me',
      endpoints: { artifacts: 'http://127.0.0.1:3000' },
      leaseTtlMs: 60_000,
      agentOfHost: () => undefined,
    };
    expect(toSpawnParams(spec, ctx).params.endpoints).toEqual(['artifacts']);
    expect(toSpawnParams(spec, { ...ctx, endpoints: {} }).params.endpoints).toEqual([]);
  });
});
