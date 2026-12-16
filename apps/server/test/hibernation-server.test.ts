/**
 * Hibernation through a whole server: the real store, job queue and event log, the runner hub, a hosted runner per
 * sandbox (in this process, as the Docker adapter would start it in a container) and the snapshot storage on disk. A
 * restart is real: the first server is closed and a second opens on the same home directory. It starts a server twice, so
 * it is opt-in, as CI and releases run it (the quick tests of each part are in `hibernation.test.ts`, the engine and the
 * runner core):
 *
 *   KRAMA_SLOW_TESTS=1 pnpm -F @kramahq/server exec vitest run test/hibernation-server.test.ts
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import type { Clock, JoinTokenMinter, RunnerConnections, RunnerProvisioner } from '@kramahq/engine';
import { LinkedRunner } from '@kramahq/runner-core';
import { memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { createKrama, type Krama } from '../src/index.js';
import { DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const user = { type: 'user' as const, id: 'u_local', name: 'Local user' };
const MIN = 60_000;

class ManualClock implements Clock {
  private t = Date.parse('2030-01-01T00:00:00.000Z');
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

const homes: string[] = [];
const open: Krama[] = [];
afterEach(async () => {
  for (const k of open.splice(0)) await k.close().catch(() => undefined);
  for (const h of homes.splice(0))
    rmSync(h, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Every file under a folder, by relative path, with its text. */
function tree(dir: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, tree(join(dir, e.name), rel));
    else out[rel] = readFileSync(join(dir, e.name), 'utf8');
  }
  return out;
}

/** The sandboxes of every server a test opens: each is a hosted runner in this process with a folder of its own. */
function sandboxes(root: string) {
  const made: { runnerId: string; dir: string; runner: LinkedRunner; released: boolean }[] = [];
  const provisioner =
    (krama: () => Krama) =>
    ({ tokens, connections }: { tokens: JoinTokenMinter; connections: RunnerConnections }) =>
      ({
        kind: 'fake',
        async acquire(r) {
          const n = made.length + 1;
          const runnerId = `rnr_h_${n}`;
          const token = tokens.mint({ orgId: r.orgId, runId: r.runId, runnerId }, 60_000);
          const dir = join(root, `sandbox-${n}`);
          const runner = new LinkedRunner({
            runtime: {
              catalog: new BackendRegistry(),
              ids: { next: (p) => `${p}_1` },
              clock: { now: () => new Date() },
              secrets: { resolve: async () => undefined },
              dataDir: join(dir, 'data'),
            },
            home: join(dir, 'home'),
            connect: memoryConnector((t) => krama().runners.hub.acceptJoin(t, token)),
            runner: { id: runnerId as `rnr_${string}`, kind: 'hosted', version: '0.0.0' },
            capabilities: {
              os: { platform: 'linux', arch: 'arm64' },
              backends: [],
              labels: ['hosted'],
              capacity: { maxAgents: 2, runningAgents: 0 },
            },
          });
          made.push({ runnerId, dir, runner, released: false });
          await runner.start();
          await connections.whenConnected(runnerId, { timeoutMs: 2000 });
          return {
            runnerId,
            orgId: r.orgId,
            runId: r.runId,
            placement: 'hosted' as const,
            provisioner: 'fake',
            handle: runnerId,
            acquiredAt: new Date().toISOString(),
          };
        },
        async release(l) {
          const s = made.find((x) => x.runnerId === l.runnerId);
          if (!s || s.released) return;
          s.released = true;
          await s.runner.shutdown();
        },
        // A server that starts holds nothing: every sandbox an earlier one left is removed.
        async recover() {
          const removed = [];
          for (const s of made.filter((x) => !x.released)) {
            s.released = true;
            await s.runner.shutdown();
            removed.push({ handle: s.runnerId, reason: 'orphaned' as const });
          }
          return { removed, kept: [], failed: [] };
        },
      }) satisfies RunnerProvisioner;
  const shared = (n: number, runId: string) =>
    join(root, `sandbox-${n}`, 'data', 'workspaces', 'runs', runId, 'shared');
  return { made, provisioner, shared };
}

async function server(home: string, clock: Clock, boxes: ReturnType<typeof sandboxes>) {
  const errors: [unknown, string][] = [];
  // The provisioner needs the server it is made for, which exists only once it is made.
  const made: { krama?: Krama } = {};
  const krama = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    clock,
    policy: { hibernation: { afterMs: 5 * MIN } },
    // Nobody resumes runs by themselves here, and the timer loop runs only when a test says so.
    recovery: 'manual',
    tickMs: 3_600_000,
    hosted: {
      kind: 'docker',
      image: 'krama/runner:test',
      controlUrl: 'ws://127.0.0.1:1/api/v1/runners/connect',
      // No run is placed hosted by default here: the test gives its run a sandbox itself.
      hostedPacks: [],
      resources: {},
    },
    hostedProvisioner: boxes.provisioner(() => made.krama!),
    onError: (e, where) => errors.push([e, where]),
  });
  made.krama = krama;
  open.push(krama);
  return { krama, errors };
}

const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const slow = process.env.KRAMA_SLOW_TESTS === '1';

describe.skipIf(!slow)(
  'a hosted run that waits is hibernated by the server and put back when it carries on',
  () => {
    it('saves the workspace, removes the sandbox, survives a restart, and restores before any agent is placed', async () => {
      const root = mkdtempSync(join(tmpdir(), 'krama hib server '));
      homes.push(root);
      const home = join(root, 'home');
      mkdirSync(home);
      const clock = new ManualClock();
      const boxes = sandboxes(root);
      const first = await server(home, clock, boxes);
      let krama = first.krama;
      const runNow = async () => (await krama.engine.ports.store.runs.get(run.id))!.value.run;

      const run = await krama.engine.runs.create(
        { packId: DEMO_PACK.id, input: { text: 'Write the notes' }, budget: { max: 10 } },
        user,
      );
      await krama.engine.runs.plan(run.id);
      await krama.runners.hosted!.acquire(run.id);
      put(join(boxes.shared(1, run.id), 'notes.md'), 'draft one');
      put(join(boxes.shared(1, run.id), 'src', 'app.ts'), 'export {};\n');

      // A person pauses it and walks away.
      await krama.engine.runs.pause(run.id, user);
      await krama.engine.hibernation.settled();
      clock.advance(4 * MIN);
      await krama.ticker!.tick();
      expect((await runNow()).hibernation).toBeUndefined();
      clock.advance(2 * MIN);
      await krama.ticker!.tick();

      const hibernated = await runNow();
      expect(hibernated.status).toBe('paused');
      expect(hibernated.hibernation).toMatchObject({
        state: 'hibernated',
        mode: 'resume',
        sandbox: { runnerId: 'rnr_h_1', provisioner: 'fake' },
        snapshot: {
          files: 2,
          encrypted: false,
          location: join(home, 'orgs', 'org_local', 'snapshots', run.id),
          parts: [{ id: 'workspace.shared', kind: 'workspace', files: 2 }],
        },
      });
      expect(boxes.made[0]!.released).toBe(true);
      expect(krama.runners.hub.runner('rnr_h_1')).toBeUndefined();
      const part = hibernated.hibernation!.snapshot!.parts[0]!;
      expect(existsSync(join(home, 'orgs', 'org_local', 'snapshots', run.id, part.sha256))).toBe(
        true,
      );
      // A sandbox that went on purpose is not a runner that went away: the run is not told to wait for one.
      await krama.engine.away.settled();
      expect((await runNow()).runner).toBeUndefined();
      expect(first.errors).toEqual([]);

      // The server restarts while the run is hibernated.
      await krama.close();
      open.splice(0);
      krama = (await server(home, clock, boxes)).krama;
      expect((await runNow()).hibernation?.state).toBe('hibernated');
      expect(boxes.made).toHaveLength(1);

      // The person resumes it: its sandbox and files are back before any agent of the run is placed. The agent itself
      // cannot start here (no runner has its backend), which is after the gate.
      await krama.engine.runs.resume(run.id, user);
      const demo = DEMO_DEFINITIONS[0]!.definition;
      const definition = { ...demo, backend: { ...demo.backend, wrapper: 'a2a-not-installed' } };
      await expect(
        krama.runtime.spawn({
          definition,
          workspace: { mode: 'shared', key: run.id },
          assignment: { runId: run.id },
        } as never),
      ).rejects.toThrow();
      expect(boxes.made).toHaveLength(2);
      expect(tree(boxes.shared(2, run.id))).toEqual({
        'notes.md': 'draft one',
        'src/app.ts': 'export {};\n',
      });
      expect((await runNow()).hibernation).toBeUndefined();
      expect(existsSync(join(home, 'orgs', 'org_local', 'snapshots', run.id))).toBe(false);
      const types = (await krama.engine.ports.events.read({ topics: [`run:${run.id}`] })).map(
        (e) => e.type,
      );
      for (const t of ['run.hibernating', 'run.hibernated', 'run.restoring', 'run.restored'])
        expect(types).toContain(t);
    }, 60_000);
  },
);
