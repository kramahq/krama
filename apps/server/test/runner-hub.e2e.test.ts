/**
 * A2A through the runner hub, end to end over the in-memory link, against a scripted A2A agent: the gateway's transcript
 * tap, and a link that drops in the middle of a delegation. These take seconds (timers, reconnects), so they are opt-in:
 *
 *   KRAMA_SLOW_TESTS=1 pnpm -F @kramahq/server exec vitest run test/runner-hub.e2e.test.ts
 *
 * The default suite already sends every agent of the walking-skeleton runs through the hub (`demo.test.ts`).
 */
import type { AgentRef, GatewayEvent, GatewayTapEvent } from '@kramahq/engine';
import { A2AGateway, GatewayError } from '@kramahq/gateway';
import { RemoteAgentRuntime, RunnerHub } from '@kramahq/runner-hub';
import {
  RunnerLink,
  memoryConnector,
  type IncomingStream,
  type MemoryPipe,
  type Transport,
} from '@kramahq/runner-link';
import type { AgentStreamOpen } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeA2A, status, task, text } from '../../../packages/gateway/test/fixtures/fake-a2a.js';

const enabled = process.env.KRAMA_SLOW_TESTS === '1';
const RUNNER = 'rnr_e2e';
const ORG = 'org_local';

interface Rig {
  hub: RunnerHub;
  runtime: RemoteAgentRuntime;
  gateway: A2AGateway;
  agent: FakeA2A;
  ref: AgentRef;
  taps: GatewayTapEvent[];
  /** Cuts the current connection; with `offline` the runner cannot come back until `online()`. */
  drop(o?: { offline?: boolean }): void;
  online(): void;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A runner with one agent: the scripted A2A server. It forwards A2A streams to it as a runner forwards to its agents. */
async function rig(o: { sessionTtlMs?: number } = {}): Promise<Rig> {
  const agent = await new FakeA2A().start();
  const hub = new RunnerHub({ link: { sessionTtlMs: o.sessionTtlMs ?? 60_000 } });
  let pipe: MemoryPipe | undefined;
  let offline = false;
  const memory = memoryConnector(
    (t: Transport) => hub.accept(t, { orgId: ORG, runnerId: RUNNER, kind: 'client' }),
    {
      onPipe: (p) => (pipe = p),
    },
  );
  const started = new Map<string, string>();
  const forward = async (s: IncomingStream & { open: AgentStreamOpen }) => {
    if (started.get(s.open.target.agentInstanceId) !== s.open.runId)
      return s.abort('not_allowed', { dispatched: false });
    const ctl = new AbortController();
    s.done.catch(() => ctl.abort());
    try {
      const body = s.open.noBody ? undefined : await s.body.bytes();
      const res = await fetch(`${agent.url}${s.open.path}`, {
        method: s.open.method,
        headers: Object.fromEntries(s.open.headers),
        ...(body?.length ? { body } : {}),
        signal: ctl.signal,
      });
      const headers: [string, string][] = [];
      res.headers.forEach((v, k) => headers.push([k, v]));
      await s.respond(res.status, headers);
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>)
        await s.write(chunk);
      await s.end();
    } catch {
      if (!ctl.signal.aborted) s.abort('upstream_reset');
    }
  };
  const link = new RunnerLink({
    connect: async () => {
      if (offline) throw new Error('offline');
      return memory();
    },
    runner: { id: RUNNER, kind: 'client', version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 4, runningAgents: 0 },
    },
    backoff: { initialMs: 10, maxMs: 50 },
    handlers: {
      request: (req) => {
        if (req.method === 'agent.spawn') {
          started.set(req.params.agentInstanceId, req.params.runId);
          return {
            agent: {
              agentInstanceId: req.params.agentInstanceId,
              runId: req.params.runId,
              digest: req.params.bundle.digest,
              backend: req.params.backend,
              role: req.params.role,
              status: 'idle',
              startedAt: new Date().toISOString(),
            },
          };
        }
        if (req.method === 'agent.list') return { agents: [] };
        if (req.method === 'agent.stop') return { stopped: true };
        throw new Error(req.method);
      },
      stream: (s) => void forward(s),
    },
  });
  await link.start();
  let n = 0;
  const runtime = new RemoteAgentRuntime({
    hub,
    orgId: ORG,
    ids: { next: (p) => `${p}_E2E${++n}` },
    endpoints: () => ({}),
  });
  const taps: GatewayTapEvent[] = [];
  const gateway = new A2AGateway({
    tap: (e) => void taps.push(e),
    transportFor: (a) => runtime.transportFor(a),
    inactivityMs: 60_000,
  });
  const spawned = await runtime.spawn({
    definition: {
      id: 'dev/default',
      role: 'developer',
      name: 'Dev',
      description: 'Dev',
      backend: { wrapper: 'a2a-fake' },
    },
    workspace: { mode: 'shared', key: 'run_E2E' },
    assignment: { runId: 'run_E2E' },
  } as never);
  return {
    hub,
    runtime,
    gateway,
    agent,
    ref: runtime.ref(spawned.id)!,
    taps,
    drop: (d = {}) => {
      if (d.offline) offline = true;
      pipe?.disconnect('test');
    },
    online: () => void (offline = false),
    close: async () => {
      link.close();
      hub.close();
      await agent.stop();
    },
  };
}

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.close();
});
const collect = async (it: AsyncIterable<GatewayEvent>, each?: (e: GatewayEvent) => void) => {
  const out: GatewayEvent[] = [];
  for await (const e of it) {
    out.push(e);
    each?.(e);
  }
  return out;
};
const states = (evs: GatewayEvent[]) => evs.flatMap((e) => (e.kind === 'state' ? [e.state] : []));
const script = () => ({
  frames: [
    task('working'),
    status('working', { text: 'step one' }),
    status('working', { text: 'step two' }),
    status('completed', { final: true, text: 'done' }),
  ],
  delayMs: 150,
});

describe.skipIf(!enabled)('A2A through the runner hub', () => {
  it('reaches the agent by instance id, with its card on the hub address', async () => {
    const r = await rig();
    rigs.push(r);
    expect(r.ref.url).toMatch(/^http:\/\/agt_e2e1\.agents\.krama\.invalid$/);
    expect(JSON.stringify(r.runtime.get(r.ref.id)!.card)).toContain('agents.krama.invalid');
    expect(JSON.stringify(r.runtime.get(r.ref.id)!.card)).not.toContain('127.0.0.1');
  });

  it('keeps the gateway transcript capture the same as for a direct call', async () => {
    const r = await rig();
    rigs.push(r);
    r.agent.queue({ ...script(), delayMs: 0 }, { ...script(), delayMs: 0 });
    const viaHub = await collect(r.gateway.send(r.ref, { text: 'hello', messageId: 'm-hub' }));
    const hubTaps = r.taps.splice(0);
    const direct = new A2AGateway({ tap: (e) => void r.taps.push(e) });
    const viaDirect = await collect(
      direct.send({ ...r.ref, url: r.agent.url }, { text: 'hello', messageId: 'm-direct' }),
    );
    const shape = (t: GatewayTapEvent[]) =>
      t.map((e) => ({
        direction: e.direction,
        kind: e.kind,
        index: e.index,
        body: JSON.parse(
          JSON.stringify(e.body).replaceAll('m-hub', 'M').replaceAll('m-direct', 'M'),
        ) as unknown,
      }));
    expect(states(viaHub)).toEqual(['working', 'working', 'working', 'completed']);
    expect(viaHub).toEqual(viaDirect);
    expect(shape(hubTaps)).toEqual(shape(r.taps));
    expect(hubTaps.map((t) => `${t.direction} ${t.kind}`)).toEqual([
      'out request',
      'in frame',
      'in frame',
      'in frame',
      'in frame',
    ]);
  });

  it('carries on through a dropped connection that resumes, sending the message once', async () => {
    const r = await rig();
    rigs.push(r);
    r.agent.queue(script());
    let dropped = false;
    const evs = await collect(
      r.gateway.send(r.ref, { text: 'work', messageId: 'm-resume' }),
      () => {
        if (!dropped) {
          dropped = true;
          r.drop();
        }
      },
    );
    expect(states(evs)).toEqual(['working', 'working', 'working', 'completed']);
    expect(r.agent.methods().filter((m) => m === 'message/stream')).toHaveLength(1);
  });

  it('after a reset mid-delegation, follows the task with SubscribeToTask and GetTask and never sends again', async () => {
    const r = await rig({ sessionTtlMs: 100 });
    rigs.push(r);
    r.agent.queue({ ...script(), hang: true });
    let taskId: string | undefined;
    const failure = await collect(
      r.gateway.send(r.ref, { text: 'work', messageId: 'm-reset' }),
      (e) => {
        if (e.kind === 'state' && !taskId) {
          taskId = e.taskId;
          r.drop({ offline: true });
        }
      },
    ).catch((e: unknown) => e);
    // The link cannot tell whether it arrived: the gateway says so, and nothing is opened again.
    expect(failure).toBeInstanceOf(GatewayError);
    expect((failure as GatewayError).dispatched).toBe(true);
    r.online();
    for (let i = 0; i < 100 && !r.hub.runner(RUNNER)?.connected; i++) await sleep(20);
    expect(r.hub.runner(RUNNER)?.connected).toBe(true);

    // What ADR-0030 prescribes after an uncertain send: observe, never send.
    r.agent.queue({ frames: [status('working'), status('completed', { final: true })] });
    const followed = await collect(r.gateway.subscribe(r.ref, taskId!));
    expect(states(followed)).toContain('completed');
    (r.agent as unknown as { tasks: Map<string, unknown> }).tasks.set(taskId!, {
      kind: 'task',
      id: taskId,
      contextId: 'ctx_1',
      status: { state: 'completed' },
      artifacts: [{ artifactId: 'a1', name: 'response', parts: [text('the answer')] }],
    });
    expect(await r.gateway.getTask(r.ref, taskId!)).toMatchObject({ state: 'completed' });
    // The same message cannot be opened a second time, whatever a caller does.
    await expect(
      collect(r.gateway.send(r.ref, { text: 'work', messageId: 'm-reset' })),
    ).rejects.toThrow();
    expect(r.agent.methods().filter((m) => m === 'message/stream')).toHaveLength(1);
    expect(r.agent.methods()).toEqual(expect.arrayContaining(['tasks/resubscribe', 'tasks/get']));
  });
});
