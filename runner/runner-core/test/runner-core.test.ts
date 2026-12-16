import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry, type RuntimeSpawnSpec } from '@kramahq/agent-runtime';
import { classifyA2A } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InProcessUpstream,
  RunnerCore,
  RunnerError,
  json,
  type AgentCallRequest,
  type EndpointRequest,
  type OutgoingFrame,
  type RunnerCoreOptions,
} from '../src/index.js';
import { definition, fakeBackend } from './fixtures/agent.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));
const dirs: string[] = [];
const cores: RunnerCore[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama runner core '));
  dirs.push(d);
  return d;
};

afterEach(async () => {
  for (const c of cores.splice(0)) await c.shutdown();
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* a child that has just stopped may still hold it on Windows */
    }
  }
});

let n = 0;
const ids = {
  next: <P extends string>(p: P): `${P}_${string}` => `${p}_${String(++n).padStart(6, '0')}`,
};
const clock = { now: () => new Date('2026-12-16T10:00:00.000Z') };

interface Rig {
  core: RunnerCore;
  upstream: InProcessUpstream;
  /** What reached the control plane's endpoints. */
  received: EndpointRequest[];
  frames: OutgoingFrame[];
  dir: string;
}

function rig(over: Partial<RunnerCoreOptions> = {}): Rig {
  const dir = tmp();
  const catalog = new BackendRegistry();
  catalog.register(fakeBackend(), 'user');
  const received: EndpointRequest[] = [];
  const frames: OutgoingFrame[] = [];
  const upstream = new InProcessUpstream({
    endpoints: {
      events: async (r) => {
        received.push(r);
        return json(202, { status: 'accepted' });
      },
      mcp: async (r) => {
        received.push(r);
        return {
          status: 200,
          headers: [
            ['content-type', 'text/event-stream'],
            ['mcp-session-id', 'sess-1'],
          ],
          body: (async function* () {
            yield new TextEncoder().encode('event: message\ndata: {"jsonrpc":"2.0","id":1,');
            yield new TextEncoder().encode('"result":{"content":[]}}\n\n');
          })(),
        };
      },
    },
  });
  const core = new RunnerCore({
    runtime: {
      catalog,
      ids,
      clock,
      secrets: { resolve: async () => undefined },
      dataDir: dir,
      resolveCommand: () => ({ command: process.execPath, args: [FAKE] }),
      ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      restart: { max: 0, backoffMs: 5 },
      health: { intervalMs: 0, timeoutMs: 1000, maxFailures: 3 },
      stopGraceMs: 1500,
    },
    upstream,
    publish: (f) => {
      frames.push(f);
      return f;
    },
    retry: { initialMs: 20, maxMs: 100 },
    ...over,
  });
  cores.push(core);
  return { core, upstream, received, frames, dir };
}

/** A spawn whose config names the event sink and the MCP endpoint through stand-ins, as the control plane writes it. */
const spec = (over: Partial<RuntimeSpawnSpec> = {}): RuntimeSpawnSpec => ({
  definition: definition(),
  workspace: { mode: 'isolated', key: 'run_1' },
  overrides: {
    events: {
      enabled: true,
      transport: 'http',
      httpUrl: 'krama-standin://endpoint/events/agent-events',
    },
    mcp: { krama: { type: 'http', url: 'krama-standin://endpoint/mcp/mcp' } },
  },
  ...over,
});

const debug = async (url: string, path = '/debug') =>
  (await (await fetch(`${url}${path}`)).json()) as Record<string, unknown> & {
    status: number;
    headers: Record<string, string>;
    body: string;
    config: Record<string, Record<string, unknown>>;
  };

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

/** Spool retries, waits and restarts take seconds each: they run with KRAMA_SLOW_TESTS=1, as CI and releases do. */
const slow = process.env.KRAMA_SLOW_TESTS === '1';
const slowIt = it.skipIf(!slow);

describe('runner core', () => {
  it('starts an agent whose config names loopback stand-ins instead of stand-in references', async () => {
    const { core } = rig();
    const agent = await core.spawn({
      runId: 'run_1',
      spec: spec(),
      endpoints: ['mcp', 'events'],
    });
    expect(agent.status).toBe('idle');
    expect(agent.runId).toBe('run_1');
    expect(agent.standIn).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const { config } = await debug(agent.url);
    expect(JSON.stringify(config)).not.toContain('krama-standin://');
    expect(config.events!.httpUrl).toBe(`${agent.standIn}/agent-events`);
    expect((config.mcp!.krama as { url: string }).url).toBe(`${agent.standIn}/mcp`);
    expect(core.list().map((a) => [a.id, a.runId])).toEqual([[agent.id, 'run_1']]);
  });

  it("forwards an agent's MCP call with the runner's binding, no credentials, and streams the answer back", async () => {
    const { core, received } = rig();
    const agent = await core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['mcp', 'events'] });
    const answer = await debug(agent.url, '/debug/mcp');
    expect(answer.status).toBe(200);
    expect(answer.headers['mcp-session-id']).toBe('sess-1');
    expect(answer.body).toBe(
      'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[]}}\n\n',
    );
    const call = received.find((r) => r.endpoint === 'mcp')!;
    expect(call.binding).toEqual({ runId: 'run_1', agentInstanceId: agent.id });
    expect(call).toMatchObject({ method: 'POST', path: '/mcp', replay: 'never' });
    expect(call.headers.map(([k]) => k)).not.toContain('authorization');
    expect(call.headers.map(([k]) => k)).not.toContain('cookie');
    expect(JSON.parse(new TextDecoder().decode(call.body))).toMatchObject({ method: 'tools/call' });
  });

  it('gives an agent a loopback stand-in for a peer on another runner, and sends its calls to the control plane to relay', async () => {
    const calls: AgentCallRequest[] = [];
    const frames: OutgoingFrame[] = [];
    const { core } = rig({
      upstream: new InProcessUpstream({
        endpoints: {},
        // The control plane's relay, standing in for the peer's runner.
        agents: async (r) => {
          calls.push(r);
          return r.method === 'GET'
            ? json(200, { name: 'Reviewer', url: 'http://127.0.0.1:4777/a2a' })
            : json(200, { jsonrpc: '2.0', id: 1, result: { kind: 'message' } });
        },
      }),
      publish: (f) => {
        frames.push(f);
        return f;
      },
    });
    const peer = 'agt_Reviewer9';
    const agent = await core.spawn({
      runId: 'run_1',
      spec: spec({
        overrides: {
          subAgents: {
            agents: [
              {
                name: 'reviewer',
                agentCardUrl: `krama-standin://agent/${peer}/.well-known/agent-card.json`,
              },
            ],
          },
        },
      }),
      peers: [peer],
      relayPeers: [peer],
    });
    const address = core.peerStandIns(agent.id)[peer]!;
    expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const { config } = await debug(agent.url);
    expect((config.subAgents!.agents as { agentCardUrl: string }[])[0]!.agentCardUrl).toBe(
      `${address}/.well-known/agent-card.json`,
    );

    // The agent reads the peer's card and sends it a message at the address the card gives: both come here.
    const did = (await debug(agent.url, '/debug/peer?messageId=m-77')) as unknown as {
      target: string;
      send: { status: number };
    };
    expect(did.target).toBe(`${address}/a2a`);
    expect(did.send.status).toBe(200);
    expect(calls.map((c) => [c.method, c.path, c.replay])).toEqual([
      ['GET', '/.well-known/agent-card.json', 'idempotent'],
      ['POST', '/a2a', 'never'],
    ]);
    expect(calls[1]).toMatchObject({
      binding: { runId: 'run_1', agentInstanceId: agent.id },
      agentInstanceId: peer,
      requestId: classifyA2A(peer, 'POST', '/a2a', new TextDecoder().decode(calls[1]!.body))
        .requestId,
    });
    expect(calls[1]!.headers.map(([k]) => k)).not.toContain('authorization');
    // What one agent says to another leaves through the one publishing function too.
    expect(frames.filter((f) => f.kind === 'agent.call')).toHaveLength(2);

    await core.stop(agent.id);
    await expect(fetch(`${address}/`)).rejects.toThrow();
  });

  it('refuses a peer on another runner when its control plane cannot relay', async () => {
    const { core } = rig();
    await expect(
      core.spawn({
        runId: 'run_1',
        spec: spec(),
        endpoints: ['mcp', 'events'],
        peers: ['agt_Far1'],
        relayPeers: ['agt_Far1'],
      }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it("reads an artifact by reference through the agent's stand-in, as a read that may be repeated, and only if granted", async () => {
    const bytes = new TextEncoder().encode('artifact bytes');
    const seen: EndpointRequest[] = [];
    const { core } = rig({
      upstream: new InProcessUpstream({
        endpoints: {
          artifacts: async (r) => {
            seen.push(r);
            return {
              status: 200,
              headers: [['content-type', 'text/plain']],
              body: (async function* () {
                yield bytes;
              })(),
            };
          },
        },
      }),
    });
    const granted = await core.spawn({
      runId: 'run_1',
      spec: spec({ overrides: {} }),
      endpoints: ['artifacts'],
    });
    const url = `${granted.standIn}/api/v1/artifacts/art_1/content?ticket=tk_once`;
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('artifact bytes');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      endpoint: 'artifacts',
      method: 'GET',
      path: '/api/v1/artifacts/art_1/content?ticket=tk_once',
      replay: 'idempotent',
      binding: { runId: 'run_1', agentInstanceId: granted.id },
    });
    // Anything else of the control plane's API, and anything but a read, is not served.
    expect((await fetch(`${granted.standIn}/api/v1/runs`)).status).toBe(404);
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBeGreaterThanOrEqual(400);
    expect(seen).toHaveLength(1);

    // An agent started without the endpoint has no way to it.
    const other = await core.spawn({
      runId: 'run_1',
      spec: spec({ instanceId: 'agt_other' }),
      endpoints: ['events', 'mcp'],
    });
    expect((await fetch(`${other.standIn}/api/v1/artifacts/art_1/content?ticket=t`)).status).toBe(
      404,
    );
    expect(seen).toHaveLength(1);
  });

  it('keeps events in the spool while the control plane is away and sends them in order when it is back', async () => {
    const { core, upstream, received } = rig();
    const agent = await core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['events', 'mcp'] });
    upstream.setAvailable(false);
    for (const i of [1, 2, 3])
      expect((await debug(agent.url, `/debug/emit?n=${i}`)).status).toBe(202);
    expect(received).toHaveLength(0);
    expect(core.stats().spool).toMatchObject({ queued: 3, accepted: 3, refused: 0 });

    upstream.setAvailable(true);
    await until(() => received.length === 3);
    const events = received.map((r) => JSON.parse(new TextDecoder().decode(r.body)).data.n);
    expect(events).toEqual([1, 2, 3]);
    expect(received.every((r) => r.replay === 'idempotent' && r.endpoint === 'events')).toBe(true);
    expect(new Set(received.map((r) => r.requestId)).size).toBe(3);
    expect(core.stats()).toMatchObject({ delivered: 3, rejected: 0, spool: { queued: 0 } });
  });

  it('answers an agent’s event only once the control plane has it, while the control plane is reachable', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const received: number[] = [];
    const { core } = rig({
      upstream: new InProcessUpstream({
        endpoints: {
          events: async (r) => {
            await gate;
            received.push(JSON.parse(new TextDecoder().decode(r.body)).data.n);
            return json(202, {});
          },
        },
      }),
    });
    const agent = await core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['events', 'mcp'] });
    let answered = false;
    const call = debug(agent.url, '/debug/emit?n=9').then((r) => ((answered = true), r));
    await new Promise((r) => setTimeout(r, 100));
    expect(answered).toBe(false);
    release();
    expect((await call).status).toBe(202);
    expect(received).toEqual([9]);
  });

  it('refuses an event when the spool is full, so the agent sees it', async () => {
    const { core, upstream } = rig({ spool: { maxEntries: 1 } });
    const agent = await core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['events', 'mcp'] });
    upstream.setAvailable(false);
    expect((await debug(agent.url, '/debug/emit?n=1')).status).toBe(202);
    expect((await debug(agent.url, '/debug/emit?n=2')).status).toBe(503);
    expect(core.stats().spool).toMatchObject({ queued: 1, refused: 1 });
  });

  slowIt('sends a spooled event again after the control plane failed on it', async () => {
    let fail = 2;
    const received: number[] = [];
    const { core } = rig({
      upstream: new InProcessUpstream({
        endpoints: {
          events: async (r) => {
            if (fail-- > 0) return json(500, { error: 'busy' });
            received.push(JSON.parse(new TextDecoder().decode(r.body)).data.n);
            return json(202, {});
          },
        },
      }),
    });
    const agent = await core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['events', 'mcp'] });
    await debug(agent.url, '/debug/emit?n=7');
    await until(() => received.length === 1);
    expect(received).toEqual([7]);
  });

  slowIt('lets an MCP call wait for the control plane, up to a limit', async () => {
    const { core, upstream } = rig({ upstreamWaitMs: 300 });
    const agent = await core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['mcp', 'events'] });
    upstream.setAvailable(false);
    expect((await debug(agent.url, '/debug/mcp')).status).toBe(503);

    const pending = debug(agent.url, '/debug/mcp');
    setTimeout(() => upstream.setAvailable(true), 100);
    expect((await pending).status).toBe(200);
  });

  it('passes every outgoing frame through the publish function, and sends what it returns', async () => {
    const seen: string[] = [];
    const { core, received, upstream } = rig({
      publish: (f) => {
        seen.push(
          f.kind === 'agent.status' ? `${f.event.type}:${f.event.runId}` : f.request.endpoint,
        );
        if (f.kind !== 'endpoint.request') return f;
        const masked = new TextDecoder().decode(f.request.body).replace(/"n":\d+/, '"n":0');
        return { ...f, request: { ...f.request, body: new TextEncoder().encode(masked) } };
      },
    });
    const agent = await core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['events', 'mcp'] });
    upstream.setAvailable(false);
    await debug(agent.url, '/debug/emit?n=42');
    upstream.setAvailable(true);
    await until(() => received.length === 1);
    await debug(agent.url, '/debug/mcp');
    expect(JSON.parse(new TextDecoder().decode(received[0]!.body)).data.n).toBe(0);
    expect(seen).toEqual(['agent.spawned:run_1', 'agent.idle:run_1', 'events', 'mcp']);
    // Status reached the control plane with the run it belongs to.
    expect(upstream.events.map((e) => [e.type, e.status, e.runId])).toEqual([
      ['agent.spawned', 'starting', 'run_1'],
      ['agent.idle', 'idle', 'run_1'],
    ]);
  });

  slowIt('keeps an agent’s stand-in across a restart, so its config stays right', async () => {
    const { core, received } = rig();
    const agent = await core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['events', 'mcp'] });
    const again = await core.restart(agent.id);
    expect(again.standIn).toBe(agent.standIn);
    expect(again.pid).not.toBe(agent.pid);
    expect((await debug(again.url, '/debug/emit?n=5')).status).toBe(202);
    await until(() => received.length === 1);
    expect(received[0]!.binding).toEqual({ runId: 'run_1', agentInstanceId: agent.id });
  });

  it('refuses references the spawn does not grant, before anything starts', async () => {
    const { core } = rig();
    await expect(
      core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['events'] }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(core.runtime.list()).toEqual([]);
  });

  slowIt(
    'gives an agent the address of a peer of the same run on this runner, and no other',
    async () => {
      const { core } = rig();
      const a = await core.spawn({
        runId: 'run_1',
        spec: spec({ overrides: {} }),
      });
      const peerRef = `krama-standin://agent/${a.id}/.well-known/agent-card.json`;
      const b = await core.spawn({
        runId: 'run_1',
        spec: spec({ overrides: { subAgents: [{ agentCardUrl: peerRef }] } }),
        peers: [a.id],
      });
      const { config } = await debug(b.url);
      expect(config.subAgents).toEqual([{ agentCardUrl: `${a.url}/.well-known/agent-card.json` }]);

      await expect(
        core.spawn({
          runId: 'run_2',
          spec: spec({ overrides: { subAgents: [{ agentCardUrl: peerRef }] } }),
          peers: [a.id],
        }),
      ).rejects.toMatchObject({ code: 'not_found' });
    },
  );

  it('enforces the local policy on backends and folders', async () => {
    const allowed = rig({ policy: { allowedBackends: ['a2a-claude'] } });
    const err = await allowed.core
      .spawn({ runId: 'run_1', spec: spec(), endpoints: ['mcp', 'events'] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe('policy_denied');

    const folders = rig({ policy: { workspaceRoots: [tmp()] } });
    await expect(
      folders.core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['mcp', 'events'] }),
    ).rejects.toMatchObject({ code: 'policy_denied' });

    const inside = rig();
    const ok = new RunnerCore({
      runtime: {
        catalog: BackendRegistry.withBuiltins(),
        ids,
        clock,
        secrets: { resolve: async () => undefined },
        dataDir: inside.dir,
      },
      upstream: inside.upstream,
      policy: { workspaceRoots: [inside.dir] },
    });
    cores.push(ok);
    // Allowed by policy, so it gets as far as the backend check of the runtime.
    await expect(ok.spawn({ runId: 'run_1', spec: spec({ overrides: {} }) })).rejects.toMatchObject(
      { code: 'backend_unknown' },
    );
  });

  it('routes an A2A request only to an agent it started for that run, and stops a run with its stand-ins', async () => {
    const { core } = rig();
    const agent = await core.spawn({ runId: 'run_1', spec: spec(), endpoints: ['mcp', 'events'] });
    const id = agent.id as `agt_${string}`;
    expect(core.agentTarget('run_1', id)).toEqual({ allowed: true, url: agent.url });
    expect(core.agentTarget('run_2', id)).toMatchObject({ allowed: false, code: 'not_allowed' });
    expect(core.agentTarget('run_1', 'agt_nope')).toMatchObject({
      allowed: false,
      code: 'agent_not_found',
    });

    expect(await core.releaseRun('run_1')).toEqual([agent.id]);
    expect(core.list()).toEqual([]);
    await expect(fetch(`${agent.standIn}/agent-events`, { method: 'POST' })).rejects.toThrow();
  });
});
