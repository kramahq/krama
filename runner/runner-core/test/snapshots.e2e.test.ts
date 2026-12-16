/**
 * A real agent process is stopped, its run saved through the runner link, and the run put back on another "machine",
 * where a new process under the same instance id finds its session and its workspace as they were. It starts processes,
 * so it is opt-in:
 *
 *   KRAMA_SLOW_TESTS=1 pnpm -F @kramahq/runner-core exec vitest run test/snapshots.e2e.test.ts
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  ControlFailure,
  LinkServer,
  memoryConnector,
  type ServerSession,
} from '@kramahq/runner-link';
import type { SnapshotPart } from '@kramahq/runner-protocol';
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

const RUN = 'run_1';
const AGENT = 'agt_1';

/** A control plane that serves one bundle and the snapshot parts it holds, and the hosted runners that dial it. */
function controlPlane() {
  const bundle = new TextEncoder().encode(JSON.stringify({ definition: definition() }));
  const digest = bundleDigestOf(bundle);
  const held = new Map<string, Buffer>();
  const server = new LinkServer({
    features: ['spawn.inputs', 'run.snapshot'],
    handlers: {
      request: (_s, req) => {
        if (req.method === 'bundle.fetch')
          return {
            digest,
            mediaType: 'application/json',
            sizeBytes: bundle.length,
            offset: 0,
            data: Buffer.from(bundle).toString('base64'),
            eof: true,
          };
        if (req.method === 'lease.renew')
          return {
            leases: (req.params as { runIds: string[] }).runIds.map((runId) => ({
              runId,
              state: 'held',
              ttlMs: 60_000,
            })),
          };
        if (req.method === 'snapshot.fetch') {
          const p = req.params as { part: string; offset: number; maxBytes: number };
          const all = held.get(p.part)!;
          const data = all.subarray(p.offset, p.offset + p.maxBytes);
          return {
            sizeBytes: all.length,
            offset: p.offset,
            data: data.toString('base64'),
            eof: p.offset + data.length >= all.length,
          };
        }
        throw new ControlFailure({
          code: 'method_not_found',
          message: req.method,
          retryable: false,
        });
      },
    },
  });
  servers.push(server);

  /** A sandbox: a hosted runner with folders of its own. */
  async function sandbox(
    n: number,
  ): Promise<{ runner: LinkedRunner; session: ServerSession; dir: string }> {
    const dir = mkdtempSync(join(tmpdir(), `krama snapshot e2e ${n} `));
    dirs.push(dir);
    const catalog = new BackendRegistry();
    catalog.register(
      fakeBackend({ sessionState: { paths: ['{agentDir}/session'], restorable: true } }),
      'user',
    );
    const runnerId = `rnr_h_${n}` as const;
    const runner = new LinkedRunner({
      runtime: {
        catalog,
        ids: { next: (p) => `${p}_1` },
        clock: { now: () => new Date() },
        secrets: { resolve: async () => undefined },
        dataDir: join(dir, 'data'),
        resolveCommand: () => ({ command: process.execPath, args: [FAKE] }),
        ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        restart: { max: 0, backoffMs: 5 },
        health: { intervalMs: 0, timeoutMs: 1000, maxFailures: 3 },
        stopGraceMs: 1500,
      },
      home: join(dir, 'home'),
      connect: memoryConnector((t) =>
        server.accept(t, { orgId: 'org_local', runnerId, kind: 'hosted' }),
      ),
      runner: { id: runnerId, kind: 'hosted', version: '0.0.0' },
      capabilities: {
        os: { platform: 'linux', arch: 'x64' },
        backends: [],
        labels: ['hosted'],
        capacity: { maxAgents: 2, runningAgents: 0 },
      },
      backoff: { initialMs: 10, maxMs: 100 },
    });
    runners.push(runner);
    await runner.start();
    return { runner, session: server.session(runnerId)!, dir };
  }

  const spawn = (session: ServerSession) =>
    session.request('agent.spawn', {
      orgId: 'org_local',
      runId: RUN,
      agentInstanceId: AGENT,
      bundle: { digest, kind: 'agent' },
      backend: 'a2a-fake',
      role: 'developer',
      workspace: { mode: 'shared', key: RUN },
      lease: { ttlMs: 60_000 },
    });

  /** Reads every part of a snapshot from its runner, as the control plane does before it lets the sandbox go. */
  async function pull(session: ServerSession, parts: SnapshotPart[]): Promise<void> {
    for (const part of parts) {
      const pieces: Buffer[] = [];
      for (let offset = 0; ;) {
        const r = await session.request('snapshot.read', {
          runId: RUN,
          snapshotId: 'snap_1',
          part: part.id,
          offset,
        });
        const data = Buffer.from(r.data, 'base64');
        pieces.push(data);
        offset += data.length;
        if (r.eof) break;
      }
      held.set(part.id, Buffer.concat(pieces));
    }
  }
  return { sandbox, spawn, pull, held };
}

const urlOf = (runner: LinkedRunner): string =>
  runner.core.list().find((a) => a.id === AGENT && a.status !== 'stopped')!.url;
const recall = async (runner: LinkedRunner) =>
  (await (await fetch(`${urlOf(runner)}/debug/recall`)).json()) as {
    history: string[];
    pid: number;
  };

describe.skipIf(!enabled)('a run with a real agent process is saved and put back', () => {
  it('gives a new process, in a new sandbox, the session and the workspace of the one that was stopped', async () => {
    const cp = controlPlane();
    const first = await cp.sandbox(1);
    await cp.spawn(first.session);
    await fetch(`${urlOf(first.runner)}/debug/remember?text=the+title+is+Atlas`);
    const before = await recall(first.runner);
    expect(before.history).toEqual(['the title is Atlas']);

    // Not under a running process.
    await expect(
      first.session.request('run.snapshot', {
        runId: RUN,
        snapshotId: 'snap_1',
        sessions: [AGENT],
        maxBytes: 10_000_000,
      }),
    ).rejects.toMatchObject({ error: { code: 'conflict' } });

    await first.session.request('agent.stop', { agentInstanceId: AGENT });
    const { parts } = await first.session.request('run.snapshot', {
      runId: RUN,
      snapshotId: 'snap_1',
      sessions: [AGENT],
      maxBytes: 10_000_000,
    });
    expect(parts.map((p) => p.id)).toEqual(['workspace.shared', `session.agent.${AGENT}`]);
    await cp.pull(first.session, parts);
    await first.session.request('run.release', { runId: RUN, workspace: 'delete' });
    await first.runner.shutdown();

    // A new sandbox: nothing of the run is there until it is put back.
    const second = await cp.sandbox(2);
    const shared = join(second.dir, 'data', 'workspaces', 'runs', RUN, 'shared');
    expect(existsSync(shared)).toBe(false);
    expect(
      await second.session.request('run.restore', { runId: RUN, snapshotId: 'snap_1', parts }),
    ).toEqual({ restored: parts.map((p) => p.id), alreadyRestored: false });
    expect(readFileSync(join(shared, 'remembered.txt'), 'utf8')).toBe('the title is Atlas');

    // The same instance id, a new process: it remembers.
    await cp.spawn(second.session);
    const after = await recall(second.runner);
    expect(after.history).toEqual(['the title is Atlas']);
    expect(after.pid).not.toBe(before.pid);

    // Putting it back again, now that an agent runs there, changes nothing and stops nothing.
    await fetch(`${urlOf(second.runner)}/debug/remember?text=and+the+subtitle+is+Maps`);
    expect(
      await second.session.request('run.restore', { runId: RUN, snapshotId: 'snap_1', parts }),
    ).toMatchObject({ alreadyRestored: true });
    expect((await recall(second.runner)).history).toEqual([
      'the title is Atlas',
      'and the subtitle is Maps',
    ]);
  });
});
