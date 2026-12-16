/* eslint-disable @typescript-eslint/no-explicit-any -- the pod specs under test are read as loose JSON */
import { type JoinTokenMinter, type RunnerConnections } from '@kramahq/engine';
import { describe, expect, it } from 'vitest';
import {
  KubernetesProvisioner,
  denseRunnerId,
  namespaceFor,
  type KubernetesProvisionerOptions,
} from '../src/index.js';
import { FakeKube } from './fake-kube.js';

let n = 0;
const tokens: JoinTokenMinter = { mint: () => `krj1.TOKEN-${++n}.mac` };
const connected: RunnerConnections = { whenConnected: async () => undefined };

function setup(o: Partial<KubernetesProvisionerOptions> = {}) {
  const kube = new FakeKube();
  let now = Date.parse('2026-12-16T10:00:00Z');
  const p = new KubernetesProvisioner({
    image: 'krama/runner:test',
    controlUrl: 'ws://192.168.1.10:4747/api/v1/runners/connect',
    tokens,
    connections: connected,
    api: kube,
    now: () => now,
    pollMs: 5,
    connectTimeoutMs: 400,
    resolveHost: async () => ['203.0.113.7'],
    ...o,
  });
  return { kube, p, advance: (ms: number) => (now += ms), now: () => now };
}

const NS_A = namespaceFor('krama', 'org_a');
const NS_B = namespaceFor('krama', 'org_b');
const req = (orgId: string, runId: string, tier?: 'dense' | 'run') => ({
  orgId,
  runId,
  ...(tier ? { tier } : {}),
});
const slotsOf = (pod: { metadata?: { annotations?: Record<string, string> } }) =>
  Object.keys(JSON.parse(pod.metadata?.annotations?.['krama.dev/dense-runs'] ?? '{}'));

describe('nodes the cluster autoscaler can add and remove', () => {
  it('gives a sandbox pod its class resources, a priority class, a toleration and a node selector', async () => {
    const { kube, p } = setup({
      nodeSelector: { 'krama.dev/pool': 'sandbox' },
      tolerations: [{ key: 'krama.dev/sandbox', operator: 'Exists', effect: 'NoSchedule' }],
      priorityClass: { active: 'krama-sandbox-active', warm: 'krama-sandbox-warm' },
      org: (id) => (id === 'org_a' ? { resources: { cpus: 2, memoryMb: 3072 } } : {}),
    });
    await p.acquire(req('org_a', 'run_1'));
    await p.acquire(req('org_b', 'run_2'));
    const [a, b] = [kube.one('Pod', NS_A), kube.one('Pod', NS_B)];
    const spec = (x: typeof a) => x.spec as Record<string, any>;
    expect(spec(a)).toMatchObject({
      priorityClassName: 'krama-sandbox-active',
      nodeSelector: { 'krama.dev/pool': 'sandbox' },
      tolerations: [{ key: 'krama.dev/sandbox', operator: 'Exists', effect: 'NoSchedule' }],
    });
    // The organisation's class sets requests and limits; one with none gets the deployment's defaults.
    expect(spec(a).containers[0].resources.limits).toMatchObject({
      cpu: '2000m',
      memory: '3072Mi',
    });
    expect(spec(a).containers[0].resources.requests).toMatchObject({ memory: '3072Mi' });
    expect(spec(b).containers[0].resources.limits).toMatchObject({
      cpu: '1000m',
      memory: '2048Mi',
    });
    // A pod that holds a run is never moved by an autoscaler.
    expect(a.metadata?.annotations).toMatchObject({
      'cluster-autoscaler.kubernetes.io/safe-to-evict': 'false',
      'karpenter.sh/do-not-disrupt': 'true',
    });
  });

  it('makes the pods of a warm pool the first to give way, and protects a claimed one', async () => {
    const { kube, p } = setup({
      mode: 'agent-sandbox',
      priorityClass: { active: 'krama-sandbox-active', warm: 'krama-sandbox-warm' },
      protectClaimed: true,
      tolerations: [{ key: 'krama.dev/sandbox', operator: 'Exists' }],
      org: () => ({ warmPoolSize: 2 }),
    });
    await p.ensureOrg('org_a');
    const tpl = kube.one('SandboxTemplate', NS_A).spec as any;
    expect(tpl.podTemplate.spec).toMatchObject({
      priorityClassName: 'krama-sandbox-warm',
      tolerations: [{ key: 'krama.dev/sandbox', operator: 'Exists' }],
    });
    expect(
      tpl.podTemplate.metadata.annotations['cluster-autoscaler.kubernetes.io/safe-to-evict'],
    ).toBe('true');
    const budget = kube.one('PodDisruptionBudget', NS_A).spec as any;
    expect(budget.maxUnavailable).toBe(0);
    expect(budget.selector.matchExpressions).toEqual([
      { key: 'krama.dev/run', operator: 'Exists' },
    ]);
    // A run's own sandbox is made with the active class.
    const own = await p.acquire(req('org_a', 'run_1'));
    expect(own.handle).toMatch(/\/sandbox\//);
    const sandbox = kube.one('Sandbox', NS_A).spec as any;
    expect(sandbox.podTemplate.spec.priorityClassName).toBe('krama-sandbox-active');
  });
});

describe('the warm pool, as the controller sees and sets it', () => {
  const pod = (name: string, ns: string, labels: Record<string, string>, phase = 'Running') => ({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, namespace: ns, labels: { 'krama.dev/managed': 'true', ...labels } },
    status: { phase },
  });

  it('counts warm, active and pending sandboxes per organisation, from that organisation’s own namespace', async () => {
    const { kube, p } = setup({ mode: 'agent-sandbox', org: () => ({ warmPoolSize: 2 }) });
    await p.ensureOrg('org_a');
    await p.ensureOrg('org_b');
    kube.put(pod('w1', NS_A, {}));
    kube.put(pod('w2', NS_A, {}, 'Pending'));
    kube.put(pod('r1', NS_A, { 'krama.dev/run': 'run_1' }));
    kube.put(pod('w3', NS_B, {}));
    const seen = Object.fromEntries((await p.observe()).map((o) => [o.orgId, o]));
    expect(seen['org_a']).toMatchObject({
      warmSupported: true,
      warm: 1,
      warmTarget: 2,
      active: 1,
      pending: 1,
    });
    expect(seen['org_b']).toMatchObject({ warm: 1, active: 0, pending: 0 });
  });

  it('sets the size of one pool and its quota, changes nothing the second time, and survives a namespace refresh', async () => {
    const { kube, p, advance } = setup({
      mode: 'agent-sandbox',
      autoscaledWarmPools: true,
      setupTtlMs: 100,
      org: () => ({ warmPoolSize: 1, concurrentRuns: 4 }),
    });
    await p.ensureOrg('org_a');
    await p.resizeWarmPool('org_a', 6);
    expect(kube.one('SandboxWarmPool', NS_A).spec).toMatchObject({ replicas: 6 });
    const quota = () => (kube.one('ResourceQuota', NS_A).spec as any).hard.pods;
    expect(quota()).toBe('10');
    const writes = () => kube.calls.filter((c) => c.op === 'replace' || c.op === 'create').length;
    const before = writes();
    await p.resizeWarmPool('org_a', 6);
    expect(writes()).toBe(before);
    // The setup done again later does not put the configured size back over the controller's.
    advance(500);
    await p.ensureOrg('org_a');
    expect(kube.one('SandboxWarmPool', NS_A).spec).toMatchObject({ replicas: 6 });
    await p.resizeWarmPool('org_a', 0);
    expect(kube.one('SandboxWarmPool', NS_A).spec).toMatchObject({ replicas: 0 });
    expect(quota()).toBe('4');
  });

  it('has no pool to size in pod mode, and says so', async () => {
    const { kube, p } = setup();
    await p.acquire(req('org_a', 'run_1'));
    await p.resizeWarmPool('org_a', 3);
    expect(kube.all('SandboxWarmPool')).toHaveLength(0);
    expect((await p.observe())[0]).toMatchObject({ warmSupported: false, active: 1 });
  });
});

describe('the dense tier', () => {
  const dense = { runsPerPod: 2, maxPods: 1 };

  it('puts the organisation’s runs in one long-lived pod, joined as the organisation, with its own limits', async () => {
    const { kube, p } = setup({ dense, tolerations: [{ operator: 'Exists' }] });
    const a = await p.acquire(req('org_a', 'run_1', 'dense'));
    const b = await p.acquire(req('org_a', 'run_2', 'dense'));
    expect(a.tier).toBe('dense');
    expect(b.runnerId).toBe(a.runnerId);
    expect(a.runnerId).toBe(denseRunnerId('org_a', 0));
    const pod = kube.one('Pod', NS_A);
    expect(slotsOf(pod).sort()).toEqual(['run_1', 'run_2']);
    const spec = pod.spec as any;
    // Org identity, no run: the token names the dense scope, and the runner is not told a run id.
    const env = Object.fromEntries(spec.containers[0].env.map((e: any) => [e.name, e.value]));
    expect(env).toMatchObject({ KRAMA_ORG_ID: 'org_a', KRAMA_RUNNER_ID: a.runnerId });
    expect(env['KRAMA_RUN_ID']).toBeUndefined();
    expect(Number(env['KRAMA_MAX_AGENTS'])).toBe(8);
    expect(spec.containers[0].resources.limits.memory).toBe('4096Mi');
    expect(spec.runtimeClassName).toBe('gvisor');
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(pod.metadata?.labels?.['krama.dev/run']).toBeUndefined();
    // The namespace's quota and limit range admit it.
    expect((kube.one('ResourceQuota', NS_A).spec as any).hard.pods).toBe('11');
  });

  it('falls back to a sandbox of the run’s own when its pods are full, and takes the place back when a run leaves', async () => {
    const { kube, p } = setup({ dense });
    const a = await p.acquire(req('org_a', 'run_1', 'dense'));
    await p.acquire(req('org_a', 'run_2', 'dense'));
    const third = await p.acquire(req('org_a', 'run_3', 'dense'));
    expect(third.tier).toBeUndefined();
    expect(third.handle).toMatch(/\/pod\//);
    expect(kube.all('Pod', NS_A)).toHaveLength(2);
    // Releasing a run frees its place and removes nothing else: the pod stays for the other run.
    await p.release(a);
    const dense0 = kube.all('Pod', NS_A).find((x) => x.metadata?.name === 'krama-dense-0')!;
    expect(slotsOf(dense0)).toEqual(['run_2']);
    const fourth = await p.acquire(req('org_a', 'run_4', 'dense'));
    expect(fourth.tier).toBe('dense');
    expect(
      slotsOf(kube.all('Pod', NS_A).find((x) => x.metadata?.name === 'krama-dense-0')!).sort(),
    ).toEqual(['run_2', 'run_4']);
    // Releasing twice is not an error.
    await p.release(a);
  });

  it('starts another pod only while the organisation may have one', async () => {
    const { kube, p } = setup({ dense: { runsPerPod: 1, maxPods: 2 } });
    const leases = [];
    for (const r of ['run_1', 'run_2', 'run_3'])
      leases.push(await p.acquire(req('org_a', r, 'dense')));
    expect(leases.map((l) => l.tier)).toEqual(['dense', 'dense', undefined]);
    expect(
      kube.all('Pod', NS_A).filter((x) => x.metadata?.labels?.['krama.dev/dense']),
    ).toHaveLength(2);
  });

  it('asks nothing of a deployment without the tier: the run gets its own', async () => {
    const { kube, p } = setup();
    const lease = await p.acquire(req('org_a', 'run_1', 'dense'));
    expect(lease.tier).toBeUndefined();
    expect(kube.all('Pod').filter((x) => x.metadata?.labels?.['krama.dev/dense'])).toHaveLength(0);
  });

  it('never gives one organisation a place in another’s pod, or a warm sandbox of another’s pool', async () => {
    const { kube, p } = setup({ dense, mode: 'agent-sandbox', org: () => ({ warmPoolSize: 2 }) });
    const a = await p.acquire(req('org_a', 'run_1', 'dense'));
    const b = await p.acquire(req('org_b', 'run_1', 'dense'));
    expect(a.runnerId).not.toBe(b.runnerId);
    expect(a.handle.startsWith(NS_A)).toBe(true);
    expect(b.handle.startsWith(NS_B)).toBe(true);
    expect(slotsOf(kube.one('Pod', NS_A))).toEqual(['run_1']);
    expect(slotsOf(kube.one('Pod', NS_B))).toEqual(['run_1']);
    // A warm sandbox in A's namespace is never counted for B.
    kube.put({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: 'warm-a',
        namespace: NS_A,
        labels: { 'krama.dev/managed': 'true' },
      },
      status: { phase: 'Running' },
    });
    const seen = Object.fromEntries((await p.observe()).map((o) => [o.orgId, o]));
    expect(seen['org_a']?.warm).toBe(1);
    expect(seen['org_b']?.warm).toBe(0);
    expect(seen['org_a']?.dense).toMatchObject({ pods: 1, runs: 1, runsPerPod: 2 });
  });

  it('takes the last place once when two servers ask together', async () => {
    const kube = new FakeKube();
    const make = () =>
      new KubernetesProvisioner({
        image: 'i',
        controlUrl: 'ws://192.168.1.10:4747/x',
        tokens,
        connections: connected,
        api: kube,
        pollMs: 5,
        resolveHost: async () => ['203.0.113.7'],
        dense: { runsPerPod: 1, maxPods: 1 },
      });
    const [one, two] = [make(), make()];
    const got = await Promise.all([
      one.acquire(req('org_a', 'run_1', 'dense')),
      two.acquire(req('org_a', 'run_2', 'dense')),
    ]);
    // One pod, one place: the other server's run has a sandbox of its own, and nothing is held twice.
    expect(got.filter((l) => l.tier === 'dense')).toHaveLength(1);
    const pods = kube.all('Pod', NS_A);
    const densePod = pods.find((x) => x.metadata?.labels?.['krama.dev/dense'])!;
    expect(slotsOf(densePod)).toHaveLength(1);
  });

  it('removes an idle dense pod when recovering, keeps one that holds a place, and loses the places nobody holds', async () => {
    const { kube, p, advance, now } = setup({ dense, defaultConcurrentRuns: 5 });
    await p.acquire(req('org_a', 'run_1', 'dense'));
    await p.acquire(req('org_a', 'run_2', 'dense'));
    // A second server on the cluster: it holds nothing itself, and is told only run_1 is held.
    const second = new KubernetesProvisioner({
      image: 'i',
      controlUrl: 'ws://192.168.1.10:4747/x',
      tokens,
      connections: connected,
      api: kube,
      now: () => now(),
      dense,
      resolveHost: async () => ['203.0.113.7'],
    });
    advance(60_000);
    const report = await second.recover((runId) => runId === 'run_1');
    expect(report.kept).toEqual([`${NS_A}/dense/krama-dense-0`]);
    expect(slotsOf(kube.one('Pod', NS_A))).toEqual(['run_1']);
    // Nothing holds anything at server start: the pod goes, as a sandbox of a run would.
    const start = await second.recover();
    expect(start.removed.map((r) => r.handle)).toEqual([`${NS_A}/dense/krama-dense-0`]);
    expect(kube.all('Pod', NS_A)).toHaveLength(0);
  });

  it('removes a dense pod that nobody holds a place in when the server stops cleanly', async () => {
    const { kube, p } = setup({ dense });
    await p.acquire(req('org_a', 'run_1', 'dense'));
    await p.close();
    expect(kube.all('Pod', NS_A)).toHaveLength(0);
  });
});
