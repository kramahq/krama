import { LeaderElection, type JoinTokenMinter, type RunnerConnections } from '@kramahq/engine';
import { MemoryLeaderLeaseStore } from '@kramahq/engine/testing';
import { describe, expect, it } from 'vitest';
import { KubernetesProvisioner, namespaceFor } from '../src/index.js';
import { FakeKube } from './fake-kube.js';

const tokens: JoinTokenMinter = { mint: () => 'krj1.T.mac' };
const connected: RunnerConnections = { whenConnected: async () => undefined };
const NS = namespaceFor('krama', 'org_a');

/**
 * Two servers (replicas) on one cluster and one database: what is shared is the cluster, the runs' state and the reaper's
 * lease. What each holds in memory is its own.
 */
function cluster() {
  const kube = new FakeKube();
  const open = new Set<string>(); // runs that exist and have not ended
  const clock = { t: Date.parse('2026-12-16T10:00:00Z') };
  const store = new MemoryLeaderLeaseStore();
  const replica = (id: string, gate = true) => {
    const election = new LeaderElection({
      store,
      name: 'sandbox-reaper',
      replicaId: id,
      clock: () => new Date(clock.t),
      ttlMs: 150_000,
    });
    return new KubernetesProvisioner({
      image: 'i',
      controlUrl: 'ws://192.168.1.10:4747/x',
      tokens,
      connections: connected,
      api: kube,
      now: () => clock.t,
      pollMs: 5,
      resolveHost: async () => ['203.0.113.7'],
      dense: { runsPerPod: 4, maxPods: 1 },
      // The shared state: a run that is open is live, whoever holds it.
      isLive: async ({ runId }) => open.has(runId),
      ...(gate ? { reapGate: () => election.campaign() } : {}),
    });
  };
  const pods = () => kube.all('Pod', NS).map((p) => p.metadata?.name);
  const deletes = () => kube.calls.filter((c) => c.op === 'delete' && c.kind === 'Pod');
  return { kube, open, clock, replica, pods, deletes };
}

const req = (runId: string, tier?: 'dense') => ({
  orgId: 'org_a',
  runId,
  ...(tier ? { tier } : {}),
});

describe('the reaper with several servers', () => {
  it('never removes the sandbox of a run another server holds', async () => {
    const c = cluster();
    const [a, b] = [c.replica('a'), c.replica('b')];
    c.open.add('run_a').add('run_b');
    await a.acquire(req('run_a'));
    await b.acquire(req('run_b'));
    expect(c.pods()).toHaveLength(2);
    // Each server's own view holds one of the two; the other is "not held here".
    await a.reapOnce();
    await b.reapOnce();
    c.clock.t += 120_000;
    await a.reapOnce();
    await b.reapOnce();
    expect(c.pods()).toHaveLength(2);
    expect(c.deletes()).toHaveLength(0);
  });

  it('keeps the sandbox of a run whose server died and another took over', async () => {
    const c = cluster();
    const a = c.replica('a');
    const b = c.replica('b');
    c.open.add('run_a');
    await a.acquire(req('run_a'));
    // Server a is gone (its process and memory with it); b drives the run now and reaps.
    await b.reapOnce();
    await b.recover();
    expect(c.pods()).toHaveLength(1);
    expect(c.deletes()).toHaveLength(0);
  });

  it('removes the sandbox of an ended run once, and only on the server that holds the reaper lease', async () => {
    const c = cluster();
    const [a, b] = [c.replica('a'), c.replica('b')];
    c.open.add('run_a');
    await a.acquire(req('run_a'));
    c.open.delete('run_a'); // the run ended and its server was lost before it gave the sandbox back
    const first = await b.reapOnce();
    const second = await a.reapOnce();
    // b took the lease first; a (which still holds the lease's absence of) does not reap while b leads.
    expect(first?.removed.map((r) => r.runId)).toEqual(['run_a']);
    expect(second).toBeUndefined();
    expect(c.deletes()).toHaveLength(1);
    expect(c.pods()).toHaveLength(0);
    // And again: nothing left to remove.
    expect((await b.reapOnce())?.removed).toEqual([]);
    expect(c.deletes()).toHaveLength(1);
  });

  it('keeps a dense pod that holds runs of both servers, and loses only the places of ended runs', async () => {
    const c = cluster();
    const [a, b] = [c.replica('a'), c.replica('b')];
    c.open.add('run_a').add('run_b').add('run_c');
    const la = await a.acquire(req('run_a', 'dense'));
    const lb = await b.acquire(req('run_b', 'dense'));
    await b.acquire(req('run_c', 'dense'));
    c.clock.t += 3_600_000; // well past the idle time
    c.open.delete('run_c');
    await a.reapOnce();
    await b.reapOnce();
    expect(c.pods()).toEqual(['krama-dense-0']);
    const slots = Object.keys(
      JSON.parse(c.kube.one('Pod', NS).metadata?.annotations?.['krama.dev/dense-runs'] ?? '{}'),
    );
    expect(slots.sort()).toEqual(['run_a', 'run_b']);
    // Once every run has ended the pod is idle and goes, by the one server that reaps.
    // The servers give the places of their ended runs back as they end.
    c.open.clear();
    await a.release(la);
    await b.release(lb);
    await a.reapOnce();
    await b.reapOnce();
    expect(c.pods()).toEqual([]);
    expect(c.deletes()).toHaveLength(1);
  });

  it('lets a new server start without touching what other servers drive', async () => {
    const c = cluster();
    const a = c.replica('a');
    c.open.add('run_live').add('run_dense');
    await a.acquire(req('run_live'));
    await a.acquire(req('run_dense', 'dense'));
    c.open.add('run_gone');
    await a.acquire(req('run_gone'));
    c.open.delete('run_gone');
    // A server that starts holds nothing, and recovers at start with no list of held runs.
    const fresh = c.replica('fresh');
    const report = await fresh.recover();
    expect(report.removed.map((r) => r.runId)).toEqual(['run_gone']);
    expect(c.pods().sort()).toHaveLength(2);
    expect(c.pods()).toContain('krama-dense-0');
  });

  it('removes nothing on a guess when the shared state cannot be read', async () => {
    const c = cluster();
    const a = c.replica('a');
    await a.acquire(req('run_a'));
    const blind = new KubernetesProvisioner({
      image: 'i',
      controlUrl: 'ws://192.168.1.10:4747/x',
      tokens,
      connections: connected,
      api: c.kube,
      now: () => c.clock.t,
      resolveHost: async () => ['203.0.113.7'],
      isLive: async () => {
        throw new Error('database away');
      },
    });
    await blind.recover();
    expect(c.pods()).toHaveLength(1);
  });

  it('behaves as before without a shared oracle: a server removes what it does not hold', async () => {
    const kube = new FakeKube();
    const mk = () =>
      new KubernetesProvisioner({
        image: 'i',
        controlUrl: 'ws://192.168.1.10:4747/x',
        tokens,
        connections: connected,
        api: kube,
        resolveHost: async () => ['203.0.113.7'],
      });
    await mk().acquire(req('run_a'));
    expect((await mk().recover()).removed).toHaveLength(1);
  });
});
