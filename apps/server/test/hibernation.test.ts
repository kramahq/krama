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
import { FsSnapshotBlobsRoot } from '@kramahq/artifacts-fs';
import type { OrgId } from '@kramahq/contract';
import { SnapshotError, type RunnerLease } from '@kramahq/engine';
import { LinkedRunner } from '@kramahq/runner-core';
import { HubRunSandboxes } from '@kramahq/runner-hub';
import { ControlRequestError, memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { resolvePolicy } from '../src/api/policy.js';
import { createAgentRunners, type AgentRunners } from '../src/agents/runners.js';

const ORG = 'org_local' as OrgId;
const RUN = 'run_hib1';
const dirs: string[] = [];
let runners: AgentRunners | undefined;
afterEach(async () => {
  await runners?.close();
  runners = undefined;
  for (const d of dirs.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

/**
 * The hub, the hosted runners and the sandbox port of a server, with a provisioner that makes each sandbox a runner in
 * this process with a folder of its own: what the Docker adapter does, without the container.
 */
async function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'krama hibernate '));
  dirs.push(dir);
  const sandboxes: { runnerId: string; dir: string; runner: LinkedRunner; kind: string }[] = [];
  const released: string[] = [];
  const runtimeOf = (dataDir: string) => ({
    catalog: new BackendRegistry(),
    ids: { next: <P extends string>(p: P) => `${p}_1` as `${P}_${string}` },
    clock: { now: () => new Date() },
    secrets: { resolve: async () => undefined },
    dataDir,
  });
  runners = createAgentRunners({
    orgId: ORG,
    backends: new BackendRegistry(),
    runtime: runtimeOf(join(dir, 'server')),
    endpoints: () => ({}),
    events: () => undefined,
    secretStore: async () => undefined,
    hosted: {
      provisioner: ({ tokens, connections }) => ({
        kind: 'fake',
        async acquire(r): Promise<RunnerLease> {
          const n = sandboxes.length + 1;
          const runnerId = `rnr_h_${n}`;
          const token = tokens.mint({ orgId: r.orgId, runId: r.runId, runnerId }, 60_000);
          const at = join(dir, `sandbox-${n}`);
          const runner = new LinkedRunner({
            runtime: runtimeOf(join(at, 'data')),
            home: join(at, 'home'),
            connect: memoryConnector((t) => runners!.hub.acceptJoin(t, token)),
            runner: { id: runnerId as `rnr_${string}`, kind: 'hosted', version: '0.0.0' },
            capabilities: {
              os: { platform: 'linux', arch: 'arm64' },
              backends: [],
              labels: ['hosted'],
              capacity: { maxAgents: 2, runningAgents: 0 },
            },
          });
          sandboxes.push({ runnerId, dir: at, runner, kind: 'hosted' });
          await runner.start();
          await connections.whenConnected(runnerId, { timeoutMs: 2000 });
          return {
            runnerId,
            orgId: r.orgId,
            runId: r.runId,
            placement: 'hosted',
            provisioner: 'fake',
            handle: runnerId,
            acquiredAt: new Date().toISOString(),
          };
        },
        async release(l) {
          released.push(l.runnerId);
          await sandboxes.find((s) => s.runnerId === l.runnerId)?.runner.shutdown();
        },
      }),
      isHosted: async () => true,
      isRunOver: async () => false,
      sweepEveryMs: 0,
    },
  });
  await runners.start();
  const blobs = new FsSnapshotBlobsRoot({
    dirFor: (orgId) => join(dir, 'orgs', orgId, 'snapshots'),
  });
  const port = new HubRunSandboxes({
    hub: runners.hub,
    runtime: runners.runtime,
    leases: runners.hosted!,
    blobs,
    restorable: () => true,
    chunkBytes: 64,
  });
  const shared = (n: number) =>
    join(dir, `sandbox-${n}`, 'data', 'workspaces', 'runs', RUN, 'shared');
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  return {
    dir,
    runners: runners!,
    sandboxes,
    released,
    blobs,
    port,
    mine: port.forOrg(ORG),
    shared,
    put,
  };
}

describe('a hosted run is saved through its runner, its sandbox released, and put back in a new one', () => {
  it('carries the workspace from one sandbox to the next, byte for byte, and fences the old one', async () => {
    const r = await rig();
    await r.runners.hosted!.ensure(RUN);
    r.put(join(r.shared(1), 'notes.md'), 'draft one');
    r.put(join(r.shared(1), 'src', 'app.ts'), 'export const answer = 42;\n'.repeat(40));
    r.put(
      join(r.shared(1), 'inputs', 'brief.txt'),
      'an attached file, placed again at the next spawn',
    );

    expect(await r.mine.of(RUN)).toEqual({
      runnerId: 'rnr_h_1',
      provisioner: 'fake',
      releasable: true,
      connected: true,
      snapshots: true,
      agents: [],
    });

    const request = { snapshotId: 'snap_1', sessions: [], maxBytes: 1_000_000 };
    const snapshot = await r.mine.snapshot(RUN, request);
    expect(snapshot).toMatchObject({
      id: 'snap_1',
      encrypted: false,
      location: join(r.dir, 'orgs', ORG, 'snapshots', RUN),
      parts: [{ id: 'workspace.shared', kind: 'workspace', files: 2 }],
    });
    expect(await r.mine.holds(RUN, snapshot)).toBe(true);
    expect(await r.mine.stored()).toEqual([RUN]);
    // Asked again, it is the same snapshot and nothing is read from the runner twice.
    expect(await r.mine.snapshot(RUN, request)).toMatchObject({ parts: snapshot.parts });

    await r.mine.release(RUN, 'hibernated');
    expect(r.released).toEqual(['rnr_h_1']);
    expect(await r.mine.of(RUN)).toBeUndefined();
    // The sandbox that was let go can never act for the run again, even if it outlived the release.
    expect(r.runners.hub.answerLease('rnr_h_1', ORG, RUN).state).toBe('released');
    expect(r.runners.hub.runner('rnr_h_1')).toBeUndefined();

    expect(await r.mine.acquire(RUN)).toEqual({ runnerId: 'rnr_h_2', provisioner: 'fake' });
    expect(r.runners.hub.answerLease('rnr_h_2', ORG, RUN)).toMatchObject({ state: 'held' });
    await r.mine.restore(RUN, snapshot);
    expect(tree(r.shared(2))).toEqual({
      'notes.md': 'draft one',
      'src/app.ts': 'export const answer = 42;\n'.repeat(40),
    });

    // Putting it back again changes nothing, whatever the agents wrote since.
    r.put(join(r.shared(2), 'notes.md'), 'draft two');
    await r.mine.restore(RUN, snapshot);
    expect(readFileSync(join(r.shared(2), 'notes.md'), 'utf8')).toBe('draft two');

    await r.mine.discard(RUN);
    expect(await r.mine.holds(RUN, snapshot)).toBe(false);
    expect(await r.mine.stored()).toEqual([]);
    await r.mine.discard(RUN);
  });

  it('another organisation neither sees the run nor its snapshot, and no other runner is served its parts', async () => {
    const r = await rig();
    await r.runners.hosted!.ensure(RUN);
    r.put(join(r.shared(1), 'secret.txt'), 'only for org_local');
    const snapshot = await r.mine.snapshot(RUN, {
      snapshotId: 'snap_1',
      sessions: [],
      maxBytes: 1e6,
    });

    const theirs = r.port.forOrg('org_other' as OrgId);
    expect(await theirs.of(RUN)).toBeUndefined();
    expect(await theirs.holds(RUN, snapshot)).toBe(false);
    expect(await theirs.stored()).toEqual([]);
    await expect(theirs.restore(RUN, snapshot)).rejects.toBeInstanceOf(SnapshotError);
    await theirs.discard(RUN);
    expect(await r.mine.holds(RUN, snapshot)).toBe(true);

    // A runner that was not asked to put this snapshot back gets nothing, whatever it names.
    const fetch = r.sandboxes[0]!.runner.link.request('snapshot.fetch', {
      runId: RUN as never,
      snapshotId: 'snap_1',
      part: 'workspace.shared',
      offset: 0,
    });
    await expect(fetch).rejects.toMatchObject({ error: { code: 'not_found' } });
  });

  it('gives up cleanly when the run is larger than the organisation allows', async () => {
    const r = await rig();
    await r.runners.hosted!.ensure(RUN);
    r.put(join(r.shared(1), 'big.txt'), Array.from({ length: 4000 }, (_, i) => i * 7919).join(' '));
    await expect(
      r.mine.snapshot(RUN, { snapshotId: 'snap_1', sessions: [], maxBytes: 200 }),
    ).rejects.toMatchObject({ code: 'too_large' });
    expect(await r.mine.stored()).toEqual([]);
  });

  it('is never asked of a person’s own machine: such a runner does not offer it, and refuses it', async () => {
    const r = await rig();
    const dir = join(r.dir, 'laptop');
    const laptop = new LinkedRunner({
      runtime: {
        catalog: new BackendRegistry(),
        ids: { next: (p) => `${p}_1` },
        clock: { now: () => new Date() },
        secrets: { resolve: async () => undefined },
        dataDir: dir,
      },
      connect: memoryConnector((t) =>
        r.runners.hub.accept(t, { orgId: ORG, runnerId: 'rnr_laptop', kind: 'client' }),
      ),
      runner: { id: 'rnr_laptop', kind: 'client', version: '0.0.0' },
      capabilities: {
        os: { platform: 'macos', arch: 'arm64' },
        backends: [],
        labels: [],
        capacity: { maxAgents: 2, runningAgents: 0 },
      },
    });
    try {
      await laptop.start();
      expect(r.runners.hub.supports('rnr_laptop', 'run.snapshot')).toBe(false);
      expect(r.runners.hub.supports('rnr_inprocess', 'run.snapshot')).toBe(false);
      const asked = r.runners.hub.request('rnr_laptop', 'run.snapshot', {
        runId: RUN as never,
        snapshotId: 'snap_1',
        sessions: [],
        maxBytes: 1000,
      });
      await expect(asked).rejects.toBeInstanceOf(ControlRequestError);
      await expect(asked).rejects.toMatchObject({ error: { code: 'forbidden' } });
    } finally {
      await laptop.shutdown();
    }
  });
});

describe('the policy file', () => {
  it('reads hibernation in minutes and mebibytes, for the deployment and for single organisations', () => {
    const { engine } = resolvePolicy({
      hibernation: {
        afterMinutes: 45,
        maxSnapshotMb: 512,
        orgs: {
          org_acme: { nonResumable: 'restart', afterMinutes: 10 },
          org_quiet: { enabled: false },
        },
      },
    });
    expect(engine.hibernation).toEqual({
      afterMs: 45 * 60_000,
      maxSnapshotBytes: 512 * 1024 * 1024,
      orgs: {
        org_acme: { nonResumable: 'restart', afterMs: 10 * 60_000 },
        org_quiet: { enabled: false },
      },
    });
    expect(resolvePolicy({}).engine.hibernation).toBeUndefined();
  });
});
