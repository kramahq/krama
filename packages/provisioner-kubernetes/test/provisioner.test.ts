import { ProvisioningError, type JoinTokenMinter, type RunnerConnections } from '@kramahq/engine';
import { describe, expect, it } from 'vitest';
import {
  KubeError,
  KubernetesProvisioner,
  ipBlock,
  namespaceFor,
  sandboxPodSpec,
  resolveResources,
  type KubernetesProvisionerOptions,
} from '../src/index.js';
import { FakeKube } from './fake-kube.js';

const TOKEN = 'krj1.TOKEN-VALUE-THAT-MUST-STAY-SECRET.mac';
const TOKEN_B64 = Buffer.from(TOKEN).toString('base64');
const tokens: JoinTokenMinter = { mint: () => TOKEN };
const connected: RunnerConnections = { whenConnected: async () => undefined };
const never: RunnerConnections = {
  whenConnected: (_id, o) =>
    new Promise((_res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout')), o.timeoutMs);
      o.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        rej(new Error('aborted'));
      });
    }),
};

function setup(o: Partial<KubernetesProvisionerOptions> = {}) {
  const kube = new FakeKube();
  const lines: string[] = [];
  let now = Date.parse('2026-12-16T10:00:00Z');
  const p = new KubernetesProvisioner({
    image: 'krama/runner:test',
    controlUrl: 'ws://192.168.1.10:4747/api/v1/runners/connect',
    tokens,
    connections: connected,
    api: kube,
    log: (l) => lines.push(l),
    now: () => now,
    pollMs: 5,
    connectTimeoutMs: 400,
    resolveHost: async () => ['203.0.113.7'],
    ...o,
  });
  return { kube, p, lines, now: () => now, advance: (ms: number) => (now += ms) };
}

const request = { orgId: 'org_a', runId: 'run_1', labels: { team: 'blue' }, backends: ['claude'] };
const NS_A = namespaceFor('krama', 'org_a');

/** Everything the adapter stored or logged, as text, with the secret's own data left out. */
function leaks(kube: FakeKube, lines: string[]): string {
  const rest = [...kube.objects.values()].filter((o) => o.kind !== 'Secret');
  return JSON.stringify([rest, lines, kube.calls]);
}

describe('the namespace of an organisation', () => {
  it('sets up a labelled namespace with quota, limits and a default-deny network policy', async () => {
    const { kube, p } = setup({
      defaultConcurrentRuns: 3,
      egress: { internetPorts: [443] },
    });
    await p.acquire(request);
    const ns = kube.one('Namespace');
    expect(ns.metadata?.name).toBe(NS_A);
    expect(ns.metadata?.name).toMatch(/^krama-org-a-[0-9a-f]{8}$/);
    expect(ns.metadata?.labels).toMatchObject({
      'krama.dev/managed': 'true',
      'krama.dev/org': 'org_a',
      'pod-security.kubernetes.io/enforce': 'restricted',
    });
    expect(ns.metadata?.annotations?.['krama.dev/org-id']).toBe('org_a');

    const quota = kube.one('ResourceQuota', NS_A).spec as { hard: Record<string, string> };
    expect(quota.hard).toMatchObject({
      pods: '3',
      'limits.cpu': '12000m',
      'limits.memory': '24576Mi',
      persistentvolumeclaims: '0',
    });
    const limits = (
      kube.one('LimitRange', NS_A).spec as { limits: { type: string; max?: object }[] }
    ).limits;
    expect(limits.find((l) => l.type === 'Container')?.max).toMatchObject({
      cpu: '4000m',
      memory: '8192Mi',
    });

    const policies = kube.all('NetworkPolicy', NS_A);
    expect(policies.map((n) => n.metadata?.name).sort()).toEqual([
      'krama-allow-dns',
      'krama-allow-egress',
      'krama-default-deny',
    ]);
    const deny = policies.find((n) => n.metadata?.name === 'krama-default-deny');
    expect(deny?.spec).toEqual({ podSelector: {}, policyTypes: ['Ingress', 'Egress'] });
    const egress = (
      policies.find((n) => n.metadata?.name === 'krama-allow-egress')?.spec as {
        egress: {
          to: { ipBlock: { cidr: string; except?: string[] } }[];
          ports: { port: number }[];
        }[];
      }
    ).egress;
    // The control plane, then the public internet minus the private ranges and the metadata address.
    expect(egress[0]).toMatchObject({
      to: [{ ipBlock: { cidr: '192.168.1.10/32' } }],
      ports: [{ port: 4747 }],
    });
    expect(egress[1]?.to[0]?.ipBlock).toMatchObject({ cidr: '0.0.0.0/0' });
    expect(egress[1]?.to[0]?.ipBlock.except).toContain('169.254.0.0/16');
    expect(egress[1]?.to[0]?.ipBlock.except).toContain('10.0.0.0/8');
    expect(JSON.stringify(egress)).not.toContain('169.254.169.254/32"}'); // never an allow
  });

  it('is idempotent: a second run creates nothing, a changed policy replaces only what changed', async () => {
    let concurrent: number | null = 2;
    const { kube, p, advance } = setup({
      org: () => ({ concurrentRuns: concurrent }),
      setupTtlMs: 1000,
    });
    await p.acquire(request);
    const firstSetup = kube.createdKinds().filter((k) => k !== 'Pod' && k !== 'Secret');
    expect(firstSetup).toEqual([
      'Namespace',
      'ResourceQuota',
      'LimitRange',
      'NetworkPolicy',
      'NetworkPolicy',
      'NetworkPolicy',
    ]);
    kube.calls = [];
    await p.acquire({ ...request, runId: 'run_2' });
    expect(kube.calls.some((c) => c.kind === 'ResourceQuota')).toBe(false);
    // After the trust window, setup is checked again and an unchanged namespace is left alone.
    advance(2000);
    kube.calls = [];
    await p.acquire({ ...request, runId: 'run_3' });
    expect(
      kube.calls.filter((c) => c.op === 'create' && c.kind !== 'Pod' && c.kind !== 'Secret'),
    ).toEqual([]);
    expect(kube.calls.filter((c) => c.op === 'replace' && c.kind !== 'Secret')).toEqual([]);
    // The organisation's quota changed: the ResourceQuota is replaced, the others are not touched.
    concurrent = 5;
    advance(2000);
    kube.calls = [];
    await p.acquire({ ...request, runId: 'run_4' });
    expect(
      kube.calls.filter((c) => c.op === 'replace' && c.kind !== 'Secret').map((c) => c.kind),
    ).toEqual(['ResourceQuota']);
    expect((kube.one('ResourceQuota', NS_A).spec as { hard: { pods: string } }).hard.pods).toBe(
      '5',
    );
  });

  it('never adopts a namespace it did not make for this organisation', async () => {
    const { kube, p } = setup();
    kube.put({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: NS_A, labels: { team: 'x' } },
    });
    await expect(p.acquire(request)).rejects.toThrow(/not this organisation's sandbox namespace/);
    expect(kube.all('Pod')).toHaveLength(0);
  });

  it('gives each organisation its own namespace, and ids that slug alike do not collide', async () => {
    const { kube, p } = setup();
    const a = await p.acquire(request);
    const b = await p.acquire({ ...request, orgId: 'org-a', runId: 'run_b' });
    expect(a.handle.split('/')[0]).not.toBe(b.handle.split('/')[0]);
    expect(kube.all('Namespace')).toHaveLength(2);
    expect(namespaceFor('krama', 'Org_A!')).not.toBe(namespaceFor('krama', 'org-a'));
    expect(namespaceFor('krama', 'x'.repeat(200)).length).toBeLessThanOrEqual(63);
  });

  it('binds the server to a role in the namespace before it creates anything else, when RBAC is least-privilege', async () => {
    const { kube, p } = setup({
      bindClusterRole: {
        name: 'krama-sandbox-manager',
        serviceAccount: { name: 'krama', namespace: 'krama-system' },
      },
    });
    await p.acquire(request);
    const kinds = kube.createdKinds();
    expect(kinds.indexOf('RoleBinding')).toBe(1);
    const rb = kube.one('RoleBinding', NS_A);
    expect(rb).toMatchObject({
      roleRef: { kind: 'ClusterRole', name: 'krama-sandbox-manager' },
      subjects: [{ kind: 'ServiceAccount', name: 'krama', namespace: 'krama-system' }],
    });
  });
});

describe('pod mode', () => {
  it('creates one locked-down pod for the run, with the token only in a Secret the pod mounts', async () => {
    const { kube, p, lines } = setup();
    const lease = await p.acquire(request);
    expect(lease).toMatchObject({
      orgId: 'org_a',
      runId: 'run_1',
      placement: 'hosted',
      provisioner: 'kubernetes',
    });
    expect(lease.runnerId).toMatch(/^rnr_h_[0-9a-f]{16}$/);
    expect(lease.handle).toMatch(new RegExp(`^${NS_A}/pod/krama-rnr-h-[0-9a-f]{16}$`));

    const pod = kube.one('Pod', NS_A);
    expect(pod.metadata?.labels).toMatchObject({
      'krama.dev/managed': 'true',
      'krama.dev/org': 'org_a',
      'krama.dev/run': 'run_1',
      'krama.dev/runner': lease.runnerId,
      'label.krama.dev/team': 'blue',
    });
    expect(pod.metadata?.annotations?.['krama.dev/run-id']).toBe('run_1');
    const spec = pod.spec as {
      runtimeClassName: string;
      automountServiceAccountToken: boolean;
      hostNetwork: boolean;
      activeDeadlineSeconds: number;
      securityContext: Record<string, unknown>;
      containers: {
        image: string;
        env: { name: string; value?: string; valueFrom?: unknown }[];
        securityContext: Record<string, unknown>;
        resources: { limits: Record<string, string>; requests: Record<string, string> };
        volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[];
      }[];
      volumes: { name: string; secret?: { secretName: string; defaultMode: number } }[];
    };
    expect(spec).toMatchObject({
      runtimeClassName: 'gvisor',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      restartPolicy: 'Never',
      activeDeadlineSeconds: 6 * 3600,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 10001,
        fsGroup: 10001,
        seccompProfile: { type: 'RuntimeDefault' },
      },
    });
    const c = spec.containers[0]!;
    expect(c.image).toBe('krama/runner:test');
    expect(c.securityContext).toMatchObject({
      privileged: false,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      runAsNonRoot: true,
      capabilities: { drop: ['ALL'] },
    });
    expect(c.resources.limits).toMatchObject({ cpu: '1000m', memory: '2048Mi' });
    expect(c.resources.requests).toMatchObject({ cpu: '250m', memory: '2048Mi' });
    // The sandbox may write to its workspace, home and temp, and nowhere else; no host path, no service-account token.
    expect(spec.volumes.map((v) => v.name).sort()).toEqual(['home', 'join', 'tmp', 'workspace']);
    expect(JSON.stringify(spec)).not.toContain('hostPath');
    const env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
    expect(env).toMatchObject({
      KRAMA_CONTROL_URL: 'ws://192.168.1.10:4747/api/v1/runners/connect',
      KRAMA_ALLOW_INSECURE_LINK: '1',
      KRAMA_RUNNER_ID: lease.runnerId,
      KRAMA_ORG_ID: 'org_a',
      KRAMA_RUN_ID: 'run_1',
      KRAMA_BACKENDS: 'claude',
      KRAMA_JOIN_TOKEN_FILE: '/var/run/krama/join/token',
    });
    expect(env['KRAMA_JOIN_TOKEN']).toBeUndefined();

    // The token is in the Secret (immutable, labelled for recovery) and in no other object, label, annotation or log.
    const secret = kube.one('Secret', NS_A);
    expect((secret.data as Record<string, string>)['token']).toBe(TOKEN_B64);
    expect(secret.immutable).toBe(true);
    expect(secret.metadata?.labels?.['krama.dev/runner']).toBe(lease.runnerId);
    expect(spec.volumes.find((v) => v.name === 'join')?.secret).toMatchObject({
      secretName: secret.metadata?.name,
      defaultMode: 0o440,
    });
    const everything = leaks(kube, lines);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(TOKEN_B64);
    // The secret goes with the pod should anything but this adapter delete the pod.
    expect(secret.metadata?.ownerReferences?.[0]).toMatchObject({
      kind: 'Pod',
      name: pod.metadata?.name,
    });
  });

  it('release removes the pod and its secret, and is idempotent', async () => {
    const { kube, p } = setup();
    const lease = await p.acquire(request);
    await p.release(lease, 'run over');
    expect(kube.all('Pod')).toHaveLength(0);
    expect(kube.all('Secret')).toHaveLength(0);
    await expect(p.release(lease)).resolves.toBeUndefined();
    // Other runs' pods are untouched.
    const other = await p.acquire({ ...request, runId: 'run_2' });
    const third = await p.acquire({ ...request, runId: 'run_3' });
    await p.release(other);
    expect(kube.all('Pod').map((x) => x.metadata?.labels?.['krama.dev/runner'])).toEqual([
      third.runnerId,
    ]);
  });

  it('a run that gave its sandbox back (hibernation) gets a new pod under a new runner id, in the same namespace', async () => {
    const { kube, p } = setup();
    const first = await p.acquire(request);
    await p.release(first, 'hibernated');
    expect(kube.all('Pod')).toHaveLength(0);

    const second = await p.acquire(request);
    expect(second.runId).toBe(first.runId);
    expect(second.runnerId).not.toBe(first.runnerId);
    const pods = kube.all('Pod');
    expect(pods).toHaveLength(1);
    expect(pods[0]!.metadata?.namespace).toBe(NS_A);
    expect(pods[0]!.metadata?.labels?.['krama.dev/runner']).toBe(second.runnerId);
    // Releasing the first again touches nothing of the second.
    await p.release(first, 'hibernated');
    expect(kube.all('Pod')).toHaveLength(1);
  });

  it('clamps what a run asks for to the ceiling', async () => {
    const { kube, p } = setup();
    await p.acquire({
      ...request,
      resources: { cpus: 64, memoryMb: 1_000_000, lifetimeSec: 10 ** 9 },
    });
    const spec = kube.one('Pod').spec as {
      activeDeadlineSeconds: number;
      containers: { resources: { limits: Record<string, string> } }[];
    };
    expect(spec.activeDeadlineSeconds).toBe(24 * 3600);
    expect(spec.containers[0]?.resources.limits).toMatchObject({ cpu: '4000m', memory: '8192Mi' });
  });

  it('removes what it created and says why when the runner never connects, without the token', async () => {
    const { kube, p } = setup({ connections: never, connectTimeoutMs: 60 });
    kube.podBehavior = 'pending';
    const err = await p.acquire(request).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProvisioningError);
    expect((err as ProvisioningError).code).toBe('timeout');
    expect((err as Error).message).toMatch(/did not connect.*Unschedulable/);
    expect((err as Error).message).not.toContain(TOKEN);
    expect(kube.all('Pod')).toHaveLength(0);
    expect(kube.all('Secret')).toHaveLength(0);
  });

  it('stops waiting when the image cannot be pulled', async () => {
    const { kube, p } = setup({ connections: never, connectTimeoutMs: 5000 });
    kube.podBehavior = 'pull-fail';
    const started = Date.now();
    const err = await p.acquire(request).catch((e: unknown) => e);
    expect((err as ProvisioningError).code).toBe('failed');
    expect((err as Error).message).toMatch(/ImagePullBackOff/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(kube.all('Pod')).toHaveLength(0);
  });

  it('reports a quota refusal as a limit, an unreachable cluster as unavailable, and cancels on abort', async () => {
    const a = setup();
    a.kube.failCreate = {
      kind: 'Pod',
      error: new KubeError(
        403,
        'pods "x" is forbidden: exceeded quota: krama-sandboxes',
        'Forbidden',
      ),
    };
    await expect(a.p.acquire(request)).rejects.toMatchObject({ code: 'limit' });
    expect(a.kube.all('Secret')).toHaveLength(0);

    const b = setup();
    b.kube.failCreate = { kind: 'Namespace', error: new KubeError(0, 'connect ECONNREFUSED') };
    await expect(b.p.acquire(request)).rejects.toMatchObject({ code: 'unavailable' });

    const c = setup({ connections: never, connectTimeoutMs: 5000 });
    const ac = new AbortController();
    const pending = c.p.acquire(request, { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await expect(pending).rejects.toMatchObject({ code: 'canceled' });
    expect(c.kube.all('Pod')).toHaveLength(0);
  });
});

describe('agent-sandbox mode', () => {
  it('sets up a template and creates a Sandbox of its own when there is no warm pool', async () => {
    const { kube, p, lines } = setup({ mode: 'agent-sandbox' });
    const lease = await p.acquire(request);
    expect(lease.handle).toMatch(new RegExp(`^${NS_A}/sandbox/`));
    const tpl = kube.one('SandboxTemplate', NS_A);
    expect(tpl.apiVersion).toBe('extensions.agents.x-k8s.io/v1beta1');
    const podSpec = (tpl.spec as { podTemplate: { spec: Record<string, unknown> } }).podTemplate
      .spec;
    expect(podSpec).toMatchObject({
      runtimeClassName: 'gvisor',
      automountServiceAccountToken: false,
      securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
    });
    expect(
      (podSpec['containers'] as { securityContext: object }[])[0]?.securityContext,
    ).toMatchObject({
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    });
    expect(kube.all('SandboxWarmPool')).toHaveLength(0);
    expect(kube.all('SandboxClaim')).toHaveLength(0);
    expect(kube.one('Sandbox', NS_A).apiVersion).toBe('agents.x-k8s.io/v1beta1');
    expect(kube.one('Sandbox', NS_A).spec).toMatchObject({
      service: false,
      shutdownPolicy: 'Delete',
    });
    expect(tpl.spec).toMatchObject({ networkPolicyManagement: 'Unmanaged' });
    expect(kube.all('Pod', NS_A)).toHaveLength(1);
    expect(
      (kube.one('ResourceQuota', NS_A).spec as { hard: Record<string, string> }).hard,
    ).toMatchObject({
      'count/sandboxes.agents.x-k8s.io': '10',
    });
    // The template holds no token and no identity.
    expect(JSON.stringify(tpl)).not.toContain('KRAMA_RUNNER_ID');
    expect(leaks(kube, lines)).not.toContain(TOKEN);

    await p.release(lease);
    expect(kube.all('Sandbox')).toHaveLength(0);
    expect(kube.all('Pod')).toHaveLength(0);
    expect(kube.all('Secret')).toHaveLength(0);
  });

  it('claims from the organisation’s own warm pool and hands over the token through exec only', async () => {
    const orgPolicy = (id: string) =>
      id === 'org_a' ? { warmPoolSize: 3, concurrentRuns: 4 } : {};
    const { kube, p, lines } = setup({ mode: 'agent-sandbox', org: orgPolicy });
    await p.ensureOrg('org_a');
    // The pool has started one sandbox: only then is there something to claim.
    kube.put({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: 'warm-0',
        namespace: NS_A,
        labels: { 'krama.dev/managed': 'true', 'app.kubernetes.io/managed-by': 'krama' },
      },
      status: { phase: 'Running' },
    });
    const lease = await p.acquire(request);
    expect(lease.handle).toMatch(new RegExp(`^${NS_A}/claim/`));
    expect(lease.warm).toBe(true);
    const pool = kube.one('SandboxWarmPool', NS_A);
    expect(pool.spec).toMatchObject({ replicas: 3, sandboxTemplateRef: { name: 'krama-runner' } });
    expect((kube.one('ResourceQuota', NS_A).spec as { hard: { pods: string } }).hard.pods).toBe(
      '7',
    );
    const claim = kube.one('SandboxClaim', NS_A);
    expect(claim.spec).toMatchObject({
      warmPoolRef: { name: 'krama-runner' },
      lifecycle: { shutdownPolicy: 'Delete' },
      additionalPodMetadata: { labels: { 'krama.dev/runner': lease.runnerId } },
    });
    expect(claim.metadata?.labels?.['krama.dev/runner']).toBe(lease.runnerId);

    expect(kube.execs).toHaveLength(1);
    const exec = kube.execs[0]!;
    expect(exec.namespace).toBe(NS_A);
    expect(exec.container).toBe('runner');
    expect(JSON.parse(exec.stdin)).toEqual({
      runnerId: lease.runnerId,
      token: TOKEN,
      orgId: 'org_a',
      runId: 'run_1',
    });
    expect(exec.command.join(' ')).not.toContain(TOKEN);
    expect(kube.all('Secret')).toHaveLength(0);
    expect(leaks(kube, lines)).not.toContain(TOKEN);

    // Another organisation gets no pool unless its own policy asks for one: pools are never shared.
    const other = await p.acquire({ ...request, orgId: 'org_b', runId: 'run_b' });
    expect(other.handle).toMatch(/\/sandbox\//);
    const nsB = namespaceFor('krama', 'org_b');
    expect(kube.all('SandboxWarmPool', nsB)).toHaveLength(0);
    expect(kube.all('SandboxTemplate', nsB)).toHaveLength(1);

    await p.release(lease);
    expect(kube.all('SandboxClaim', NS_A)).toHaveLength(0);
    expect(kube.all('Sandbox', NS_A)).toHaveLength(0);
    // Only the pool's own warm sandbox is left.
    expect(kube.all('Pod', NS_A).map((x) => x.metadata?.name)).toEqual(['warm-0']);
  });

  it('does not wait on a pool that has nothing warm yet: the run gets a sandbox of its own', async () => {
    const { kube, p } = setup({ mode: 'agent-sandbox', org: () => ({ warmPoolSize: 3 }) });
    const lease = await p.acquire(request);
    expect(lease.handle).toMatch(/\/sandbox\//);
    expect(lease.warm).toBeUndefined();
    expect(kube.all('SandboxClaim', NS_A)).toHaveLength(0);
  });

  it('stops a warm pool when the organisation no longer wants one', async () => {
    let size = 2;
    const { kube, p, advance } = setup({
      mode: 'agent-sandbox',
      org: () => ({ warmPoolSize: size }),
      setupTtlMs: 100,
    });
    await p.acquire(request);
    size = 0;
    advance(500);
    await p.acquire({ ...request, runId: 'run_2' });
    expect(kube.one('SandboxWarmPool', NS_A).spec).toMatchObject({ replicas: 0 });
  });

  it('says what is missing when agent-sandbox is not installed', async () => {
    const { kube, p } = setup({ mode: 'agent-sandbox' });
    kube.missing.add('SandboxTemplate');
    const err = await p.acquire(request).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProvisioningError);
    expect((err as Error).message).toMatch(/agent-sandbox installed/);
  });
});

describe('recovery', () => {
  it('removes this owner’s orphans (sandboxes, secrets, expired ones), keeps held ones, and leaves other owners alone', async () => {
    const first = setup();
    const { kube } = first;
    const held = await first.p.acquire(request);
    await first.p.acquire({ ...request, runId: 'run_orphan' });
    await first.p.acquire({ ...request, runId: 'run_exp', resources: { lifetimeSec: 60 } });
    // Another control plane's sandbox on the same cluster.
    const foreign = setup({ owner: 'someone-else' });
    foreign.kube.objects = kube.objects;
    const theirs = await foreign.p.acquire({ ...request, orgId: 'org_z', runId: 'run_z' });
    // A secret left behind with no pod.
    kube.put({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'krama-join-stray',
        namespace: NS_A,
        labels: {
          'krama.dev/managed': 'true',
          'krama.dev/owner': 'default',
          'krama.dev/runner': 'rnr_gone',
        },
      },
    });
    first.advance(120_000);

    // A new server process: it holds nothing itself, and the caller says which runs are still live.
    const fresh = setup({ now: first.now });
    fresh.kube.objects = kube.objects;
    const report = await fresh.p.recover((runId) => runId !== 'run_orphan');
    expect(report.removed.map((r) => r.runId).sort()).toEqual(['run_exp', 'run_orphan']);
    expect(report.removed.find((r) => r.runId === 'run_exp')?.reason).toBe('expired');
    expect(report.removed.find((r) => r.runId === 'run_orphan')?.reason).toBe('orphaned');
    expect(report.kept).toEqual([held.handle]);
    expect(report.failed).toEqual([]);
    const pods = kube.all('Pod').map((x) => x.metadata?.labels?.['krama.dev/runner']);
    expect(pods.sort()).toEqual([held.runnerId, theirs.runnerId].sort());
    const secrets = kube.all('Secret').map((x) => x.metadata?.labels?.['krama.dev/runner']);
    expect(secrets.sort()).toEqual([held.runnerId, theirs.runnerId].sort());
  });

  it('at server start (nothing held) removes every sandbox of the owner', async () => {
    const { kube, p } = setup();
    await p.acquire(request);
    await p.acquire({ ...request, orgId: 'org_b', runId: 'run_b' });
    // A new server process: it does not hold what the old one made.
    const fresh = setup();
    fresh.kube.objects = kube.objects;
    const report = await fresh.p.recover();
    expect(report.removed).toHaveLength(2);
    expect(kube.all('Pod')).toHaveLength(0);
    expect(kube.all('Secret')).toHaveLength(0);
  });

  it('keeps going when one kind cannot be listed', async () => {
    const { kube, p } = setup({ mode: 'agent-sandbox' });
    await p.acquire(request);
    kube.missing.add('SandboxClaim');
    const fresh = setup({ mode: 'agent-sandbox' });
    fresh.kube.objects = kube.objects;
    fresh.kube.missing.add('SandboxClaim');
    const report = await fresh.p.recover();
    expect(report.removed.length).toBeGreaterThan(0);
    expect(report.failed).toEqual([]);
  });
});

describe('manifest builders', () => {
  it('carves the cloud metadata address out of any block that holds it and refuses a rule aimed at it', () => {
    expect(ipBlock('0.0.0.0/0')).toEqual({
      ipBlock: { cidr: '0.0.0.0/0', except: ['169.254.0.0/16'] },
    });
    expect(ipBlock('203.0.113.0/24')).toEqual({ ipBlock: { cidr: '203.0.113.0/24' } });
    expect(ipBlock('::/0')).toEqual({ ipBlock: { cidr: '::/0', except: ['fd00:ec2::254/128'] } });
    expect(() => ipBlock('169.254.169.254')).toThrow(/metadata/);
    expect(() => ipBlock('169.254.0.0/16')).toThrow(/metadata/);
  });

  it('resolves host names to addresses for the policy, and names in-cluster pods when told to', async () => {
    const { kube, p } = setup({
      controlUrl: 'wss://krama.example.com/api/v1/runners/connect',
      egress: {
        hosts: [{ host: 'api.anthropic.com', ports: [443] }],
        controlPlane: undefined,
      },
    });
    await p.acquire(request);
    const rules = JSON.stringify(
      kube.all('NetworkPolicy').find((n) => n.metadata?.name === 'krama-allow-egress')?.spec,
    );
    expect(rules).toContain('203.0.113.7/32');
    expect(rules).toContain('"port":443');

    const inCluster = setup({
      controlUrl: 'ws://krama.krama-system.svc:4747/api/v1/runners/connect',
      egress: {
        controlPlane: {
          peer: { namespace: 'krama-system', labels: { 'app.kubernetes.io/name': 'krama' } },
        },
      },
    });
    await inCluster.p.acquire(request);
    const spec = JSON.stringify(
      inCluster.kube.all('NetworkPolicy').find((n) => n.metadata?.name === 'krama-allow-egress')
        ?.spec,
    );
    expect(spec).toContain('"kubernetes.io/metadata.name":"krama-system"');
    expect(spec).toContain('"port":4747');
  });

  it('builds the same pod spec every time for the same input (so a template can be compared)', () => {
    const input = {
      image: 'x:1',
      resources: resolveResources(undefined),
      env: { A: '1' },
      join: { kind: 'file' } as const,
    };
    expect(sandboxPodSpec(input)).toEqual(sandboxPodSpec(input));
    expect(JSON.stringify(sandboxPodSpec({ ...input, runtimeClassName: undefined }))).not.toContain(
      'runtimeClassName',
    );
  });
});
