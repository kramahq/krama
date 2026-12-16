import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  ProvisioningError,
  type JoinTokenMinter,
  type RecoveryReport,
  type RunnerConnections,
  type RunnerLease,
  type RunnerProvisioner,
  type RunnerRequest,
} from '@kramahq/engine';
import { createKubeApi, loadKubeConfig, type ClientOptions } from './client.js';
import {
  ANN_EXPIRES,
  ANN_ORG_ID,
  ANN_RUN_ID,
  ANN_SPEC_HASH,
  CONTAINER,
  JOIN_FILE,
  LABEL_MANAGED,
  LABEL_OWNER,
  LABEL_RUNNER,
  WARM_POOL_NAME,
  claimManifest,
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
  resources?: ResourcePolicy;
  /** Sandboxes an organisation may have at once when its quota sets none. Default 10. */
  defaultConcurrentRuns?: number;
  /** Warm sandboxes kept per organisation (agent-sandbox mode). Default 0. */
  warmPoolSize?: number;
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
}

interface Held {
  lease: RunnerLease;
  namespace: string;
}

type Kind = 'pod' | 'sandbox' | 'claim';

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
export class KubernetesProvisioner implements RunnerProvisioner {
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
    const runnerId = `rnr_h_${randomBytes(8).toString('hex')}`;
    const id: RunIdentity = {
      owner: this.owner,
      orgId: request.orgId,
      runId: request.runId,
      runnerId,
    };
    const resources = resolveResources(request.resources, this.policy);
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
      const setup = await this.ensureOrg(request.orgId);
      const ns = setup.namespace;
      namespace = ns;
      const warm = this.mode === 'agent-sandbox' && setup.warmPoolSize > 0;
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
    if (ref) await this.removeRun(ref.namespace, lease.runnerId);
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
          const handle = `${namespace}/${w.kind}/${name}`;
          const runId = obj.metadata?.annotations?.[ANN_RUN_ID];
          const runner = obj.metadata?.labels?.[LABEL_RUNNER];
          const expires = Date.parse(obj.metadata?.annotations?.[ANN_EXPIRES] ?? '');
          const expired = Number.isFinite(expires) && expires <= this.now();
          const held = this.held.has(handle) || (runId ? isHeld?.(runId, handle) === true : false);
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
      this.recover((_run, handle) => this.held.has(handle) || this.isStarting(handle)).catch(
        onError ?? (() => {}),
      );
    }, everyMs);
    this.reaper.unref();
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
    const warmPoolSize =
      this.mode === 'agent-sandbox'
        ? Math.max(0, policy.warmPoolSize ?? this.o.warmPoolSize ?? 0)
        : 0;
    try {
      await this.ensureNamespace(namespace, orgId);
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
        }),
      );
      await this.apply(limitRangeManifest(namespace, this.policy));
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
    return { namespace, warmPoolSize };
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
function parseHandle(handle: string): { namespace: string; kind: Kind; name: string } | undefined {
  const [namespace, kind, name] = handle.split('/');
  if (!namespace || !name || (kind !== 'pod' && kind !== 'sandbox' && kind !== 'claim'))
    return undefined;
  return { namespace, kind, name };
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
