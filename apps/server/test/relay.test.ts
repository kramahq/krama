/**
 * A native call across runners, through the server's own pieces (ADR-0035, "Placement is per agent"): the runtime starts
 * the callee on one runner and the caller on another, marks the callee as a peer to be relayed, and the hub relays the
 * caller's A2A call and writes it to the run's transcript.
 *
 * The fast half uses the runner's real stand-in, upstream and stream forwarder on the in-memory link, with the agents
 * played in this process. The slow half starts two real runners with an agent process each:
 *
 *   KRAMA_SLOW_TESTS=1 pnpm -F @kramahq/server exec vitest run test/relay.test.ts
 */
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import type { SpawnSpec, Transcript, TranscriptWrite } from '@kramahq/engine';
import {
  RemoteAgentError,
  RemoteAgentRuntime,
  RunnerHub,
  createRelayTap,
} from '@kramahq/runner-hub';
import { LinkUpstream, LinkedRunner, PeerStandIn, forwardAgentStream } from '@kramahq/runner-core';
import { RunnerLink, classifyA2A, memoryConnector } from '@kramahq/runner-link';
import { RELAY_AGENT_FEATURE, type SpawnParams } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeBackend } from '../../../runner/runner-core/test/fixtures/agent.js';

const FAKE = fileURLToPath(
  new URL('../../../runner/runner-core/test/fixtures/fake-agent.mjs', import.meta.url),
);
const slow = process.env.KRAMA_SLOW_TESTS === '1';
const ORG = 'org_acme';
const RUN = 'run_R1';
const HOSTED = 'rnr_hosted';
const LAPTOP = 'rnr_laptop';

const stops: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

/** A transcript that keeps what it is given, de-duplicated by the sender's event id as the real one is. */
function transcript() {
  const records: TranscriptWrite[] = [];
  const active: string[] = [];
  const seen = new Set<string>();
  const t: Transcript = {
    record: async (w) => {
      if (w.sourceEventId && seen.has(w.sourceEventId)) return;
      if (w.sourceEventId) seen.add(w.sourceEventId);
      records.push(w);
    },
    recordControl: async () => undefined,
    expectSink: () => undefined,
    noteActivity: (_run, agentId) => void active.push(agentId),
    closeRun: async () => undefined,
  };
  return { t, records, active };
}

const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [{ id: 'a2a-fake', installed: true, signedIn: true }],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};

const spec = (role: string, over: Partial<SpawnSpec> = {}): SpawnSpec =>
  ({
    definition: {
      id: `${role}/default`,
      role,
      name: role,
      description: role,
      backend: { wrapper: 'a2a-fake' },
    },
    orgId: ORG,
    workspace: { mode: 'isolated', key: RUN },
    assignment: { runId: RUN },
    placementKey: role,
    ...over,
  }) as SpawnSpec;

const calling = (callee: { url: string }): Partial<SpawnSpec> => ({
  overrides: {
    subAgents: {
      agents: [{ name: 'coder', agentCardUrl: `${callee.url}/.well-known/agent-card.json` }],
    },
  },
});

function control() {
  const log = transcript();
  const seenOrgs: string[] = [];
  const hub = new RunnerHub({
    relay: {
      waitMs: 50,
      tap: createRelayTap((_runId, orgId) => {
        seenOrgs.push(orgId);
        return orgId === ORG ? log.t : undefined;
      }),
    },
  });
  let n = 0;
  const runtime = new RemoteAgentRuntime({
    hub,
    orgId: ORG,
    ids: { next: (p) => `${p}_R${++n}` },
    endpoints: () => ({}),
    // Placement decided: the orchestrator is hosted, the coder is on the laptop.
    place: (s) => (s.placementKey === 'lead' ? HOSTED : LAPTOP),
    sweepEveryMs: 0,
    requestTimeoutMs: 300,
  });
  stops.push(async () => {
    await runtime.shutdown();
    hub.close();
  });
  return { hub, runtime, log, seenOrgs };
}

describe('a native call across runners, with the runners’ own stand-in and forwarder', () => {
  /** The called agent: an A2A listener on the laptop's loopback. */
  async function coder() {
    const got: { messageId: string; auth: string | undefined }[] = [];
    const server: Server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      if (req.url === '/.well-known/agent-card.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ name: 'Coder', url: `${origin}/a2a` }));
      }
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const rpc = JSON.parse(body) as { id: number; params: { message: { messageId: string } } };
        got.push({ messageId: rpc.params.message.messageId, auth: req.headers.authorization });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { kind: 'status-update', status: { state: 'working' } } })}\n\n`,
        );
        res.end(
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { kind: 'message', parts: [{ kind: 'text', text: 'done' }] } })}\n\n`,
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    stops.push(() => {
      server.closeAllConnections();
      server.close();
    });
    return { got, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  }

  /** A runner as far as the relay goes: spawns are recorded, and the real stand-in, upstream and forwarder do the rest. */
  async function runner(hub: RunnerHub, id: string, o: { features?: string[]; agentUrl?: string }) {
    const spawns: SpawnParams[] = [];
    const standIns = new Map<string, PeerStandIn>();
    const upstream = new LinkUpstream(() => undefined);
    const link = new RunnerLink({
      connect: memoryConnector((t) => hub.accept(t, { orgId: ORG, runnerId: id, kind: 'client' })),
      runner: { id: id as `rnr_${string}`, kind: 'client', version: '1.0.0' },
      capabilities,
      features: o.features ?? [RELAY_AGENT_FEATURE],
      backoff: { initialMs: 5, maxMs: 20 },
      handlers: {
        request: async (req) => {
          if (req.method === 'bundle.fetch') throw new Error('not needed');
          if (req.method === 'agent.spawn') {
            const p = req.params;
            spawns.push(p);
            for (const peer of p.peers.filter((x) => x.relay)) {
              const s = new PeerStandIn({
                callee: peer.agentInstanceId,
                handle: (r, signal) => {
                  const text = r.body.length ? Buffer.from(r.body).toString('utf8') : undefined;
                  return upstream.call(
                    {
                      ...r,
                      ...classifyA2A(peer.agentInstanceId, r.method, r.path, text),
                      binding: { runId: p.runId, agentInstanceId: p.agentInstanceId },
                      agentInstanceId: peer.agentInstanceId,
                    },
                    signal,
                  );
                },
              });
              await s.listen();
              standIns.set(peer.agentInstanceId, s);
            }
            return {
              agent: {
                agentInstanceId: p.agentInstanceId,
                runId: p.runId,
                digest: p.bundle.digest,
                backend: p.backend,
                role: p.role,
                status: 'idle',
                startedAt: new Date().toISOString(),
              },
            };
          }
          if (req.method === 'agent.list') return { agents: [] };
          if (req.method === 'agent.stop') return { stopped: true };
          throw new Error(req.method);
        },
        stream: (s) =>
          void (o.agentUrl
            ? forwardAgentStream(s, o.agentUrl)
            : Promise.resolve(s.abort('agent_not_found', { dispatched: false }))),
      },
    });
    upstream.attach(link);
    stops.push(async () => {
      for (const s of standIns.values()) await s.close();
      link.close();
    });
    await link.start();
    return { link, spawns, standIns };
  }

  const message = (messageId: string) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'message/stream',
      params: { message: { messageId, role: 'user', parts: [{ kind: 'text', text: 'go' }] } },
    });

  it('completes, is written to the run’s transcript once, and does not leave twice when the agent repeats it', async () => {
    const { hub, runtime, log, seenOrgs } = control();
    const agent = await coder();
    const hosted = await runner(hub, HOSTED, {});
    const laptop = await runner(hub, LAPTOP, { agentUrl: agent.url });

    const callee = await runtime.spawn(spec('coder'));
    const caller = await runtime.spawn(spec('lead', calling(callee)));
    expect(callee.runnerId).toBe(LAPTOP);
    expect(caller.runnerId).toBe(HOSTED);
    // The caller's runner was told the peer is elsewhere, and by reference only; the callee's was told nothing new.
    expect(hosted.spawns[0]!.peers).toEqual([
      { name: 'coder', agentInstanceId: callee.id, relay: true },
    ]);
    expect(JSON.stringify(hosted.spawns[0]!.overlay)).toContain(
      `krama-standin://agent/${callee.id}/`,
    );
    expect(JSON.stringify(hosted.spawns[0])).not.toContain('agents.krama.invalid');
    expect(laptop.spawns[0]!.peers).toEqual([]);
    expect(hub.binding(caller.id)!.peers).toEqual([callee.id]);

    // What the calling agent does: read the peer's card at the address in its config, then send to the address in it.
    const standIn = hosted.standIns.get(callee.id)!.origin;
    const card = (await (await fetch(`${standIn}/.well-known/agent-card.json`)).json()) as {
      url: string;
    };
    expect(card.url).toBe(`${standIn}/a2a`);
    const send = () =>
      fetch(card.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer agent-held-token' },
        body: message('msg-native-1'),
      });
    const res = await send();
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"text":"done"');
    // No credential went from one agent to the other.
    expect(agent.got).toEqual([{ messageId: 'msg-native-1', auth: undefined }]);

    await until(() => log.records.length >= 3);
    const of = (kind: string) => log.records.filter((r) => r.kind === kind);
    expect(of('a2a.request')).toHaveLength(1);
    expect(of('a2a.frame')).toHaveLength(2);
    const request = of('a2a.request')[0]!;
    expect(request).toMatchObject({
      runId: RUN,
      source: 'gateway-tap',
      actor: { type: 'agent', id: caller.id },
      correlation: { orgId: ORG, callerAgentId: caller.id, calleeAgentId: callee.id },
      payload: {
        via: 'runner-relay',
        orgId: ORG,
        caller: { agentInstanceId: caller.id, runnerId: HOSTED },
        callee: { agentInstanceId: callee.id, runnerId: LAPTOP },
        rpc: 'message/stream',
        messageId: 'msg-native-1',
        replay: 'never',
      },
    });
    expect(of('a2a.frame')[0]!.actor).toMatchObject({ type: 'agent', id: callee.id });
    expect(log.active).toEqual([callee.id]);
    expect(new Set(seenOrgs)).toEqual(new Set([ORG]));

    // The agent sends the same message again: it does not leave its runner, and nothing new is recorded as a request.
    const again = await send();
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { message: string } }).error.message).toMatch(
      /not sent a second time/,
    );
    expect(agent.got).toHaveLength(1);
    expect(of('a2a.request')).toHaveLength(1);
  });

  it('tells the calling agent plainly when the callee’s runner is away, and delivers nothing', async () => {
    const { hub, runtime, log } = control();
    const agent = await coder();
    const hosted = await runner(hub, HOSTED, {});
    const laptop = await runner(hub, LAPTOP, { agentUrl: agent.url });
    const callee = await runtime.spawn(spec('coder'));
    await runtime.spawn(spec('lead', calling(callee)));
    laptop.link.close();
    await until(() => hub.runner(LAPTOP)?.connected === false);

    const standIn = hosted.standIns.get(callee.id)!.origin;
    const res = await fetch(`${standIn}/a2a`, { method: 'POST', body: message('msg-away') });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    const body = (await res.json()) as {
      error: { message: string; data: { outcome: string; code: string } };
    };
    expect(body.error.data).toMatchObject({
      outcome: 'not_delivered',
      code: 'upstream_unreachable',
    });
    expect(body.error.message).toMatch(
      /rnr_laptop\) is away\. The run waits for it for up to 15 more minutes.* Nothing was delivered/,
    );
    expect(agent.got).toEqual([]);
    await until(() => log.records.some((r) => r.kind === 'a2a.refused'));
    expect(log.records.filter((r) => r.kind === 'a2a.request')).toEqual([]);
  });

  it('does not start a caller on a runner that cannot ask for the relay, and says what to do', async () => {
    const { hub, runtime } = control();
    await runner(hub, HOSTED, { features: [] });
    await runner(hub, LAPTOP, {});
    const callee = await runtime.spawn(spec('coder'));
    const e = await runtime.spawn(spec('lead', calling(callee))).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RemoteAgentError);
    expect((e as RemoteAgentError).code).toBe('unavailable');
    expect((e as Error).message).toMatch(
      /lead calls coder on another runner, and runner rnr_hosted cannot do that \(it lacks relay\.agent\)/,
    );
    expect(hub.binding(callee.id)).toBeDefined();
    expect(hub.bindingsOfRun(RUN)).toHaveLength(1);
  });
});

describe.skipIf(!slow)('a native call across two real runners, each with an agent process', () => {
  it('reaches the other machine’s agent through the hub, and the transcript has it once', async () => {
    const { hub, runtime, log } = control();
    const dir = mkdtempSync(join(tmpdir(), 'krama relay e2e '));
    const catalog = new BackendRegistry();
    catalog.register(fakeBackend(), 'user');
    const start = async (id: `rnr_${string}`) => {
      let n = 0;
      const r = new LinkedRunner({
        runtime: {
          catalog,
          ids: { next: (p) => `${p}_${id}_${++n}` },
          clock: { now: () => new Date() },
          secrets: { resolve: async () => undefined },
          dataDir: join(dir, id),
          resolveCommand: () => ({ command: process.execPath, args: [FAKE] }),
          ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
          restart: { max: 0, backoffMs: 5 },
          health: { intervalMs: 0, timeoutMs: 1000, maxFailures: 3 },
          stopGraceMs: 1500,
        },
        connect: memoryConnector((t) =>
          hub.accept(t, { orgId: ORG, runnerId: id, kind: 'client' }),
        ),
        runner: { id, kind: 'client', version: '0.0.0' },
        capabilities,
        backoff: { initialMs: 10, maxMs: 100 },
      });
      stops.push(() => r.shutdown());
      await r.start();
      return r;
    };
    const hosted = await start(HOSTED);
    const laptop = await start(LAPTOP);
    stops.push(() =>
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
    );

    const callee = await runtime.spawn(spec('coder'));
    const caller = await runtime.spawn(spec('lead', calling(callee)));
    const local = (r: LinkedRunner, id: string) => r.core.list().find((a) => a.id === id)!.url;
    const standIn = hosted.core.peerStandIns(caller.id)[callee.id]!;

    // The orchestrator's process calls its sub-agent, as native delegation does.
    const did = (await (
      await fetch(`${local(hosted, caller.id)}/debug/peer?messageId=msg-e2e-1&text=ship%20it`)
    ).json()) as { target: string; send: { status: number; body: string } };
    expect(did.target).toBe(`${standIn}/a2a`);
    expect(did.send.status).toBe(200);
    expect(did.send.body).toContain('coder got: ship it');

    const got = (await (await fetch(`${local(laptop, callee.id)}/debug/received`)).json()) as {
      received: { params: { message: { messageId: string } } }[];
    };
    expect(got.received.map((r) => r.params.message.messageId)).toEqual(['msg-e2e-1']);
    await until(() => log.records.some((r) => r.kind === 'a2a.response'));
    expect(log.records.filter((r) => r.kind === 'a2a.request')).toHaveLength(1);
    expect(log.records.find((r) => r.kind === 'a2a.request')!.payload).toMatchObject({
      caller: { agentInstanceId: caller.id, runnerId: HOSTED },
      callee: { agentInstanceId: callee.id, runnerId: LAPTOP },
      messageId: 'msg-e2e-1',
    });

    // The laptop goes away: the orchestrator's next call is refused undelivered, and its process is told so.
    await laptop.shutdown();
    await until(() => hub.runner(LAPTOP)?.connected === false);
    const away = (await (
      await fetch(`${local(hosted, caller.id)}/debug/peer?messageId=msg-e2e-2`)
    ).json()) as { card: { status: number; body: string } };
    expect(away.card.status).toBe(503);
    expect(away.card.body).toContain('not_delivered');
  }, 60_000);
});
