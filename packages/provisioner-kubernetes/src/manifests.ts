import { createHash } from 'node:crypto';
import type { RunnerResources } from '@kramahq/engine';
import { METADATA_V4, METADATA_V6, cidrContains, isIpv6Cidr, toCidr } from './cidr.js';
import { type KubeObject, type SandboxKinds } from './kube-api.js';
import type { ResourcePolicy } from './resources.js';

/** The user the runner image runs as (see `deploy/images/runner/Dockerfile`). */
export const RUNNER_UID = 10001;
export const RUNNER_GID = 10001;
export const WORKSPACE_DIR = '/workspace';
export const HOME_DIR = '/home/krama';
export const JOIN_SECRET_DIR = '/var/run/krama/join';
export const JOIN_SECRET_KEY = 'token';
export const JOIN_FILE_DIR = '/run/krama';
export const JOIN_FILE = `${JOIN_FILE_DIR}/join.json`;
export const CONTAINER = 'runner';
export const TEMPLATE_NAME = 'krama-runner';
export const WARM_POOL_NAME = 'krama-runner';

export const LABEL_MANAGED = 'krama.dev/managed';
export const LABEL_OWNER = 'krama.dev/owner';
export const LABEL_ORG = 'krama.dev/org';
export const LABEL_RUN = 'krama.dev/run';
export const LABEL_RUNNER = 'krama.dev/runner';
export const ANN_ORG_ID = 'krama.dev/org-id';
export const ANN_RUN_ID = 'krama.dev/run-id';
export const ANN_EXPIRES = 'krama.dev/expires-at';
export const ANN_SPEC_HASH = 'krama.dev/spec-hash';
/** A dense sandbox: one long-lived pod of an organisation that hosts several of its runs (M13.6c). */
export const LABEL_DENSE = 'krama.dev/dense';
/** The runs a dense pod holds, as JSON: run id to the time its place lapses. Changed only by compare-and-set. */
export const ANN_DENSE_RUNS = 'krama.dev/dense-runs';
export const ANN_CREATED = 'krama.dev/created-at';
/** What cluster autoscalers read: a pod that holds a run is never moved, a warm one is moved freely. */
export const ANN_CA_SAFE_TO_EVICT = 'cluster-autoscaler.kubernetes.io/safe-to-evict';
export const ANN_KARPENTER_DO_NOT_DISRUPT = 'karpenter.sh/do-not-disrupt';
export const CLAIMED_BUDGET_NAME = 'krama-claimed-sandboxes';

// ---- names and labels --------------------------------------------------------------------------------------------

export const shortHash = (text: string): string =>
  createHash('sha256').update(text).digest('hex').slice(0, 8);

/** Lower-case letters, digits and single hyphens: what a DNS label may hold. */
export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * The namespace of an organisation: a readable slug and a hash of the exact id, so two ids that slug alike never share one
 * and an id with odd characters still gives a valid name.
 */
export function namespaceFor(prefix: string, orgId: string): string {
  const head = slug(prefix) || 'krama';
  const room = 63 - head.length - 10;
  const body = slug(orgId).slice(0, Math.max(room, 1)).replace(/-+$/, '');
  return `${head}-${body ? `${body}-` : ''}${shortHash(orgId)}`;
}

/** A label value: letters, digits, `-`, `_`, `.`, at most 63, starting and ending alphanumeric. */
export function labelValue(text: string): string {
  const cleaned = text
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
    .slice(0, 63)
    .replace(/[^A-Za-z0-9]+$/g, '');
  return cleaned;
}

/** The name of a sandbox object (a pod, a Sandbox, a claim) for a runner. */
export const workloadName = (runnerId: string): string =>
  `krama-${slug(runnerId)}`.slice(0, 63).replace(/-+$/, '');
export const joinSecretName = (runnerId: string): string =>
  `krama-join-${slug(runnerId)}`.slice(0, 63).replace(/-+$/, '');

/** Labels from an operator, kept to what a label can hold; the adapter's own always win. */
export function operatorLabels(labels: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels ?? {})) {
    if (!/^[a-z0-9][a-z0-9_-]{0,40}$/i.test(k)) continue;
    const value = labelValue(String(v));
    if (value) out[`label.krama.dev/${k}`] = value;
  }
  return out;
}

export interface RunIdentity {
  owner: string;
  orgId: string;
  runId: string;
  runnerId: string;
}

export function runLabels(i: RunIdentity): Record<string, string> {
  return {
    'app.kubernetes.io/managed-by': 'krama',
    [LABEL_MANAGED]: 'true',
    [LABEL_OWNER]: labelValue(i.owner),
    [LABEL_ORG]: labelValue(i.orgId),
    [LABEL_RUN]: labelValue(i.runId),
    [LABEL_RUNNER]: labelValue(i.runnerId),
  };
}

/** The ids as they are (labels hold a cleaned copy), and when the sandbox must be gone. */
export function runAnnotations(i: RunIdentity, expiresAt: string): Record<string, string> {
  return { [ANN_ORG_ID]: i.orgId, [ANN_RUN_ID]: i.runId, [ANN_EXPIRES]: expiresAt };
}

/** Stable JSON: keys sorted, so the same manifest always hashes alike. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

/** Puts the hash of what is asked for on the object, so a later setup can tell whether it changed. */
export function withSpecHash<T extends KubeObject>(obj: T): T {
  const { metadata, ...rest } = obj;
  const hash = shortHash(stableJson({ ...rest, labels: metadata?.labels }));
  return {
    ...obj,
    metadata: { ...metadata, annotations: { ...metadata?.annotations, [ANN_SPEC_HASH]: hash } },
  };
}

// ---- the namespace of an organisation -----------------------------------------------------------------------------

export function namespaceManifest(name: string, orgId: string, owner: string): KubeObject {
  return {
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: {
      name,
      labels: {
        'app.kubernetes.io/managed-by': 'krama',
        [LABEL_MANAGED]: 'true',
        [LABEL_OWNER]: labelValue(owner),
        [LABEL_ORG]: labelValue(orgId),
        // The cluster itself refuses a sandbox that is not locked down (it is, see `sandboxPodSpec`).
        'pod-security.kubernetes.io/enforce': 'restricted',
        'pod-security.kubernetes.io/enforce-version': 'latest',
      },
      annotations: { [ANN_ORG_ID]: orgId },
    },
  };
}

export interface QuotaInput {
  namespace: string;
  /** Sandboxes that may exist at once, warm ones included. */
  pods: number;
  ceilings: ResourcePolicy['ceilings'];
  /** Adds the agent-sandbox object counts (`sandboxes`, `sandboxclaims`) to the quota. */
  sandboxes?: SandboxKinds | undefined;
  /** The organisation's dense pods: each is one pod with limits of its own. */
  dense?: { pods: number; limits: Required<RunnerResources> } | undefined;
}

const cpu = (n: number): string => `${Math.ceil(n * 1000)}m`;
const mi = (n: number): string => `${Math.ceil(n)}Mi`;
/** Disk a sandbox may use: its workspace plus room for logs and the container's own layer. */
const ephemeralMb = (workspaceMb: number): number => workspaceMb + 1024;

export function resourceQuotaManifest(i: QuotaInput): KubeObject {
  const n = Math.max(i.pods, 0);
  const c = i.ceilings;
  const d = i.dense;
  const dn = d ? Math.max(d.pods, 0) : 0;
  const dl = d?.limits;
  const hard: Record<string, string> = {
    pods: String(n + dn),
    'requests.cpu': cpu(n * c.cpus + dn * (dl?.cpus ?? 0)),
    'limits.cpu': cpu(n * c.cpus + dn * (dl?.cpus ?? 0)),
    'requests.memory': mi(n * c.memoryMb + dn * (dl?.memoryMb ?? 0)),
    'limits.memory': mi(n * c.memoryMb + dn * (dl?.memoryMb ?? 0)),
    'requests.ephemeral-storage': mi(
      n * ephemeralMb(c.workspaceMb) + dn * ephemeralMb(dl?.workspaceMb ?? 0),
    ),
    'limits.ephemeral-storage': mi(
      n * ephemeralMb(c.workspaceMb) + dn * ephemeralMb(dl?.workspaceMb ?? 0),
    ),
    // A join secret per sandbox, while it is starting; nothing else lives here.
    secrets: String((n + dn) * 2 + 4),
    persistentvolumeclaims: '0',
  };
  if (i.sandboxes) {
    hard[`count/sandboxes.${groupOf(i.sandboxes.sandbox.apiVersion)}`] = String(n);
    hard[`count/sandboxclaims.${groupOf(i.sandboxes.claim.apiVersion)}`] = String(n);
  }
  return withSpecHash({
    apiVersion: 'v1',
    kind: 'ResourceQuota',
    metadata: { name: 'krama-sandboxes', namespace: i.namespace, labels: baseLabels() },
    spec: { hard },
  });
}

export function limitRangeManifest(
  namespace: string,
  policy: ResourcePolicy,
  /** When the organisation has a dense tier, the largest container is a dense pod's. */
  dense?: Required<RunnerResources>,
): KubeObject {
  const d = policy.defaults;
  const c = dense
    ? {
        ...policy.ceilings,
        cpus: Math.max(policy.ceilings.cpus, dense.cpus),
        memoryMb: Math.max(policy.ceilings.memoryMb, dense.memoryMb),
        workspaceMb: Math.max(policy.ceilings.workspaceMb, dense.workspaceMb),
      }
    : policy.ceilings;
  return withSpecHash({
    apiVersion: 'v1',
    kind: 'LimitRange',
    metadata: { name: 'krama-sandboxes', namespace, labels: baseLabels() },
    spec: {
      limits: [
        {
          type: 'Container',
          default: {
            cpu: cpu(d.cpus),
            memory: mi(d.memoryMb),
            'ephemeral-storage': mi(ephemeralMb(d.workspaceMb)),
          },
          defaultRequest: { cpu: cpu(d.cpus / 4), memory: mi(d.memoryMb) },
          max: {
            cpu: cpu(c.cpus),
            memory: mi(c.memoryMb),
            'ephemeral-storage': mi(ephemeralMb(c.workspaceMb)),
          },
        },
        { type: 'Pod', max: { cpu: cpu(c.cpus), memory: mi(c.memoryMb) } },
      ],
    },
  });
}

function baseLabels(): Record<string, string> {
  return { 'app.kubernetes.io/managed-by': 'krama', [LABEL_MANAGED]: 'true' };
}

function groupOf(apiVersion: string): string {
  return apiVersion.includes('/') ? apiVersion.slice(0, apiVersion.indexOf('/')) : '';
}

// ---- network policy ------------------------------------------------------------------------------------------------

export interface PodPeer {
  /** The namespace the pods live in. */
  namespace: string;
  /** Labels of the pods. */
  labels: Record<string, string>;
}

export interface EgressInput {
  namespace: string;
  /** Where cluster DNS runs. Default: the `kube-dns` pods of `kube-system` (CoreDNS, in MicroK8s and k3s too). */
  dns?: PodPeer | { cidrs: string[] };
  /** The control plane's runner link. */
  controlPlane: { peer?: PodPeer; cidrs?: string[]; ports: number[] };
  /** Other addresses the sandboxes may reach (a model API, a git host, a registry). */
  cidrs?: { cidr: string; ports?: number[] }[];
  /** The public internet on these ports (a private-range and metadata exception is always added). */
  internet?: { ports: number[] };
}

/** Never reachable through an "internet" rule: private ranges (the cluster, the node, the LAN) and link-local. */
export const PRIVATE_V4 = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '169.254.0.0/16',
  '127.0.0.0/8',
];
export const PRIVATE_V6 = ['fc00::/7', 'fe80::/10'];

type Peer = Record<string, unknown>;

/** An `ipBlock` peer. The cloud metadata address is carved out of any block that holds it; one aimed at it is refused. */
export function ipBlock(cidr: string, except: string[] = []): Peer {
  const block = toCidr(cidr);
  const out = [...except];
  if (isIpv6Cidr(block)) {
    if (block.toLowerCase().startsWith('fd00:ec2:'))
      throw new Error(`Egress to ${block} is refused: it is the cloud metadata address`);
    if (block === '::/0' || block === '::0/0') {
      out.push(`${METADATA_V6}/128`);
    }
  } else if (cidrContains(block, METADATA_V4)) {
    const bits = Number(block.split('/')[1]);
    if (bits >= 16)
      throw new Error(`Egress to ${block} is refused: it holds the cloud metadata address`);
    if (!out.some((e) => cidrContains(e, METADATA_V4))) out.push('169.254.0.0/16');
  }
  return { ipBlock: { cidr: block, ...(out.length ? { except: out } : {}) } };
}

const tcp = (ports: number[]) => ports.map((port) => ({ protocol: 'TCP', port }));

export function networkPolicyManifests(i: EgressInput): KubeObject[] {
  const meta = (name: string) => ({ name, namespace: i.namespace, labels: baseLabels() });
  const policies: KubeObject[] = [
    // Nothing in, nothing out. The runner dials out; nothing dials in.
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: meta('krama-default-deny'),
      spec: { podSelector: {}, policyTypes: ['Ingress', 'Egress'] },
    },
  ];
  const dns = i.dns ?? { namespace: 'kube-system', labels: { 'k8s-app': 'kube-dns' } };
  const dnsPeers: Peer[] = 'cidrs' in dns ? dns.cidrs.map((c) => ipBlock(c)) : [peer(dns)];
  policies.push({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: meta('krama-allow-dns'),
    spec: {
      podSelector: {},
      policyTypes: ['Egress'],
      egress: [
        {
          to: dnsPeers,
          ports: [
            { protocol: 'UDP', port: 53 },
            { protocol: 'TCP', port: 53 },
          ],
        },
      ],
    },
  });
  const egress: Record<string, unknown>[] = [];
  const cp = i.controlPlane;
  const cpTo: Peer[] = [
    ...(cp.peer ? [peer(cp.peer)] : []),
    ...(cp.cidrs ?? []).map((c) => ipBlock(c)),
  ];
  if (cpTo.length && cp.ports.length) egress.push({ to: cpTo, ports: tcp(cp.ports) });
  for (const rule of i.cidrs ?? [])
    egress.push({
      to: [ipBlock(rule.cidr)],
      ...(rule.ports?.length ? { ports: tcp(rule.ports) } : {}),
    });
  if (i.internet?.ports.length)
    egress.push({
      to: [ipBlock('0.0.0.0/0', PRIVATE_V4), ipBlock('::/0', PRIVATE_V6)],
      ports: tcp(i.internet.ports),
    });
  if (egress.length)
    policies.push({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: meta('krama-allow-egress'),
      spec: { podSelector: {}, policyTypes: ['Egress'], egress },
    });
  return policies.map(withSpecHash);
}

function peer(p: PodPeer): Peer {
  return {
    namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': p.namespace } },
    podSelector: { matchLabels: p.labels },
  };
}

// ---- the sandbox pod -----------------------------------------------------------------------------------------------

export type JoinDelivery =
  /** The token is in a Secret this pod mounts as a file. */
  | { kind: 'secret'; secretName: string }
  /** The token is written into the running pod by the adapter (a warm sandbox, which started before its run existed). */
  | { kind: 'file' };

export interface PodSpecInput {
  image: string;
  imagePullPolicy?: 'Always' | 'IfNotPresent' | 'Never' | undefined;
  imagePullSecrets?: string[] | undefined;
  /** `gvisor`, `kata`, ... Absent: the cluster's default runtime (only for development). */
  runtimeClassName?: string | undefined;
  resources: Required<RunnerResources>;
  /** The share of the CPU limit that is reserved on the node (the memory limit is always reserved). Default 0.25. */
  cpuRequestFraction?: number | undefined;
  env: Record<string, string>;
  join: JoinDelivery;
  nodeSelector?: Record<string, string> | undefined;
  /** Lets the pod run on the nodes reserved for sandboxes (a taint on the dedicated node pool). */
  tolerations?: Toleration[] | undefined;
  /** The PriorityClass: a pod that holds a run outranks a warm one, which any other pod may displace. */
  priorityClassName?: string | undefined;
  /** Kubernetes ends the pod after this many seconds. Set for a pod made for one run; not for a warm one. */
  deadlineSec?: number | undefined;
}

export interface Toleration {
  key?: string;
  operator?: 'Exists' | 'Equal';
  value?: string;
  effect?: 'NoSchedule' | 'PreferNoSchedule' | 'NoExecute';
}

/**
 * The pod of one runner. Every line of the security posture is here, in one pure function, so a test can read it: not
 * privileged, no capabilities, no privilege escalation, non-root, a read-only root file system with a workspace, home and
 * temp, the runtime's default seccomp profile, no service-account token, no service links, no host namespaces, no ports,
 * and CPU, memory, disk and process limits.
 */
export function sandboxPodSpec(i: PodSpecInput): Record<string, unknown> {
  const r = i.resources;
  const requestCpu = Math.max(r.cpus * (i.cpuRequestFraction ?? 0.25), 0.05);
  const env = { ...i.env };
  const volumes: Record<string, unknown>[] = [
    { name: 'workspace', emptyDir: { sizeLimit: mi(r.workspaceMb) } },
    { name: 'home', emptyDir: { medium: 'Memory', sizeLimit: '256Mi' } },
    {
      name: 'tmp',
      emptyDir: {
        medium: 'Memory',
        sizeLimit: mi(Math.min(512, Math.max(64, Math.floor(r.memoryMb / 4)))),
      },
    },
  ];
  const mounts: Record<string, unknown>[] = [
    { name: 'workspace', mountPath: WORKSPACE_DIR },
    { name: 'home', mountPath: HOME_DIR },
    { name: 'tmp', mountPath: '/tmp' },
  ];
  if (i.join.kind === 'secret') {
    volumes.push({
      name: 'join',
      secret: { secretName: i.join.secretName, defaultMode: 0o440, optional: false },
    });
    mounts.push({ name: 'join', mountPath: JOIN_SECRET_DIR, readOnly: true });
    env['KRAMA_JOIN_TOKEN_FILE'] = `${JOIN_SECRET_DIR}/${JOIN_SECRET_KEY}`;
  } else {
    volumes.push({ name: 'join', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } });
    mounts.push({ name: 'join', mountPath: JOIN_FILE_DIR });
    env['KRAMA_JOIN_FILE'] = JOIN_FILE;
    env['KRAMA_JOIN_FILE_WAIT_SEC'] ??= '3600';
  }
  return {
    ...(i.runtimeClassName ? { runtimeClassName: i.runtimeClassName } : {}),
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    hostNetwork: false,
    hostPID: false,
    hostIPC: false,
    shareProcessNamespace: false,
    terminationGracePeriodSeconds: 15,
    ...(i.deadlineSec ? { activeDeadlineSeconds: Math.ceil(i.deadlineSec) } : {}),
    ...(i.nodeSelector && Object.keys(i.nodeSelector).length
      ? { nodeSelector: i.nodeSelector }
      : {}),
    ...(i.tolerations?.length ? { tolerations: i.tolerations } : {}),
    ...(i.priorityClassName ? { priorityClassName: i.priorityClassName } : {}),
    ...(i.imagePullSecrets?.length
      ? { imagePullSecrets: i.imagePullSecrets.map((name) => ({ name })) }
      : {}),
    securityContext: {
      runAsNonRoot: true,
      runAsUser: RUNNER_UID,
      runAsGroup: RUNNER_GID,
      fsGroup: RUNNER_GID,
      fsGroupChangePolicy: 'OnRootMismatch',
      seccompProfile: { type: 'RuntimeDefault' },
    },
    containers: [
      {
        name: CONTAINER,
        image: i.image,
        imagePullPolicy: i.imagePullPolicy ?? 'IfNotPresent',
        env: Object.entries(env).map(([name, value]) => ({ name, value })),
        securityContext: {
          privileged: false,
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          runAsNonRoot: true,
          runAsUser: RUNNER_UID,
          runAsGroup: RUNNER_GID,
          capabilities: { drop: ['ALL'] },
          seccompProfile: { type: 'RuntimeDefault' },
        },
        resources: {
          requests: {
            cpu: cpu(requestCpu),
            memory: mi(r.memoryMb),
            'ephemeral-storage': mi(ephemeralMb(r.workspaceMb)),
          },
          limits: {
            cpu: cpu(r.cpus),
            memory: mi(r.memoryMb),
            'ephemeral-storage': mi(ephemeralMb(r.workspaceMb)),
          },
        },
        volumeMounts: mounts,
      },
    ],
    volumes,
  };
}

/** The environment every runner starts with, whatever way it joins. The token is never in it. */
export function runnerEnv(i: {
  controlUrl: string;
  backends?: string[] | undefined;
}): Record<string, string> {
  return {
    KRAMA_CONTROL_URL: i.controlUrl,
    // A plain ws:// address reaches the control plane over the cluster network; the connector refuses it unless told.
    ...(i.controlUrl.startsWith('ws://') || i.controlUrl.startsWith('http://')
      ? { KRAMA_ALLOW_INSECURE_LINK: '1' }
      : {}),
    ...(i.backends?.length ? { KRAMA_BACKENDS: i.backends.join(',') } : {}),
  };
}

// ---- the objects of one run ---------------------------------------------------------------------------------------

export function joinSecretManifest(
  namespace: string,
  id: RunIdentity,
  token: string,
  expiresAt: string,
): KubeObject {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: joinSecretName(id.runnerId),
      namespace,
      labels: runLabels(id),
      annotations: runAnnotations(id, expiresAt),
    },
    type: 'Opaque',
    immutable: true,
    data: { [JOIN_SECRET_KEY]: Buffer.from(token, 'utf8').toString('base64') },
  };
}

/** What a node autoscaler needs to know about a pod that holds a run: do not move it, do not disrupt it. */
export const holdsRunAnnotations = (): Record<string, string> => ({
  [ANN_CA_SAFE_TO_EVICT]: 'false',
  [ANN_KARPENTER_DO_NOT_DISRUPT]: 'true',
});

export interface RunObjectInput {
  namespace: string;
  id: RunIdentity;
  expiresAt: string;
  extraLabels?: Record<string, string> | undefined;
  podSpec: Record<string, unknown>;
}

function runMeta(i: RunObjectInput, name: string) {
  return {
    name,
    namespace: i.namespace,
    labels: { ...operatorLabels(i.extraLabels), ...runLabels(i.id) },
    annotations: { ...runAnnotations(i.id, i.expiresAt), ...holdsRunAnnotations() },
  };
}

export function podManifest(i: RunObjectInput): KubeObject {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: runMeta(i, workloadName(i.id.runnerId)),
    spec: i.podSpec,
  };
}

const podTemplate = (i: RunObjectInput) => ({
  metadata: {
    labels: { ...operatorLabels(i.extraLabels), ...runLabels(i.id) },
    annotations: { ...runAnnotations(i.id, i.expiresAt), ...holdsRunAnnotations() },
  },
  spec: i.podSpec,
});

/** A Sandbox of its own (no warm pool): the same pod, run by the agent-sandbox controller. */
export function sandboxManifest(kinds: SandboxKinds, i: RunObjectInput): KubeObject {
  return {
    apiVersion: kinds.sandbox.apiVersion,
    kind: kinds.sandbox.kind,
    metadata: runMeta(i, workloadName(i.id.runnerId)),
    spec: {
      podTemplate: podTemplate(i),
      // No Service: the runner dials out, nothing dials in.
      service: false,
      shutdownTime: i.expiresAt,
      shutdownPolicy: 'Delete',
    },
  };
}

/** A claim on the organisation's warm pool. */
export function claimManifest(kinds: SandboxKinds, i: Omit<RunObjectInput, 'podSpec'>): KubeObject {
  return {
    apiVersion: kinds.claim.apiVersion,
    kind: kinds.claim.kind,
    metadata: runMeta({ ...i, podSpec: {} }, workloadName(i.id.runnerId)),
    spec: {
      // A claim names a warm pool (the project requires it), whose template the pool's sandboxes were made from.
      warmPoolRef: { name: WARM_POOL_NAME },
      lifecycle: { shutdownTime: i.expiresAt, shutdownPolicy: 'Delete' },
      // The claimed pod gets this run's labels, so it can be found and recovered like any other sandbox pod.
      additionalPodMetadata: {
        labels: { ...operatorLabels(i.extraLabels), ...runLabels(i.id) },
        annotations: { ...runAnnotations(i.id, i.expiresAt), ...holdsRunAnnotations() },
      },
    },
  };
}

export function templateManifest(
  kinds: SandboxKinds,
  namespace: string,
  podSpec: Record<string, unknown>,
): KubeObject {
  return withSpecHash({
    apiVersion: kinds.template.apiVersion,
    kind: kinds.template.kind,
    metadata: { name: TEMPLATE_NAME, namespace, labels: baseLabels() },
    spec: {
      podTemplate: {
        metadata: {
          labels: baseLabels(),
          // A warm sandbox holds nothing: a node may be emptied of it at any time. Claiming it replaces these.
          annotations: { [ANN_CA_SAFE_TO_EVICT]: 'true' },
        },
        spec: podSpec,
      },
      // Krama manages the network policy of the namespace itself; the controller must not add one of its own.
      networkPolicyManagement: 'Unmanaged',
      service: false,
    },
  });
}

export function warmPoolManifest(kinds: SandboxKinds, namespace: string, size: number): KubeObject {
  return withSpecHash({
    apiVersion: kinds.warmPool.apiVersion,
    kind: kinds.warmPool.kind,
    metadata: { name: WARM_POOL_NAME, namespace, labels: baseLabels() },
    spec: { replicas: size, sandboxTemplateRef: { name: TEMPLATE_NAME } },
  });
}

/** Lets the server's service account manage sandboxes in this one namespace (a RoleBinding to a shared ClusterRole). */
export function roleBindingManifest(
  namespace: string,
  clusterRole: string,
  subject: { name: string; namespace: string },
): KubeObject {
  return withSpecHash({
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: { name: 'krama-sandbox-manager', namespace, labels: baseLabels() },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: clusterRole },
    subjects: [{ kind: 'ServiceAccount', name: subject.name, namespace: subject.namespace }],
  });
}

/**
 * Keeps a pod that holds a run from being chosen as a victim when the scheduler makes room for a higher-priority pod, and
 * from being drained away. A pod claimed from a warm pool keeps the low priority it was started with (a pod's priority
 * cannot change), so this is what protects it. It selects every pod that carries a run label: warm ones, which carry none,
 * stay free to go.
 */
export function claimedBudgetManifest(namespace: string): KubeObject {
  return withSpecHash({
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: { name: CLAIMED_BUDGET_NAME, namespace, labels: baseLabels() },
    spec: {
      maxUnavailable: 0,
      selector: { matchExpressions: [{ key: LABEL_RUN, operator: 'Exists' }] },
    },
  });
}

// ---- the dense sandbox ---------------------------------------------------------------------------------------------

/** The runner id of an organisation's dense pod number `index`: stable, so a second replica finds the same runner. */
export const denseRunnerId = (orgId: string, index: number): string =>
  `rnr_dense_${createHash('sha256').update(orgId).digest('hex').slice(0, 16)}_${index}`;

export const densePodName = (index: number): string => `krama-dense-${index}`;

/** The labels of a dense pod: it carries no run label (it has no one run), so a run-scoped selector never reaches it. */
export function denseLabels(i: {
  owner: string;
  orgId: string;
  runnerId: string;
  index: number;
}): Record<string, string> {
  return {
    'app.kubernetes.io/managed-by': 'krama',
    [LABEL_MANAGED]: 'true',
    [LABEL_OWNER]: labelValue(i.owner),
    [LABEL_ORG]: labelValue(i.orgId),
    [LABEL_RUNNER]: labelValue(i.runnerId),
    [LABEL_DENSE]: 'true',
  };
}

export function densePodManifest(i: {
  namespace: string;
  index: number;
  owner: string;
  orgId: string;
  runnerId: string;
  expiresAt: string;
  createdAt: string;
  podSpec: Record<string, unknown>;
}): KubeObject {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: densePodName(i.index),
      namespace: i.namespace,
      labels: denseLabels(i),
      annotations: {
        [ANN_ORG_ID]: i.orgId,
        [ANN_EXPIRES]: i.expiresAt,
        [ANN_CREATED]: i.createdAt,
        [ANN_DENSE_RUNS]: '{}',
        ...holdsRunAnnotations(),
      },
    },
    spec: i.podSpec,
  };
}

/** The runs a dense pod holds, with the time each place lapses. A malformed note holds nothing. */
export function denseRunsOf(pod: KubeObject): Record<string, string> {
  try {
    const raw = JSON.parse(pod.metadata?.annotations?.[ANN_DENSE_RUNS] ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).filter(
        (e): e is [string, string] => typeof e[1] === 'string',
      ),
    );
  } catch {
    return {};
  }
}
