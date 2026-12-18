/**
 * A task that says nothing for six minutes (issue #142). No HTTP client on the way may cut it: not the runner's loopback
 * client to its agent, not the gateway's client to an agent it reaches directly. The runner is a separate process on a
 * real WebSocket, with the production timers: the link heartbeat the hub sends (15 s / 45 s), the WebSocket keep-alive
 * of both ends (20 s / 60 s), the gateway's default inactivity limit (15 min). A second test cuts the link on purpose,
 * long enough for the session to be reset, and the task is then followed with SubscribeToTask and read with GetTask, as
 * the engine's step service does after a broken stream, and the message is never sent twice.
 *
 * Six minutes of real time: opt-in, run in CI and before a release.
 *
 *   KRAMA_SLOW_TESTS=1 pnpm -F @kramahq/server exec vitest run test/quiet-stream.e2e.test.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { AgentRef, GatewayEvent } from '@kramahq/engine';
import { A2AGateway, GatewayError } from '@kramahq/gateway';
import { RemoteAgentRuntime, RunnerHub } from '@kramahq/runner-hub';
import { webSocketTransport } from '@kramahq/runner-ws';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeA2A, status, task, text } from '../../../packages/gateway/test/fixtures/fake-a2a.js';
import { DEFAULT_RUNNER_CONNECT_LIMITS } from '../src/index.js';

const enabled = process.env.KRAMA_SLOW_TESTS === '1';
const QUIET_MS = 6 * 60_000;
const RUNNER = 'rnr_quiet';
const ORG = 'org_local';
const RUNNER_SCRIPT = fileURLToPath(new URL('./fixtures/quiet-runner.mjs', import.meta.url));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const collect = async (it: AsyncIterable<GatewayEvent>, each?: (e: GatewayEvent) => void) => {
  const out: GatewayEvent[] = [];
  for await (const e of it) {
    out.push(e);
    each?.(e);
  }
  return out;
};
const states = (evs: GatewayEvent[]) => evs.flatMap((e) => (e.kind === 'state' ? [e.state] : []));

describe.skipIf(!enabled)('a quiet task across a real runner link', () => {
  let hub: RunnerHub;
  let wss: WebSocketServer;
  let runner: ChildProcess;
  const lines: string[] = [];
  let blocked = false;
  const sockets = new Set<WebSocket>();
  const remote = new FakeA2A();
  const direct = new FakeA2A();
  let gateway: A2AGateway;
  let ref: AgentRef;

  beforeAll(async () => {
    await remote.start();
    await direct.start();
    // The session is kept 5 s after a drop here, so the second test can force a reset quickly; every timer on the
    // stream path is the production one.
    hub = new RunnerHub({ link: { sessionTtlMs: 5_000 } });
    wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      // While "blocked" the upgrade is refused, as a proxy would.
      verifyClient: (_info, done) => done(!blocked, 403),
    });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    wss.on('connection', (ws) => {
      sockets.add(ws);
      ws.on('close', () => sockets.delete(ws));
      hub.accept(
        webSocketTransport(ws, {
          keepAlive: {
            intervalMs: DEFAULT_RUNNER_CONNECT_LIMITS.pingIntervalMs,
            timeoutMs: DEFAULT_RUNNER_CONNECT_LIMITS.idleTimeoutMs,
          },
        }),
        { orgId: ORG, runnerId: RUNNER, kind: 'client' },
      );
    });
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/api/v1/runners/connect`;
    runner = spawn(process.execPath, [RUNNER_SCRIPT, url, remote.url, RUNNER], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const feed = (c: Buffer) => lines.push(...c.toString('utf8').split(/\r?\n/).filter(Boolean));
    runner.stdout!.on('data', feed);
    runner.stderr!.on('data', feed);
    for (let i = 0; i < 500 && !hub.runner(RUNNER)?.connected; i++) await sleep(20);
    expect(hub.runner(RUNNER)?.connected, lines.join('\n')).toBe(true);

    let n = 0;
    const runtime = new RemoteAgentRuntime({
      hub,
      orgId: ORG,
      ids: { next: (p) => `${p}_QUIET${++n}` },
      endpoints: () => ({}),
    });
    // The gateway as the server builds it: default inactivity (15 min) and request timers.
    gateway = new A2AGateway({ transportFor: (a) => runtime.transportFor(a) });
    const spawned = await runtime.spawn({
      definition: {
        id: 'dev/default',
        role: 'developer',
        name: 'Dev',
        description: 'Dev',
        backend: { wrapper: 'a2a-fake' },
      },
      workspace: { mode: 'shared', key: 'run_QUIET' },
      assignment: { runId: 'run_QUIET' },
    } as never);
    ref = runtime.ref(spawned.id)!;
  }, 60_000);

  afterAll(async () => {
    runner?.kill();
    hub?.close();
    for (const s of sockets) s.terminate();
    await new Promise<void>((r) => (wss ? wss.close(() => r()) : r()));
    await remote.stop();
    await direct.stop();
  });

  it(
    'finishes after six minutes of silence, through the runner and directly, with no stream lost',
    async () => {
      const quiet = () => ({
        frames: [task('working'), status('completed', { final: true, text: 'done' })],
        delays: [0, QUIET_MS],
      });
      remote.queue(quiet());
      direct.queue(quiet());
      const started = Date.now();
      const [viaRunner, viaDirect] = await Promise.all([
        collect(gateway.send(ref, { text: 'think quietly', messageId: 'm-quiet-runner' })),
        collect(
          new A2AGateway().send(
            { ...ref, url: direct.url },
            { text: 'think quietly', messageId: 'm-quiet-direct' },
          ),
        ),
      ]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(QUIET_MS - 1000);
      expect(states(viaRunner)).toEqual(['working', 'completed']);
      expect(states(viaDirect)).toEqual(['working', 'completed']);
      // The link never dropped: no reconnect, no reset.
      expect(
        lines.filter((l) => l.startsWith('session')),
        lines.join('\n'),
      ).toHaveLength(1);
      expect(remote.methods().filter((m) => m === 'message/stream')).toHaveLength(1);
    },
    QUIET_MS + 3 * 60_000,
  );

  it('recovers from a deliberate cut with SubscribeToTask, then GetTask, and never sends again', async () => {
    const sends = () => remote.methods().filter((m) => m === 'message/stream').length;
    const before = sends();
    remote.queue({ frames: [task('working')], hang: true });
    let taskId: string | undefined;
    // The link is cut while the task is quiet, and the runner kept away until its session is gone (a reset).
    const failure = await collect(
      gateway.send(ref, { text: 'work', messageId: 'm-quiet-cut' }),
      (e) => {
        if (e.kind === 'state' && !taskId) {
          taskId = e.taskId;
          blocked = true;
          for (const s of sockets) s.terminate();
        }
      },
    ).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(GatewayError);
    expect((failure as GatewayError).dispatched).toBe(true);
    blocked = false;
    for (let i = 0; i < 1000 && !hub.runner(RUNNER)?.connected; i++) await sleep(20);
    expect(hub.runner(RUNNER)?.connected, lines.join('\n')).toBe(true);
    for (let i = 0; i < 250 && !lines.some((l) => l.startsWith('session reset')); i++)
      await sleep(20);
    expect(
      lines.some((l) => l.startsWith('session reset')),
      lines.join('\n'),
    ).toBe(true);

    // What the step service does after a broken stream: follow the task, then read it.
    remote.queue({ frames: [status('working'), status('completed', { final: true })] });
    expect(states(await collect(gateway.subscribe(ref, taskId!)))).toContain('completed');
    (remote as unknown as { tasks: Map<string, unknown> }).tasks.set(taskId!, {
      kind: 'task',
      id: taskId,
      contextId: 'ctx_1',
      status: { state: 'completed' },
      artifacts: [{ artifactId: 'a1', name: 'response', parts: [text('the answer')] }],
    });
    expect(await gateway.getTask(ref, taskId!)).toMatchObject({ state: 'completed' });
    expect(sends(), 'the message is sent once').toBe(before + 1);
    expect(remote.methods()).toEqual(expect.arrayContaining(['tasks/resubscribe', 'tasks/get']));
  }, 120_000);
});
