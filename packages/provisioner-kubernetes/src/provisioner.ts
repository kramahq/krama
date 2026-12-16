import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  DENSE_JOIN_SCOPE,
  ProvisioningError,
  placeInDense,
  type DensePodLoad,
  type JoinTokenMinter,
  type PoolObservation,
  type RecoveryReport,
  type RunnerConnections,
  type RunnerLease,
  type RunnerProvisioner,
  type RunnerRequest,
  type RunnerResources,
  type SandboxPools,
} from '@kramahq/engine';
import { createKubeApi, loadKubeConfig, type ClientOptions } from './client.js';
import {
  ANN_CREATED,
  ANN_DENSE_RUNS,
  ANN_EXPIRES,
  ANN_ORG_ID,
  ANN_RUN_ID,
  ANN_SPEC_HASH,
  CONTAINER,
  JOIN_FILE,
  LABEL_DENSE,
  LABEL_MANAGED,
  LABEL_OWNER,
  LABEL_RUN,
  LABEL_RUNNER,
  WARM_POOL_NAME,
  claimManifest,
  claimedBudgetManifest,
  densePodManifest,
  densePodName,
  denseRunnerId,
  denseRunsOf,
  joinSecretManifest,
  joinSecretName,
  labelValue,
  limitRangeManifest,
  namespaceFor,
  namespaceManifest,
  networkPolicyManifests,
  podManifest,
  resourceQuotaManifest,
  roleBindingManifest,
  runnerEnv,
  sandboxManifest,
  sandboxPodSpec,
  templateManifest,
  warmPoolManifest,
  workloadName,
  type EgressInput,
  type PodPeer,
  type RunIdentity,
  type Toleration,
} from './manifests.js';
import {
  KubeError,
  V1,
  sandboxKinds,
  type KubeApi,
  type KubeKind,
  type KubeObject,
  type SandboxKinds,
} from './kube-api.js';
import { DEFAULT_RESOURCE_POLICY, resolveResources, type ResourcePolicy } from './resources.js';

export type KubernetesMode = 'pod' | 'agent-sandbox';

/** What one organisation may have, beyond the deployment's defaults. Read when its namespace is set up or refreshed. */
export interface OrgSandboxPolicy {
  /** Sandboxes that may exist at once (the `concurrentRuns` quota). `null` or absent: the adapter's default. */
  concurrentRuns?: number | null | undefined;
  /** Sandboxes kept started and unclaimed for this organisation (agent-sandbox mode). Default: the adapter's. */
  warmPoolSize?: number | undefined;
  /** Addresses this organisation's sandboxes may reach, on top of the deployment's. */
  egress?: { cidr: string; ports?: number[] }[] | undefined;
  /**
   * The organisation's sandbox class: what its sandboxes get when a run asks for nothing (still held to the deployment's
   * ceilings). Absent: the deployment's defaults.
   */
  resources?: RunnerResources | undefined;
}

/**
 * The dense tier of this deployment (ADR-0035, M13.6c): one long-lived pod per organisation (or a small fixed set) that hosts
 * many of that organisation's runs. A run asks for it with `RunnerRequest.tier: 'dense'`; without this option the request is
 * answered with a sandbox of the run's own.
 */
export interface DenseOptions {
  /** Runs one dense pod holds at once. Default 8. */
  runsPerPod: number;
  /** Dense pods one organisation may have. Default 1. */
  maxPods: number;
  /** What one dense pod may use. Default: four times a run's ceiling in CPU and memory, and the workspace of ten runs. */
  resources?: RunnerResources;
  /** How long a dense pod lives before it is replaced (it takes no new run in its last `drainMs`). Default 24 h. */
  lifetimeSec?: number;
  /** A pod this close to its end takes no new run. Default 30 minutes. */
  drainMs?: number;
  /** A dense pod with no run for this long is removed. Default 10 minutes. */
  idleMs?: number;
  /** Agents one run may start, to size the runner's agent limit (`runsPerPod` times this). Default 4. */
  agentsPerRun?: number;
}

export interface EgressOptions {
  /** Where cluster DNS runs. Default: pods labelled `k8s-app=kube-dns` in `kube-system`. A list of CIDRs is also accepted. */
  dns?: PodPeer | { cidrs: string[] };
  /**
   * Where the control plane is, for the NetworkPolicy. Default: the address in `controlUrl` (an IP, or a host name that is
   * resolved to addresses). Name the pods when the control plane runs in this cluster: a policy matches pods, not Services.
   */
  controlPlane?: { peer?: PodPeer; cidrs?: string[]; hosts?: string[]; ports?: number[] };
  /** Other addresses sandboxes may reach (model APIs, git hosts, registries). */
  cidrs?: { cidr: string; ports?: number[] }[];
  /** Host names, resolved to addresses when a namespace is set up or refreshed (a NetworkPolicy knows only addresses). */
  hosts?: { host: string; ports?: number[] }[];
  /** The public internet on these ports, never the private ranges or the cloud metadata address. */
  internetPorts?: number[];
}

export interface KubernetesProvisionerOptions {
  /** The runner image, e.g. `ghcr.io/kramahq/runner:0.1.0`. Pin a version or a digest. */
  image: string;
  /** Where a sandbox reaches the control plane's runner link, as seen from a pod. Given to the runner as `KRAMA_CONTROL_URL`. */
  controlUrl: string;
  /** Mints the one-time token the sandbox joins with (the hub verifies it). */
  tokens: JoinTokenMinter;
  /** How the adapter learns the sandbox has connected (the hub). */
  connections: RunnerConnections;
  /** Replaces the Kubernetes client (tests). Otherwise it is made from `kubeconfig`, `context` and `inCluster`. */
  api?: KubeApi;
  kubeconfig?: string;
  context?: string;
  inCluster?: boolean;
  /** `pod` (default): one Pod per run, no controller needed. `agent-sandbox`: a Sandbox, or a claim on a warm pool. */
  mode?: KubernetesMode;
  /** The API versions of the agent-sandbox kinds, for when the project moves on. */
  sandboxApi?: string;
  extensionsApi?: string;
  /** `gvisor` by default (`kata` for microVMs). `null` or an empty string: the cluster's default runtime, for development only. */
  runtimeClassName?: string | null;
  /** Names this control plane's objects, so two servers on one cluster never remove each other's sandboxes. Default `default`. */
  owner?: string;
  /** Namespaces are `<prefix>-<org>-<hash>`. Default `krama`. */
  namespacePrefix?: string;
  imagePullPolicy?: 'Always' | 'IfNotPresent' | 'Never';
  imagePullSecrets?: string[];
  nodeSelector?: Record<string, string>;
  /** Taints the dedicated sandbox node pool carries, which sandbox pods tolerate (so nothing else lands there). */
  tolerations?: Toleration[];
  /**
   * PriorityClasses (M13.6c): `active` for a pod that holds a run (and a dense pod), `warm` for the pods of a warm pool, which
   * any other pod may displace. They must exist in the cluster (the chart makes them); absent: the cluster's default.
   */
  priorityClass?: { active?: string; warm?: string };
  /**
   * An autoscaler (the pool controller) sizes the warm pools, so setting up a namespace leaves the size of a pool that exists
   * alone instead of putting the configured one back.
   */
  autoscaledWarmPools?: boolean;
  /**
   * A PodDisruptionBudget that stops the scheduler's preemption and node drains from taking a pod that holds a run (a pod
   * claimed from a warm pool keeps its warm, low priority). Needs `policy/v1` PodDisruptionBudget rights.
   */
  protectClaimed?: boolean;
  dense?: DenseOptions;
  resources?: ResourcePolicy;
  /** Sandboxes an organisation may have at once when its quota sets none. Default 10. */
  defaultConcurrentRuns?: number;
  /** Warm sandboxes kept per organisation (agent-sandbox mode). Default 0. */
  warmPoolSize?: number;
  /**
   * Whether a sandbox must be kept, from state every replica shares (the run's record and lease), never from what this process
   * happens to hold. Set when several servers share the cluster: without it a server treats another's live sandboxes as orphans.
   * `createdAt` is when the sandbox was made (ms), absent for a place in a dense pod.
   */
  isLive?: (s: { orgId: string; runId: string; createdAt?: number }) => Promise<boolean>;
  /**
   * Asked before each round of the reaper: only the server that answers true reaps, so a sandbox of an ended run is removed once
   * and two servers never race over the same pod (the pool controller's leader, by lease).
   */
  reapGate?: () => Promise<boolean>;
  /** Reads what one organisation may have. Absent: the defaults above for all. */
  org?: (orgId: string) => OrgSandboxPolicy | Promise<OrgSandboxPolicy>;
  egress?: EgressOptions;
  /** Resolves a host name to addresses (tests). Default: the system resolver. */
  resolveHost?: (host: string) => Promise<string[]>;
  /**
   * Least-privilege RBAC: instead of cluster-wide rights over pods and secrets, each organisation namespace gets a
   * RoleBinding of the server's service account to this ClusterRole (the chart's `krama-sandbox-manager`).
   */
  bindClusterRole?: { name: string; serviceAccount: { name: string; namespace: string } };
  /** How long the sandbox has to connect. Default 120 s (an image pull on a cold node takes a while). */
  connectTimeoutMs?: number;
  /** How long the join token lives. Default 5 minutes (the pod may wait for a node and an image). */
  tokenTtlMs?: number;
  /** How often a starting sandbox is checked. Default 1 s. */
  pollMs?: number;
  /** How long a namespace's setup is trusted before it is checked again. Default 10 minutes. */
  setupTtlMs?: number;
  now?: () => number;
  /** A line about what the adapter did. It never holds the join token or an environment. */
  log?: (line: string) => void;
}

export interface OrgSetup {
  namespace: string;
  warmPoolSize: number;
  resources?: RunnerResources | undefined;
}

interface Held {
  lease: RunnerLease;
  namespace: string;
}

type Kind = 'pod' | 'sandbox' | 'claim' | 'dense';

const DENSE_DEFAULTS = {
  runsPerPod: 8,
  maxPods: 1,
  lifetimeSec: 24 * 3600,
  drainMs: 30 * 60_000,
  idleMs: 10 * 60_000,
  agentsPerRun: 4,
};

/** Waiting reasons of a container that no amount of waiting will start. */
const FATAL_WAITING = new Set([
  'InvalidImageName',
  'ImagePullBackOff',
  'ErrImageNeverPull',
  'CreateContainerConfigError',
  'CreateContainerError',
  'RunContainerError',
]);

/**
 * One sandbox per run on Kubernetes, in the namespace of the run's organisation. Two modes behind the same port:
 * `pod` creates a Pod; `agent-sandbox` creates a Sandbox of the Kubernetes SIG Apps agent-sandbox project (or claims one
 * from the organisation's warm pool). The join token travels in a Secret the pod mounts as a file (or, for a warm sandbox,
 * through the exec stream), never in a label, an annotation, the pod's environment or a log line.
 */
export class KubernetesProvisioner implements RunnerProvisioner, SandboxPools {
  readonly kind = 'kubernetes';
  private readonly api: KubeApi;
  private readonly kinds: SandboxKinds;
  private readonly held = new Map<string, Held>();
  private readonly owner: string;
  private readonly mode: KubernetesMode;
  private readonly policy: ResourcePolicy;
  private readonly runtimeClassName: string | undefined;
  private readonly setups = new Map<string, { at: number; ready: Promise<OrgSetup> }>();
  /** Runs whose sandbox is being made right now: the reaper must not take them for orphans. */
  private readonly starting = new Set<string>();
  private reaper: NodeJS.Timeout | undefined;
  private readonly dense: (Required<Omit<DenseOptions, 'resources'>> & DenseOptions) | undefined;
  /** The namespaces this process has made dense pods in, so a clean stop can remove the ones it leaves empty. */
  private readonly denseNamespaces = new Set<string>();

  constructor(private readonly o: KubernetesProvisionerOptions) {
    const client: ClientOptions = {
      ...(o.kubeconfig ? { kubeconfig: o.kubeconfig } : {}),
      ...(o.context ? { context: o.context } : {}),
      ...(o.inCluster ? { inCluster: true } : {}),
    };
    this.api = o.api ?? createKubeApi(loadKubeConfig(client));
    this.kinds = sandboxKinds(o.sandboxApi, o.extensionsApi);
    this.owner = o.owner ?? 'default';
    this.mode = o.mode ?? 'pod';
    this.policy = o.resources ?? DEFAULT_RESOURCE_POLICY;
    this.runtimeClassName =
      o.runtimeClassName === undefined ? 'gvisor' : o.runtimeClassName || undefined;
    this.dense = o.dense ? { ...DENSE_DEFAULTS, ...o.dense } : undefined;
  }

  /** What one dense pod may use: the runs it holds at the deployment's defaults, memory and disk in full, CPU shared two to one. */
  private denseResources(): Required<RunnerResources> {
    const d = this.dense!;
    const base = this.policy.defaults;
    const given = d.resources ?? {};
    return {
      cpus: given.cpus ?? Math.max(base.cpus, (base.cpus * d.runsPerPod) / 2),
      memoryMb: Math.floor(given.memoryMb ?? base.memoryMb * d.runsPerPod),
      pids: Math.floor(given.pids ?? base.pids * d.runsPerPod),
      workspaceMb: Math.floor(given.workspaceMb ?? base.workspaceMb * d.runsPerPod),
      lifetimeSec: Math.floor(given.lifetimeSec ?? d.lifetimeSec),
    };
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private log(line: string): void {
    this.o.log?.(line);
  }

  /** Checks the cluster answers and the credentials work. Throws `ProvisioningError('unavailable')` when they do not. */
  async check(): Promise<{ version: string; mode: KubernetesMode }> {
    try {
      return { version: await this.api.version(), mode: this.mode };
    } catch (e) {
      throw this.failure(e, 'reaching the Kubernetes API');
    }
  }

  async acquire(
    request: RunnerRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<RunnerLease> {
    const signal = options.signal;
    if (signal?.aborted)
      throw new ProvisioningError('canceled', 'Starting the sandbox was canceled');
    // The dense tier (M13.6c): a place in the organisation's own long-lived sandbox, or, when it has none to give, the run's own.
    if (request.tier === 'dense' && this.dense) {
      const lease = await this.acquireDense(request, signal);
      if (lease) return lease;
      this.log(
        `dense sandboxes of ${request.orgId} are full: ${request.runId} gets one of its own`,
      );
    }
    const setup = await this.ensureOrg(request.orgId);
    const runnerId = `rnr_h_${randomBytes(8).toString('hex')}`;
    const id: RunIdentity = {
      owner: this.owner,
      orgId: request.orgId,
      runId: request.runId,
      runnerId,
    };
    // What the run asked for, over what the organisation's sandbox class gives, over the deployment's defaults.
    const resources = resolveResources(
      withoutUndefined(setup.resources, request.resources),
      this.policy,
    );
    const expiresAt = new Date(this.now() + resources.lifetimeSec * 1000).toISOString();
    // The token exists in this scope only: it goes into one Secret (or one exec stream) and nowhere else.
    const token = this.o.tokens.mint(
      { orgId: request.orgId, runId: request.runId, runnerId },
      this.o.tokenTtlMs ?? 300_000,
    );
    const scrub = (text: string): string => text.split(token).join('[join-token]');
    let namespace: string | undefined;
    let handle: string | undefined;
    const marker = `${request.runId}/${runnerId}`;
    this.starting.add(marker);
    try {
      const ns = setup.namespace;
      namespace = ns;
      // A pool that was just grown has nothing warm yet: the run does not wait for it, it takes a sandbox of its own.
      const warm =
        this.mode === 'agent-sandbox' && setup.warmPoolSize > 0 && (await this.warmReady(ns)) > 0;
      const env = runnerEnv({ controlUrl: this.o.controlUrl, backends: request.backends });
      const deadline = this.now() + (this.o.connectTimeoutMs ?? 120_000);
      const name = workloadName(runnerId);
      let findPod: () => Promise<KubeObject | undefined>;
      if (warm) {
        // A warm sandbox started before this run existed: it waits for a join file, which is written once it is claimed.
        handle = `${ns}/claim/${name}`;
        await this.guard(() =>
          this.api.create(
            claimManifest(this.kinds, {
              namespace: ns,
              id,
              expiresAt,
              extraLabels: request.labels,
            }),
          ),
        );
        const podName = await this.claimedPod(ns, name, deadline, signal);
        findPod = () => this.api.get(V1.pod, ns, podName);
        await this.writeJoinFile(ns, podName, { runnerId, token, id }, deadline, signal, scrub);
      } else {
        const podSpec = sandboxPodSpec({
          image: this.o.image,
          imagePullPolicy: this.o.imagePullPolicy,
          imagePullSecrets: this.o.imagePullSecrets,
          runtimeClassName: this.runtimeClassName,
          resources,
          nodeSelector: this.o.nodeSelector,
          tolerations: this.o.tolerations,
          priorityClassName: this.o.priorityClass?.active,
          // The sandbox controller enforces the lifetime of a Sandbox; for a Pod, Kubernetes does.
          deadlineSec: this.mode === 'pod' ? resources.lifetimeSec : undefined,
          env: {
            ...env,
            KRAMA_RUNNER_ID: runnerId,
            KRAMA_ORG_ID: request.orgId,
            KRAMA_RUN_ID: request.runId,
          },
          join: { kind: 'secret', secretName: joinSecretName(runnerId) },
        });
        const kind: Kind = this.mode === 'agent-sandbox' ? 'sandbox' : 'pod';
        handle = `${ns}/${kind}/${name}`;
        await this.guard(() => this.api.create(joinSecretManifest(ns, id, token, expiresAt)));
        const input = { namespace: ns, id, expiresAt, extraLabels: request.labels, podSpec };
        const made = await this.guard(() =>
          this.api.create(
            kind === 'sandbox' ? sandboxManifest(this.kinds, input) : podManifest(input),
          ),
        );
        await this.adoptSecret(ns, joinSecretName(runnerId), made).catch(() => undefined);
        findPod = () => this.findPod(ns, runnerId);
      }
      const lease: RunnerLease = {
        runnerId,
        orgId: request.orgId,
        runId: request.runId,
        placement: 'hosted',
        provisioner: this.kind,
        handle,
        acquiredAt: new Date(this.now()).toISOString(),
        expiresAt,
        ...(warm ? { warm: true } : {}),
      };
      this.held.set(handle, { lease, namespace: ns });
      this.log(`sandbox ${runnerId} requested for ${request.runId} (${handle})`);
      await this.untilConnected(runnerId, findPod, deadline, signal, scrub);
      return lease;
    } catch (e) {
      // Whatever was created is removed before the failure is reported.
      if (handle) this.held.delete(handle);
      if (namespace) await this.removeRun(namespace, runnerId).catch(() => undefined);
      if (e instanceof ProvisioningError) throw e;
      throw this.failure(e, 'starting the sandbox', scrub);
    } finally {
      this.starting.delete(marker);
    }
  }

  async release(lease: RunnerLease, reason?: string): Promise<void> {
    const ref = parseHandle(lease.handle);
    // A run in a dense pod gives up its place; the pod stays for the organisation's other runs.
    if (ref?.kind === 'dense') await this.releaseSlot(ref.namespace, ref.name, ref.runId);
    else if (ref) await this.removeRun(ref.namespace, lease.runnerId);
    this.held.delete(lease.handle);
    this.log(`sandbox ${lease.runnerId} removed${reason ? ` (${reason.slice(0, 80)})` : ''}`);
  }

  /**
   * Removes the sandboxes (and join secrets) this owner's earlier server left behind. At server start nothing holds any, so
   * all of them go; a caller that does hold some says which with `isHeld`.
   */
  async recover(isHeld?: (runId: string, handle: string) => boolean): Promise<RecoveryReport> {
    const report: RecoveryReport = { removed: [], kept: [], failed: [] };
    const selector = `${LABEL_MANAGED}=true,${LABEL_OWNER}=${labelValue(this.owner)}`;
    let namespaces: KubeObject[];
    try {
      namespaces = await this.api.list(V1.namespace, undefined, selector);
    } catch (e) {
      throw this.failure(e, 'listing the organisation namespaces');
    }
    for (const ns of namespaces) {
      const namespace = ns.metadata?.name;
      if (!namespace) continue;
      const keptRunners = new Set<string>();
      const workloads: { kind: Kind; res: KubeKind }[] = [
        { kind: 'pod', res: V1.pod },
        ...(this.mode === 'agent-sandbox'
          ? [
              { kind: 'claim' as const, res: this.kinds.claim },
              { kind: 'sandbox' as const, res: this.kinds.sandbox },
            ]
          : []),
      ];
      for (const w of workloads) {
        let items: KubeObject[];
        try {
          items = await this.api.list(w.res, namespace, selector);
        } catch (e) {
          // A CRD that is not installed is not a failure of the others.
          if (!(e instanceof KubeError && e.notFound))
            report.failed.push({ handle: `${namespace}/${w.kind}`, message: errorText(e) });
          continue;
        }
        for (const obj of items) {
          const name = obj.metadata?.name;
          if (!name) continue;
          // A pod a Sandbox made goes with its Sandbox.
          if (w.kind === 'pod' && obj.metadata?.ownerReferences?.length) continue;
          if (w.kind === 'pod' && obj.metadata?.labels?.[LABEL_DENSE] === 'true') {
            await this.recoverDense(namespace, obj, isHeld, report, keptRunners);
            continue;
          }
          const handle = `${namespace}/${w.kind}/${name}`;
          const runId = obj.metadata?.annotations?.[ANN_RUN_ID];
          const runner = obj.metadata?.labels?.[LABEL_RUNNER];
          const expires = Date.parse(obj.metadata?.annotations?.[ANN_EXPIRES] ?? '');
          const expired = Number.isFinite(expires) && expires <= this.now();
          const orgOf = obj.metadata?.annotations?.[ANN_ORG_ID];
          const created = Date.parse(obj.metadata?.creationTimestamp ?? '');
          const held =
            this.held.has(handle) ||
            (runId ? isHeld?.(runId, handle) === true : false) ||
            (runId && orgOf && this.o.isLive
              ? await this.o
                  .isLive({
                    orgId: orgOf,
                    runId,
                    ...(Number.isFinite(created) ? { createdAt: created } : {}),
                  })
                  // The shared state cannot be read: nothing is removed on a guess.
                  .catch(() => true)
              : false);
          if (held && !expired) {
            report.kept.push(handle);
            if (runner) keptRunners.add(runner);
            continue;
          }
          try {
            await this.api.delete(w.res, namespace, name);
            report.removed.push({
              handle,
              ...(runId ? { runId } : {}),
              reason: expired ? 'expired' : podEnded(obj) ? 'exited' : 'orphaned',
            });
          } catch (e) {
            report.failed.push({ handle, message: errorText(e) });
          }
        }
      }
      // Join secrets whose sandbox is gone.
      try {
        for (const s of await this.api.list(V1.secret, namespace, selector)) {
          const runner = s.metadata?.labels?.[LABEL_RUNNER];
          const name = s.metadata?.name;
          if (!name || (runner && keptRunners.has(runner))) continue;
          await this.api
            .delete(V1.secret, namespace, name)
            .catch((e: unknown) =>
              report.failed.push({ handle: `${namespace}/secret/${name}`, message: errorText(e) }),
            );
        }
      } catch (e) {
        report.failed.push({ handle: `${namespace}/secret`, message: errorText(e) });
      }
    }
    if (report.removed.length || report.failed.length)
      this.log(
        `recovered sandboxes: removed ${report.removed.length}, kept ${report.kept.length}, failed ${report.failed.length}`,
      );
    return report;
  }

  /** Removes sandboxes past their lifetime now and then, so a run nobody released cannot hold a pod for ever. */
  startReaper(everyMs = 60_000, onError?: (e: unknown) => void): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => {
      this.reapOnce().catch(onError ?? (() => {}));
    }, everyMs);
    this.reaper.unref();
  }

  /**
   * One round of the reaper. With `reapGate` only the server that holds the gate reaps. What is removed is what the shared
   * state calls an orphan (see `isLive`); what this process holds, or is starting, is never removed.
   */
  async reapOnce(): Promise<RecoveryReport | undefined> {
    if (this.o.reapGate && !(await this.o.reapGate())) return undefined;
    return this.recover((_run, handle) => this.held.has(handle) || this.isStarting(handle));
  }

  private isStarting(handle: string): boolean {
    const name = handle.split('/')[2] ?? '';
    return [...this.starting].some((m) => name === workloadName(m.split('/')[1] ?? ''));
  }

  /** Stops the reaper and removes every sandbox this process holds. */
  async close(): Promise<void> {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = undefined;
    await Promise.allSettled(
      [...this.held.values()].map((h) => this.release(h.lease, 'server stopping')),
    );
    // A dense pod this server leaves with no run in it is of no use to anyone: it goes too.
    for (const ns of this.denseNamespaces)
      await this.sweepDense(ns, (pod) => this.liveSlots(pod).length === 0).catch(() => undefined);
  }

  // ---- the namespace of an organisation ----------------------------------------------------------------------------

  /** Sets up (or checks) the organisation's namespace: once, then again after `setupTtlMs`. Idempotent. */
  async ensureOrg(orgId: string): Promise<OrgSetup> {
    const ttl = this.o.setupTtlMs ?? 600_000;
    const cached = this.setups.get(orgId);
    if (cached && this.now() - cached.at < ttl) return cached.ready;
    const ready = this.setupOrg(orgId);
    const entry = { at: this.now(), ready };
    this.setups.set(orgId, entry);
    // A failed setup is not remembered: the next run tries again.
    ready.catch(() => {
      if (this.setups.get(orgId) === entry) this.setups.delete(orgId);
    });
    return ready;
  }

  private async setupOrg(orgId: string): Promise<OrgSetup> {
    const policy = (await this.o.org?.(orgId)) ?? {};
    const namespace = namespaceFor(this.o.namespacePrefix ?? 'krama', orgId);
    const concurrent = policy.concurrentRuns ?? this.o.defaultConcurrentRuns ?? 10;
    let warmPoolSize =
      this.mode === 'agent-sandbox'
        ? Math.max(0, policy.warmPoolSize ?? this.o.warmPoolSize ?? 0)
        : 0;
    const dense = this.dense
      ? { pods: this.dense.maxPods, limits: this.denseResources() }
      : undefined;
    try {
      await this.ensureNamespace(namespace, orgId);
      if (this.o.autoscaledWarmPools && this.mode === 'agent-sandbox') {
        // The pool controller owns the size of a pool that exists; setting up again must not undo what it set.
        const held = await this.api
          .get(this.kinds.warmPool, namespace, WARM_POOL_NAME)
          .catch(() => undefined);
        const replicas = Number((held?.spec as { replicas?: number } | undefined)?.replicas);
        if (Number.isFinite(replicas) && replicas >= 0) warmPoolSize = replicas;
      }
      if (this.o.bindClusterRole)
        await this.apply(
          roleBindingManifest(
            namespace,
            this.o.bindClusterRole.name,
            this.o.bindClusterRole.serviceAccount,
          ),
        );
      await this.apply(
        resourceQuotaManifest({
          namespace,
          pods: concurrent + warmPoolSize,
          ceilings: this.policy.ceilings,
          sandboxes: this.mode === 'agent-sandbox' ? this.kinds : undefined,
          dense,
        }),
      );
      await this.apply(limitRangeManifest(namespace, this.policy, dense?.limits));
      if (this.o.protectClaimed) await this.apply(claimedBudgetManifest(namespace));
      for (const p of networkPolicyManifests(await this.egressFor(namespace, policy)))
        await this.apply(p);
      if (this.mode === 'agent-sandbox') {
        const resources = resolveResources(undefined, this.policy);
        const podSpec = sandboxPodSpec({
          image: this.o.image,
          imagePullPolicy: this.o.imagePullPolicy,
          imagePullSecrets: this.o.imagePullSecrets,
          runtimeClassName: this.runtimeClassName,
          resources,
          nodeSelector: this.o.nodeSelector,
          tolerations: this.o.tolerations,
          // The pods of a pool are the first a busy node gives up; a run that claims one keeps this class (see `protectClaimed`).
          priorityClassName: this.o.priorityClass?.warm,
          env: runnerEnv({ controlUrl: this.o.controlUrl }),
          join: { kind: 'file' },
        });
        await this.apply(templateManifest(this.kinds, namespace, podSpec));
        // A pool that was sized once is kept and set to the current size (0 stops it), never silently left running.
        const existing = await this.api.get(this.kinds.warmPool, namespace, WARM_POOL_NAME);
        if (warmPoolSize > 0 || existing)
          await this.apply(warmPoolManifest(this.kinds, namespace, warmPoolSize));
      }
    } catch (e) {
      throw this.failure(e, `setting up the namespace ${namespace}`);
    }
    this.log(`namespace ${namespace} ready for ${orgId}`);
    return { namespace, warmPoolSize, resources: policy.resources };
  }

  private async ensureNamespace(name: string, orgId: string): Promise<void> {
    let existing = await this.api.get(V1.namespace, undefined, name);
    if (!existing) {
      try {
        await this.api.create(namespaceManifest(name, orgId, this.owner));
        return;
      } catch (e) {
        if (!(e instanceof KubeError && e.conflict)) throw e;
        existing = await this.api.get(V1.namespace, undefined, name);
      }
    }
    // The name is built from the id, but a namespace someone else made with that name is never adopted.
    if (
      existing?.metadata?.labels?.[LABEL_MANAGED] !== 'true' ||
      existing.metadata.annotations?.[ANN_ORG_ID] !== orgId
    )
      throw new ProvisioningError(
        'failed',
        `The namespace ${name} exists and is not this organisation's sandbox namespace`,
      );
  }

  /** Creates the object, or replaces it when what is asked for differs from what is there. */
  private async apply(desired: KubeObject): Promise<void> {
    const kind = { apiVersion: desired.apiVersion ?? '', kind: desired.kind ?? '' };
    const ns = desired.metadata?.namespace;
    const name = desired.metadata?.name ?? '';
    const existing = await this.retryForbidden(() => this.api.get(kind, ns, name));
    if (!existing) {
      try {
        await this.retryForbidden(() => this.api.create(desired));
        return;
      } catch (e) {
        if (!(e instanceof KubeError && e.conflict)) throw e;
        return this.apply(desired);
      }
    }
    const want = desired.metadata?.annotations?.[ANN_SPEC_HASH];
    if (want && existing.metadata?.annotations?.[ANN_SPEC_HASH] === want) return;
    await this.api.replace({
      ...desired,
      metadata: {
        ...desired.metadata,
        ...(existing.metadata?.resourceVersion
          ? { resourceVersion: existing.metadata.resourceVersion }
          : {}),
      },
    });
  }

  /** A new RoleBinding takes a moment to be honoured; until then the API says Forbidden. */
  private async retryForbidden<T>(run: () => Promise<T>): Promise<T> {
    if (!this.o.bindClusterRole) return run();
    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (e) {
        if (!(e instanceof KubeError && e.status === 403) || attempt >= 10) throw e;
        await sleep(Math.min(this.o.pollMs ?? 1000, 500));
      }
    }
  }

  private async egressFor(namespace: string, policy: OrgSandboxPolicy): Promise<EgressInput> {
    const e = this.o.egress ?? {};
    const resolve =
      this.o.resolveHost ??
      (async (host: string) => (await lookup(host, { all: true })).map((a) => a.address));
    const cidrs: { cidr: string; ports?: number[] }[] = [
      ...(e.cidrs ?? []),
      ...(policy.egress ?? []),
    ];
    for (const h of e.hosts ?? [])
      for (const address of await resolve(h.host))
        cidrs.push({ cidr: address, ...(h.ports ? { ports: h.ports } : {}) });
    const control = e.controlPlane ?? {};
    const url = new URL(this.o.controlUrl.replace(/^ws/, 'http'));
    const ports = control.ports ?? [Number(url.port) || (url.protocol === 'https:' ? 443 : 80)];
    const controlCidrs = [...(control.cidrs ?? [])];
    if (!control.peer && !controlCidrs.length)
      for (const host of control.hosts ?? [url.hostname.replace(/^\[|\]$/g, '')])
        if (isIP(host)) controlCidrs.push(host);
        else controlCidrs.push(...(await resolve(host)));
    return {
      namespace,
      ...(e.dns ? { dns: e.dns } : {}),
      controlPlane: { ...(control.peer ? { peer: control.peer } : {}), cidrs: controlCidrs, ports },
      cidrs,
      ...(e.internetPorts?.length ? { internet: { ports: e.internetPorts } } : {}),
    };
  }

  // ---- warm pools: what the pool controller sees and sets -----------------------------------------------------------

  /** Warm sandboxes that are running and unclaimed (they carry no run label). */
  private async warmReady(namespace: string): Promise<number> {
    const pods = await this.api.list(V1.pod, namespace, `${LABEL_MANAGED}=true`);
    return pods.filter((p) => isWarm(p) && p.status?.['phase'] === 'Running').length;
  }

  /**
   * One count per organisation namespace this owner made: warm, claimed, pending, and the dense pods. Counts only. The
   * listing is per namespace (a server holds rights in each, never cluster-wide), so a round costs a few calls an
   * organisation; the pool controller's interval keeps that gentle.
   */
  async observe(): Promise<PoolObservation[]> {
    let namespaces: KubeObject[];
    try {
      namespaces = await this.api.list(
        V1.namespace,
        undefined,
        `${LABEL_MANAGED}=true,${LABEL_OWNER}=${labelValue(this.owner)}`,
      );
    } catch (e) {
      throw this.failure(e, 'listing the organisation namespaces');
    }
    const out: PoolObservation[] = [];
    for (const ns of namespaces) {
      const namespace = ns.metadata?.name;
      const orgId = ns.metadata?.annotations?.[ANN_ORG_ID];
      if (!namespace || !orgId) continue;
      const pods = await this.api.list(V1.pod, namespace, `${LABEL_MANAGED}=true`);
      const dense = pods.filter((p) => p.metadata?.labels?.[LABEL_DENSE] === 'true');
      const rest = pods.filter((p) => p.metadata?.labels?.[LABEL_DENSE] !== 'true');
      const phase = (p: KubeObject) => String(p.status?.['phase'] ?? 'Pending');
      let target = 0;
      if (this.mode === 'agent-sandbox') {
        const pool = await this.api
          .get(this.kinds.warmPool, namespace, WARM_POOL_NAME)
          .catch(() => undefined);
        target = Math.max(
          0,
          Number((pool?.spec as { replicas?: number } | undefined)?.replicas) || 0,
        );
      }
      out.push({
        orgId,
        warmSupported: this.mode === 'agent-sandbox',
        warm: rest.filter((p) => isWarm(p) && phase(p) === 'Running').length,
        warmTarget: target,
        active: rest.filter((p) => !isWarm(p) && ['Pending', 'Running'].includes(phase(p))).length,
        pending: pods.filter((p) => phase(p) === 'Pending').length,
        ...(this.dense
          ? {
              dense: {
                pods: dense.length,
                ready: dense.filter((p) => phase(p) === 'Running').length,
                runs: dense.reduce((n, p) => n + this.liveSlots(p).length, 0),
                runsPerPod: this.dense.runsPerPod,
                maxPods: this.dense.maxPods,
              },
            }
          : {}),
      });
    }
    return out;
  }

  /**
   * Sets how many warm sandboxes the organisation's pool keeps, and the namespace's quota with it (a warm sandbox is a pod).
   * The same size again changes nothing. Only the agent-sandbox mode has a pool.
   */
  async resizeWarmPool(orgId: string, size: number): Promise<void> {
    if (this.mode !== 'agent-sandbox') return;
    const wanted = Math.max(0, Math.floor(size));
    const setup = await this.ensureOrg(orgId);
    const policy = (await this.o.org?.(orgId)) ?? {};
    const concurrent = policy.concurrentRuns ?? this.o.defaultConcurrentRuns ?? 10;
    try {
      await this.apply(warmPoolManifest(this.kinds, setup.namespace, wanted));
      await this.apply(
        resourceQuotaManifest({
          namespace: setup.namespace,
          pods: concurrent + wanted,
          ceilings: this.policy.ceilings,
          sandboxes: this.kinds,
          dense: this.dense
            ? { pods: this.dense.maxPods, limits: this.denseResources() }
            : undefined,
        }),
      );
    } catch (e) {
      throw this.failure(e, `resizing the warm pool of ${setup.namespace}`);
    }
    const cached = this.setups.get(orgId);
    if (cached) cached.ready = cached.ready.then((s) => ({ ...s, warmPoolSize: wanted }));
    this.log(`warm pool of ${orgId} set to ${wanted}`);
  }

  // ---- the dense tier -----------------------------------------------------------------------------------------------

  /** The runs a dense pod holds whose place has not lapsed. */
  private liveSlots(pod: KubeObject): string[] {
    const now = this.now();
    return Object.entries(denseRunsOf(pod))
      .filter(([, until]) => Date.parse(until) > now)
      .map(([runId]) => runId);
  }

  private denseLoad(pod: KubeObject): (DensePodLoad & { obj: KubeObject }) | undefined {
    const name = pod.metadata?.name ?? '';
    const index = Number(/^krama-dense-(\d+)$/.exec(name)?.[1]);
    if (!Number.isInteger(index)) return undefined;
    const phase = String(pod.status?.['phase'] ?? 'Pending');
    const expires = Date.parse(pod.metadata?.annotations?.[ANN_EXPIRES] ?? '');
    const draining =
      phase === 'Failed' ||
      phase === 'Succeeded' ||
      !!pod.metadata?.deletionTimestamp ||
      (Number.isFinite(expires) && expires - this.now() < this.dense!.drainMs) ||
      !!podState(pod).problem;
    return {
      name,
      index,
      runs: this.liveSlots(pod).length,
      state: draining ? 'draining' : phase === 'Running' ? 'ready' : 'starting',
      obj: pod,
    };
  }

  /**
   * A place for the run in one of the organisation's dense pods, starting a pod when none has room and the organisation may
   * have another. `undefined` when every pod is full: the caller falls back to a sandbox of the run's own. Several servers
   * may do this at once: a place is taken by a compare-and-set on the pod, and a pod's creation by its name.
   */
  private async acquireDense(
    request: RunnerRequest,
    signal: AbortSignal | undefined,
  ): Promise<RunnerLease | undefined> {
    const dense = this.dense!;
    const setup = await this.ensureOrg(request.orgId);
    const ns = setup.namespace;
    const resources = resolveResources(
      withoutUndefined(setup.resources, request.resources),
      this.policy,
    );
    const slotUntil = new Date(this.now() + resources.lifetimeSec * 1000).toISOString();
    const marker = `${request.runId}/dense`;
    this.starting.add(marker);
    let taken: { pod: string; runnerId: string } | undefined;
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        if (signal?.aborted)
          throw new ProvisioningError('canceled', 'Starting the sandbox was canceled');
        const pods = await this.guard(() =>
          this.api.list(V1.pod, ns, `${LABEL_DENSE}=true,${LABEL_OWNER}=${labelValue(this.owner)}`),
        );
        const loads: (DensePodLoad & { obj: KubeObject })[] = [];
        for (const p of pods) {
          const load = this.denseLoad(p);
          if (!load) continue;
          // A pod that ended is of no use and holds a name: it goes, and the organisation may start another.
          if (['Failed', 'Succeeded'].includes(String(p.status?.['phase']))) {
            await this.api.delete(V1.pod, ns, load.name).catch(() => undefined);
            continue;
          }
          loads.push(load);
        }
        const plan = placeInDense(loads, dense);
        if (plan.action === 'full') return undefined;
        let podName: string;
        if (plan.action === 'create') {
          const made = await this.createDensePod(request.orgId, ns, plan.index);
          if (!made) continue; // another server made it first: look again
          podName = made;
        } else podName = plan.pod;
        const runnerId = denseRunnerId(request.orgId, Number(/(\d+)$/.exec(podName)?.[1]));
        const got = await this.claimSlot(ns, podName, request.runId, slotUntil);
        if (got === 'full' || got === 'gone') continue;
        taken = { pod: podName, runnerId };
        const handle = `${ns}/dense/${podName}/${request.runId}`;
        const lease: RunnerLease = {
          runnerId,
          orgId: request.orgId,
          runId: request.runId,
          placement: 'hosted',
          provisioner: this.kind,
          handle,
          acquiredAt: new Date(this.now()).toISOString(),
          expiresAt: slotUntil,
          tier: 'dense',
        };
        this.held.set(handle, { lease, namespace: ns });
        this.denseNamespaces.add(ns);
        this.log(`run ${request.runId} placed in dense sandbox ${podName} (${runnerId})`);
        const deadline = this.now() + (this.o.connectTimeoutMs ?? 120_000);
        await this.untilConnected(
          runnerId,
          () => this.api.get(V1.pod, ns, podName),
          deadline,
          signal,
          (t) => t,
        );
        return lease;
      }
      // Several servers kept taking the last place from each other: the run does not wait on them.
      return undefined;
    } catch (e) {
      if (taken) {
        this.held.delete(`${ns}/dense/${taken.pod}/${request.runId}`);
        await this.releaseSlot(ns, taken.pod, request.runId).catch(() => undefined);
      }
      if (e instanceof ProvisioningError) throw e;
      throw this.failure(e, 'placing the run in the dense sandbox');
    } finally {
      this.starting.delete(marker);
    }
  }

  /** Makes dense pod `index` and returns its name; `undefined` when it exists already (another server made it first). */
  private async createDensePod(
    orgId: string,
    ns: string,
    index: number,
  ): Promise<string | undefined> {
    const dense = this.dense!;
    const runnerId = denseRunnerId(orgId, index);
    const resources = this.denseResources();
    const expiresAt = new Date(this.now() + resources.lifetimeSec * 1000).toISOString();
    const token = this.o.tokens.mint(
      { orgId, runId: DENSE_JOIN_SCOPE, runnerId },
      this.o.tokenTtlMs ?? 300_000,
    );
    const scrub = (text: string): string => text.split(token).join('[join-token]');
    const id: RunIdentity = { owner: this.owner, orgId, runId: DENSE_JOIN_SCOPE, runnerId };
    const podSpec = sandboxPodSpec({
      image: this.o.image,
      imagePullPolicy: this.o.imagePullPolicy,
      imagePullSecrets: this.o.imagePullSecrets,
      runtimeClassName: this.runtimeClassName,
      resources,
      nodeSelector: this.o.nodeSelector,
      tolerations: this.o.tolerations,
      priorityClassName: this.o.priorityClass?.active,
      deadlineSec: resources.lifetimeSec,
      env: {
        ...runnerEnv({ controlUrl: this.o.controlUrl }),
        KRAMA_RUNNER_ID: runnerId,
        KRAMA_ORG_ID: orgId,
        // No run id: this runner serves the organisation's runs, each with its own processes and workspace.
        KRAMA_MAX_AGENTS: String(Math.min(256, dense.runsPerPod * dense.agentsPerRun)),
      },
      join: { kind: 'secret', secretName: joinSecretName(runnerId) },
    });
    try {
      // The secret first, and removed again if the pod is not made: it holds a live token.
      await this.api.create(joinSecretManifest(ns, id, token, expiresAt));
    } catch (e) {
      if (e instanceof KubeError && e.conflict) return undefined;
      throw this.failure(e, 'starting the dense sandbox', scrub);
    }
    try {
      const made = await this.api.create(
        densePodManifest({
          namespace: ns,
          index,
          owner: this.owner,
          orgId,
          runnerId,
          expiresAt,
          createdAt: new Date(this.now()).toISOString(),
          podSpec,
        }),
      );
      await this.adoptSecret(ns, joinSecretName(runnerId), made).catch(() => undefined);
      this.log(`dense sandbox ${densePodName(index)} started for ${orgId}`);
      return densePodName(index);
    } catch (e) {
      await this.api.delete(V1.secret, ns, joinSecretName(runnerId)).catch(() => undefined);
      if (e instanceof KubeError && e.conflict) return undefined;
      throw this.failure(e, 'starting the dense sandbox', scrub);
    }
  }

  /** Takes a place for the run in the pod, by compare-and-set on the pod's note of who it holds. */
  private async claimSlot(
    ns: string,
    podName: string,
    runId: string,
    until: string,
  ): Promise<'ok' | 'full' | 'gone'> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const pod = await this.api.get(V1.pod, ns, podName);
      if (!pod) return 'gone';
      const now = this.now();
      const slots = Object.fromEntries(
        Object.entries(denseRunsOf(pod)).filter(([, u]) => Date.parse(u) > now),
      );
      if (slots[runId]) return 'ok';
      if (Object.keys(slots).length >= this.dense!.runsPerPod) return 'full';
      slots[runId] = until;
      try {
        await this.api.replace(withSlots(pod, slots));
        return 'ok';
      } catch (e) {
        if (!(e instanceof KubeError && (e.conflict || e.notFound))) throw e;
        if (e.notFound) return 'gone';
      }
    }
    return 'full';
  }

  /** Gives the run's place back. A pod or a place that is gone is not an error. */
  private async releaseSlot(ns: string, podName: string, runId: string): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const pod = await this.api.get(V1.pod, ns, podName);
      if (!pod) return;
      const slots = denseRunsOf(pod);
      if (!(runId in slots)) return;
      delete slots[runId];
      try {
        await this.api.replace(withSlots(pod, slots));
        return;
      } catch (e) {
        if (!(e instanceof KubeError && (e.conflict || e.notFound))) throw e;
        if (e.notFound) return;
      }
    }
  }

  /** Removes the organisation's dense pods that `when` says to. */
  private async sweepDense(ns: string, when: (pod: KubeObject) => boolean): Promise<void> {
    const pods = await this.api.list(
      V1.pod,
      ns,
      `${LABEL_DENSE}=true,${LABEL_OWNER}=${labelValue(this.owner)}`,
    );
    for (const p of pods)
      if (p.metadata?.name && when(p)) await this.api.delete(V1.pod, ns, p.metadata.name);
  }

  /**
   * A dense pod found while recovering. It stays while a place in it is held (and says what it keeps), loses the places
   * nobody holds, and goes when it has none, is past its time, or has ended; a pod that is young and has no run yet is given
   * `idleMs` to get its first.
   */
  private async recoverDense(
    namespace: string,
    pod: KubeObject,
    isHeld: ((runId: string, handle: string) => boolean) | undefined,
    report: RecoveryReport,
    keptRunners: Set<string>,
  ): Promise<void> {
    const name = pod.metadata?.name ?? '';
    const handle = `${namespace}/dense/${name}`;
    const runner = pod.metadata?.labels?.[LABEL_RUNNER];
    const expires = Date.parse(pod.metadata?.annotations?.[ANN_EXPIRES] ?? '');
    const expired = Number.isFinite(expires) && expires <= this.now();
    const live = this.liveSlots(pod);
    const orgId = pod.metadata?.annotations?.[ANN_ORG_ID];
    const held: string[] = [];
    for (const runId of live) {
      const h = `${handle}/${runId}`;
      if (
        this.held.has(h) ||
        isHeld?.(runId, h) === true ||
        // Another server's run: kept while the run is open, whoever holds it.
        (orgId && this.o.isLive ? await this.o.isLive({ orgId, runId }).catch(() => true) : false)
      )
        held.push(runId);
    }
    const created = Date.parse(pod.metadata?.annotations?.[ANN_CREATED] ?? '');
    const young =
      (isHeld !== undefined || this.o.isLive !== undefined) &&
      Number.isFinite(created) &&
      this.now() - created < this.dense!.idleMs;
    if (!expired && !podEnded(pod) && (held.length > 0 || young)) {
      if (held.length !== live.length)
        await this.pruneSlots(namespace, name, new Set(held)).catch(() => undefined);
      report.kept.push(handle);
      if (runner) keptRunners.add(runner);
      return;
    }
    try {
      // Another server may have taken a place since the list was read: look again before removing a pod that has not ended.
      if (this.o.isLive && !expired && !podEnded(pod)) {
        const fresh = await this.api.get(V1.pod, namespace, name);
        if (fresh && this.liveSlots(fresh).some((r) => !live.includes(r))) {
          report.kept.push(handle);
          if (runner) keptRunners.add(runner);
          return;
        }
      }
      await this.api.delete(V1.pod, namespace, name);
      report.removed.push({
        handle,
        reason: expired ? 'expired' : podEnded(pod) ? 'exited' : 'orphaned',
      });
    } catch (e) {
      report.failed.push({ handle, message: errorText(e) });
    }
  }

  /** Keeps only these runs' places in the pod. */
  private async pruneSlots(ns: string, podName: string, keep: Set<string>): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const pod = await this.api.get(V1.pod, ns, podName);
      if (!pod) return;
      const slots = Object.fromEntries(
        Object.entries(denseRunsOf(pod)).filter(([runId]) => keep.has(runId)),
      );
      try {
        await this.api.replace(withSlots(pod, slots));
        return;
      } catch (e) {
        if (!(e instanceof KubeError && e.conflict)) throw e;
      }
    }
  }

  // ---- the objects of one run ------------------------------------------------------------------------------------

  /** Creates through the API, turning a refusal into a `ProvisioningError` that says why. */
  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await this.retryForbidden(run);
    } catch (e) {
      throw this.failure(e, 'creating the sandbox');
    }
  }

  /** Makes the join secret go with its sandbox, should something other than this adapter delete the sandbox. */
  private async adoptSecret(
    namespace: string,
    secretName: string,
    owner: KubeObject,
  ): Promise<void> {
    const uid = owner.metadata?.uid;
    const name = owner.metadata?.name;
    if (!uid || !name || !owner.kind || !owner.apiVersion) return;
    const secret = await this.api.get(V1.secret, namespace, secretName);
    if (!secret) return;
    await this.api.replace({
      ...secret,
      metadata: {
        ...secret.metadata,
        ownerReferences: [{ apiVersion: owner.apiVersion, kind: owner.kind, name, uid }],
      },
    });
  }

  /** The pod of a runner, found by its label (a Sandbox's pod carries the labels of the pod template). */
  private async findPod(namespace: string, runnerId: string): Promise<KubeObject | undefined> {
    const pods = await this.api.list(V1.pod, namespace, `${LABEL_RUNNER}=${labelValue(runnerId)}`);
    return pods[0];
  }

  /** Waits for the controller to hand the claim a sandbox, and returns the name of that sandbox's running pod. */
  private async claimedPod(
    namespace: string,
    claimName: string,
    deadline: number,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    return this.waitFor(
      async () => {
        const sandboxName = sandboxOfClaim(
          await this.api.get(this.kinds.claim, namespace, claimName),
        );
        if (!sandboxName) return undefined;
        const sandbox = await this.api.get(this.kinds.sandbox, namespace, sandboxName);
        if (!sandbox) return undefined;
        const podName = sandbox.metadata?.annotations?.['agents.x-k8s.io/pod-name'] ?? sandboxName;
        const pod = await this.api.get(V1.pod, namespace, podName);
        return pod?.status?.['phase'] === 'Running' ? podName : undefined;
      },
      deadline,
      signal,
      'a warm sandbox to be claimed',
    );
  }

  /** Hands a warm sandbox its identity: the join file, written through the exec stream so no object in the API holds it. */
  private async writeJoinFile(
    namespace: string,
    pod: string,
    join: { runnerId: string; token: string; id: RunIdentity },
    deadline: number,
    signal: AbortSignal | undefined,
    scrub: (s: string) => string,
  ): Promise<void> {
    const body = JSON.stringify({
      runnerId: join.runnerId,
      token: join.token,
      orgId: join.id.orgId,
      runId: join.id.runId,
    });
    let lastError = '';
    try {
      await this.waitFor(
        async () => {
          try {
            await this.api.exec({
              namespace,
              pod,
              container: CONTAINER,
              command: [
                'sh',
                '-c',
                `umask 077 && cat > ${JOIN_FILE}.tmp && mv ${JOIN_FILE}.tmp ${JOIN_FILE}`,
              ],
              stdin: body,
            });
            return true;
          } catch (e) {
            lastError = scrub(errorText(e));
            return undefined;
          }
        },
        deadline,
        signal,
        'the join file to be written',
      );
    } catch (e) {
      if (e instanceof ProvisioningError && lastError)
        throw new ProvisioningError(e.code, `${e.message} (${lastError})`);
      throw e;
    }
  }

  private async removeRun(namespace: string, runnerId: string): Promise<void> {
    const selector = `${LABEL_RUNNER}=${labelValue(runnerId)}`;
    const kinds: KubeKind[] = [
      ...(this.mode === 'agent-sandbox' ? [this.kinds.claim, this.kinds.sandbox] : []),
      V1.pod,
    ];
    for (const kind of kinds) {
      let items: KubeObject[];
      try {
        items = await this.api.list(kind, namespace, selector);
      } catch (e) {
        if (e instanceof KubeError && e.notFound) continue;
        throw e;
      }
      for (const obj of items)
        if (obj.metadata?.name && !obj.metadata.ownerReferences?.length)
          await this.api.delete(kind, namespace, obj.metadata.name);
    }
    for (const s of await this.api.list(V1.secret, namespace, selector))
      if (s.metadata?.name) await this.api.delete(V1.secret, namespace, s.metadata.name);
  }

  // ---- waiting ------------------------------------------------------------------------------------------------------

  private async waitFor<T>(
    probe: () => Promise<T | undefined>,
    deadline: number,
    signal: AbortSignal | undefined,
    what: string,
  ): Promise<T> {
    for (;;) {
      if (signal?.aborted)
        throw new ProvisioningError('canceled', 'Starting the sandbox was canceled');
      let found: T | undefined;
      try {
        found = await probe();
      } catch (e) {
        // A request that failed for a reason that will not pass is the end of the wait.
        if (
          !(e instanceof KubeError) ||
          (e.status >= 400 && e.status < 500 && e.status !== 404 && e.status !== 409)
        )
          throw e;
      }
      if (found !== undefined) return found;
      if (this.now() >= deadline)
        throw new ProvisioningError('timeout', `Timed out waiting for ${what}`);
      await sleep(this.o.pollMs ?? 1000, signal);
    }
  }

  /** Waits for the hub to see the runner, and stops waiting early when its pod has failed for good. */
  private async untilConnected(
    runnerId: string,
    findPod: () => Promise<KubeObject | undefined>,
    deadline: number,
    signal: AbortSignal | undefined,
    scrub: (s: string) => string,
  ): Promise<void> {
    const timeoutMs = Math.max(deadline - this.now(), 1000);
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let failed: Error | undefined;
    let note = '';
    const watcher = (async () => {
      while (!stop.signal.aborted) {
        await sleep(this.o.pollMs ?? 1000, stop.signal);
        if (stop.signal.aborted) return;
        const pod = await findPod().catch(() => undefined);
        if (!pod) continue;
        const state = podState(pod);
        note = state.note;
        if (state.problem) {
          failed = new ProvisioningError(
            'failed',
            scrub(`The sandbox ${runnerId} cannot start: ${state.problem}`),
          );
          stop.abort();
          return;
        }
      }
    })();
    try {
      await this.o.connections.whenConnected(runnerId, { timeoutMs, signal: stop.signal });
    } catch {
      if (failed) throw failed;
      if (signal?.aborted)
        throw new ProvisioningError('canceled', 'Starting the sandbox was canceled');
      throw new ProvisioningError(
        'timeout',
        scrub(
          `The sandbox ${runnerId} did not connect to the control plane within ${Math.round(timeoutMs / 1000)} s${note ? ` (${note})` : ''}`,
        ),
      );
    } finally {
      stop.abort();
      signal?.removeEventListener('abort', onAbort);
      await watcher;
    }
  }

  private failure(
    e: unknown,
    doing: string,
    scrub: (s: string) => string = (s) => s,
  ): ProvisioningError {
    if (e instanceof ProvisioningError) return e;
    const text = scrub(errorText(e));
    if (e instanceof KubeError) {
      if (e.status === 0 || e.status >= 500 || e.status === 429)
        return new ProvisioningError('unavailable', `${text} (while ${doing})`);
      if (e.status === 403 && /exceeded quota/i.test(e.message))
        return new ProvisioningError(
          'limit',
          `The organisation's sandbox quota is used up: ${text}`,
        );
      if (e.status === 401 || e.status === 403)
        return new ProvisioningError(
          'failed',
          `The cluster refused the server while ${doing}: ${text}. Check the server's RBAC.`,
        );
      if (e.status === 404 && this.mode === 'agent-sandbox')
        return new ProvisioningError(
          'failed',
          `Failed ${doing}: ${text}. Is agent-sandbox installed (${this.kinds.sandbox.apiVersion})?`,
        );
    }
    return new ProvisioningError('failed', `Failed ${doing}: ${text}`);
  }
}

// ---- pure helpers --------------------------------------------------------------------------------------------------

/** `ns/pod/name`. Not secret. */
function parseHandle(
  handle: string,
): { namespace: string; kind: Kind; name: string; runId: string } | undefined {
  const [namespace, kind, name, ...rest] = handle.split('/');
  if (
    !namespace ||
    !name ||
    (kind !== 'pod' && kind !== 'sandbox' && kind !== 'claim' && kind !== 'dense')
  )
    return undefined;
  // A place in a dense pod is `<namespace>/dense/<pod>/<run>`: the run is part of what names it.
  return { namespace, kind, name, runId: rest.join('/') };
}

/** `base` with what `over` sets on top: a field `over` leaves undefined does not hide the base's. */
function withoutUndefined(
  base: RunnerResources | undefined,
  over: RunnerResources | undefined,
): RunnerResources {
  const out: Record<string, number> = {};
  for (const src of [base, over])
    for (const [k, v] of Object.entries(src ?? {})) if (typeof v === 'number') out[k] = v;
  return out as RunnerResources;
}

/** The name of the Sandbox a claim was given, under the field names the project has used. */
function sandboxOfClaim(claim: KubeObject | undefined): string | undefined {
  const status = claim?.status as
    { sandbox?: { name?: string; Name?: string }; sandboxStatus?: { name?: string } } | undefined;
  return status?.sandbox?.name ?? status?.sandbox?.Name ?? status?.sandboxStatus?.name;
}

export interface PodState {
  /** Set when the pod can never connect: it ended, or it cannot be started. */
  problem?: string;
  /** What is going on, for a timeout message. */
  note: string;
}

export function podState(pod: KubeObject): PodState {
  const status = (pod.status ?? {}) as {
    phase?: string;
    reason?: string;
    conditions?: { type: string; status: string; reason?: string; message?: string }[];
    containerStatuses?: {
      name: string;
      state?: {
        waiting?: { reason?: string; message?: string };
        terminated?: { reason?: string; exitCode?: number };
      };
    }[];
  };
  for (const c of status.containerStatuses ?? []) {
    const t = c.state?.terminated;
    if (t)
      return {
        problem: `it exited before it connected (code ${t.exitCode ?? '?'}${t.reason ? `, ${t.reason}` : ''})`,
        note: `exited ${t.reason ?? ''}`.trim(),
      };
    const w = c.state?.waiting;
    if (w?.reason && FATAL_WAITING.has(w.reason))
      return {
        problem: `${w.reason}${w.message ? `: ${w.message.slice(0, 300)}` : ''}`,
        note: w.reason,
      };
  }
  if (status.phase === 'Failed' || status.phase === 'Succeeded')
    return {
      problem: `its pod ended (${status.phase}${status.reason ? `, ${status.reason}` : ''})`,
      note: String(status.phase),
    };
  const unscheduled = status.conditions?.find(
    (c) => c.type === 'PodScheduled' && c.status === 'False',
  );
  if (unscheduled)
    return {
      note: `${unscheduled.reason ?? 'not scheduled'}: ${(unscheduled.message ?? '').slice(0, 200)}`,
    };
  const waiting = status.containerStatuses?.find((c) => c.state?.waiting)?.state?.waiting;
  return { note: waiting?.reason ?? status.phase ?? 'pending' };
}

/** A pod of a warm pool: managed, and holding no run. */
const isWarm = (pod: KubeObject): boolean =>
  pod.metadata?.labels?.[LABEL_MANAGED] === 'true' &&
  pod.metadata.labels[LABEL_RUN] === undefined &&
  pod.metadata.labels[LABEL_DENSE] !== 'true';

/** The pod with this note of the runs it holds. */
function withSlots(pod: KubeObject, slots: Record<string, string>): KubeObject {
  return {
    ...pod,
    metadata: {
      ...pod.metadata,
      annotations: { ...pod.metadata?.annotations, [ANN_DENSE_RUNS]: JSON.stringify(slots) },
    },
  };
}

const podEnded = (obj: KubeObject): boolean =>
  obj.kind === 'Pod' && ['Failed', 'Succeeded'].includes(String(obj.status?.['phase']));

function errorText(e: unknown): string {
  if (e instanceof KubeError) return e.status ? `${e.message} (HTTP ${e.status})` : e.message;
  return e instanceof Error ? e.message : String(e);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}
