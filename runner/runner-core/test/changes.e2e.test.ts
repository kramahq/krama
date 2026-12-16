/**
 * A real agent process behind a real runner on the in-memory link: a message sent to the agent is a turn, the agent
 * writes a file in its workspace, and the changes reach the control plane as bodies by hash and one event. It starts
 * processes, so it is opt-in:
 *
 *   KRAMA_SLOW_TESTS=1 pnpm -F @kramahq/runner-core exec vitest run test/changes.e2e.test.ts
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  LinkServer,
  memoryConnector,
  type IncomingEvent,
  type IncomingStream,
  type ServerSession,
} from '@kramahq/runner-link';
import {
  CHANGES_OBJECT_PATH,
  WORKSPACE_CHANGES_FEATURE,
  type EndpointStreamOpen,
  type WorkspaceChanges,
} from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { LinkedRunner, bundleDigestOf } from '../src/index.js';
import { definition, fakeBackend } from './fixtures/agent.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));
const enabled = process.env.KRAMA_SLOW_TESTS === '1';
const dirs: string[] = [];
const runners: LinkedRunner[] = [];
const servers: LinkServer[] = [];
afterEach(async () => {
  for (const r of runners.splice(0)) await r.shutdown();
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* a child that has just stopped may still hold it on Windows */
    }
  }
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const until = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'krama changes e2e '));
  dirs.push(dir);
  const catalog = new BackendRegistry();
  catalog.register(fakeBackend(), 'user');
  const bundle = new TextEncoder().encode(JSON.stringify({ definition: definition() }));
  const bodies = new Map<string, string>();
  const events: WorkspaceChanges[] = [];
  const server = new LinkServer({
    features: [WORKSPACE_CHANGES_FEATURE],
    handlers: {
      request: (_s, req) => {
        if (req.method !== 'bundle.fetch') throw new Error(req.method);
        return {
          digest: bundleDigestOf(bundle),
          mediaType: 'application/json',
          sizeBytes: bundle.length,
          offset: 0,
          data: Buffer.from(bundle).toString('base64'),
          eof: true,
        };
      },
      event: (_s, e: IncomingEvent) => {
        if (e.event === 'workspace.changes') events.push(e.data);
      },
      stream: (_s, stream: IncomingStream & { open: EndpointStreamOpen }) => {
        void (async () => {
          const bytes = await stream.body.bytes();
          const m = CHANGES_OBJECT_PATH.exec(stream.open.path);
          if (m) bodies.set(m[1]!, new TextDecoder().decode(bytes));
          await stream.respond(m ? 201 : 404, []);
          await stream.end();
        })();
      },
    },
  });
  servers.push(server);
  const runner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_1` },
      clock: { now: () => new Date() },
      secrets: { resolve: async () => undefined },
      dataDir: dir,
      resolveCommand: () => ({ command: process.execPath, args: [FAKE] }),
      ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      restart: { max: 0, backoffMs: 5 },
      health: { intervalMs: 0, timeoutMs: 1000, maxFailures: 3 },
      stopGraceMs: 1500,
    },
    connect: memoryConnector((t) =>
      server.accept(t, { orgId: 'org_local', runnerId: 'rnr_t', kind: 'inprocess' }),
    ),
    runner: { id: 'rnr_t', kind: 'inprocess', version: '0.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 1, runningAgents: 0 },
    },
  });
  runners.push(runner);
  await runner.start();
  const session = server.session('rnr_t') as ServerSession;
  await session.request('agent.spawn', {
    orgId: 'org_local' as const,
    runId: 'run_1' as const,
    agentInstanceId: 'agt_1' as const,
    bundle: { digest: bundleDigestOf(bundle), kind: 'agent' as const },
    backend: 'a2a-fake',
    role: 'developer',
    workspace: { mode: 'shared' as const, key: 'run_1' },
    lease: { ttlMs: 60_000 },
  });
  const send = async (method: 'message/send' | 'message/stream', text: string, id: string) => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { message: { messageId: id, role: 'user', parts: [{ kind: 'text', text }] } },
    });
    const stream = session.openStream({
      target: { kind: 'agent', agentInstanceId: 'agt_1' },
      runId: 'run_1',
      method: 'POST',
      path: '/',
      headers: [['content-type', 'application/json']],
      requestId: `req-${id}-00`,
      replay: 'never',
      noBody: false,
    });
    await stream.write(body);
    await stream.end();
    const res = await stream.response;
    return { status: res.status, text: await res.body.text() };
  };
  return { runner, events, bodies, send };
}

describe.skipIf(!enabled)('a runner uploads the changes of a real agent turn', () => {
  it('records the file the agent wrote, for a message answered at once', async () => {
    const { events, bodies, send } = await setup();
    const res = await send('message/send', 'hello from the first turn', 'msg-1');
    expect(res.status).toBe(200);
    await until(() => events.length === 1);
    const ev = events[0]!;
    expect(ev).toMatchObject({
      runId: 'run_1',
      agentInstanceId: 'agt_1',
      workspaceId: 'shared',
      turn: { messageId: 'msg-1', taskId: 'task-1', state: 'completed', endedBy: 'task_state' },
    });
    const turn = ev.files.find((f) => f.path === 'turn.txt')!;
    expect(turn).toMatchObject({ change: 'added', sha256: sha('hello from the first turn\n') });
    expect(bodies.get(turn.body!.sha256)).toBe('hello from the first turn\n');
  });

  it('a second turn shows only what that turn changed, for a streamed answer', async () => {
    const { events, bodies, send } = await setup();
    await send('message/send', 'one', 'msg-1');
    await until(() => events.length === 1);
    const res = await send('message/stream', 'two', 'msg-2');
    expect(res.text).toContain('completed');
    await until(() => events.length === 2);
    const ev = events[1]!;
    expect(ev.turn).toMatchObject({ messageId: 'msg-2', endedBy: 'task_state' });
    expect(ev.files.map((f) => [f.path, f.change])).toEqual([['turn.txt', 'modified']]);
    expect(bodies.get(ev.patch!.sha256)).toContain('-one\n+two');
  });
});
