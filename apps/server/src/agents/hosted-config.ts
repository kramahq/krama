import type { RunnerResources } from '@kramahq/engine';

export class HostedConfigError extends Error {
  override name = 'HostedConfigError';
}

/**
 * Runs placed `hosted` get a sandbox container of their own (M13.4a). Placement per agent is M13.5; until then it is a
 * per-pack switch: `hostedPacks` is `*` (every run) or the ids of the packs whose runs are hosted. Nothing is hosted
 * unless the provisioner is turned on, and a local install keeps the in-process runner.
 */
export interface KubernetesHostedConfig {
  /** A kubeconfig file; absent: `KUBECONFIG`, `~/.kube/config`, or the pod's own service account when the server runs in a cluster. */
  kubeconfig?: string;
  context?: string;
  inCluster?: boolean;
  /** `pod` (default) or `agent-sandbox`. */
  mode: 'pod' | 'agent-sandbox';
  /** `gvisor` by default; `null` for the cluster's default runtime (development only). */
  runtimeClassName: string | null;
  owner?: string;
  namespacePrefix?: string;
  imagePullPolicy?: 'Always' | 'IfNotPresent' | 'Never';
  imagePullSecrets?: string[];
  nodeSelector?: Record<string, string>;
  defaultConcurrentRuns?: number;
  warmPoolSize?: number;
  sandboxApi?: string;
  extensionsApi?: string;
  /** The NetworkPolicy of each organisation namespace. Everything not named here is denied. */
  egress: {
    cidrs: { cidr: string; ports?: number[] }[];
    hosts: { host: string; ports?: number[] }[];
    internetPorts: number[];
    controlPlane?: {
      peer?: { namespace: string; labels: Record<string, string> };
      cidrs?: string[];
    };
    dnsCidrs?: string[];
  };
  bindClusterRole?: { name: string; serviceAccount: { name: string; namespace: string } };
}

export interface HostedConfig {
  kind: 'docker' | 'kubernetes';
  /** Set when `kind` is `kubernetes`. */
  kubernetes?: KubernetesHostedConfig;
  /** The runner image, pinned: a tag with a version, or a digest. */
  image: string;
  /** Where a sandbox dials the control plane's runner link. */
  controlUrl: string;
  /** `DOCKER_HOST`-style address of the engine (a Docker or Podman socket). Default: the local socket. */
  host?: string;
  network?: string;
  owner?: string;
  runtime?: string;
  pull?: 'missing' | 'never' | 'always';
  workspace?: 'volume' | 'tmpfs';
  /** Deprecated: `*` or the packs whose agents are all placed hosted (a server-wide `hosted` default for them). */
  hostedPacks: '*' | string[];
  /** Whether automatic placement may host an agent that has an organisation credential (`--hosted-auto`). Default no. */
  auto?: boolean;
  resources: RunnerResources;
}

export interface HostedArgs {
  provisioner?: string | undefined;
  'runner-image'?: string | undefined;
  'runner-control-url'?: string | undefined;
  'docker-host'?: string | undefined;
  'hosted-packs'?: string | undefined;
  kubeconfig?: string | undefined;
  'k8s-mode'?: string | undefined;
  'hosted-auto'?: boolean | undefined;
}

/** `--hosted-auto` (`KRAMA_HOSTED_AUTO`): automatic placement may host agents that have an organisation credential. */
const hostedAuto = (args: HostedArgs, env: NodeJS.ProcessEnv): { auto?: true } =>
  args['hosted-auto'] || /^(1|true|yes)$/i.test(env['KRAMA_HOSTED_AUTO']?.trim() ?? '')
    ? { auto: true }
    : {};

const num = (env: NodeJS.ProcessEnv, key: string): number | undefined => {
  const raw = env[key]?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0)
    throw new HostedConfigError(`${key} must be a positive number`);
  return n;
};

/**
 * `--provisioner docker` (`KRAMA_PROVISIONER`), `--runner-image` (`KRAMA_RUNNER_IMAGE`), `--runner-control-url`
 * (`KRAMA_RUNNER_CONTROL_URL`; default: this server's public URL, or `host.docker.internal` and its port, with
 * `/api/v1/runners/connect`), `--docker-host` (`KRAMA_DOCKER_HOST`, else `DOCKER_HOST`), `--hosted-packs` (`KRAMA_HOSTED_PACKS`, a
 * comma list or `*`), and from the environment `KRAMA_DOCKER_NETWORK`, `KRAMA_DOCKER_OWNER`, `KRAMA_DOCKER_RUNTIME`,
 * `KRAMA_DOCKER_PULL`, `KRAMA_SANDBOX_WORKSPACE`, `KRAMA_SANDBOX_CPUS`, `KRAMA_SANDBOX_MEMORY_MB`,
 * `KRAMA_SANDBOX_PIDS`, `KRAMA_SANDBOX_LIFETIME_SEC`.
 */
export function readHostedConfig(
  args: HostedArgs,
  env: NodeJS.ProcessEnv,
  server: { port: number; publicUrl?: string | undefined },
): HostedConfig | undefined {
  const kind = (args.provisioner ?? env['KRAMA_PROVISIONER'])?.trim().toLowerCase() || 'inprocess';
  if (kind === 'inprocess') return undefined;
  if (kind !== 'docker' && kind !== 'kubernetes')
    throw new HostedConfigError(
      `Invalid provisioner "${kind}": use inprocess, docker or kubernetes`,
    );
  const image = (args['runner-image'] ?? env['KRAMA_RUNNER_IMAGE'])?.trim();
  if (!image)
    throw new HostedConfigError(
      `The ${kind} provisioner needs a runner image (--runner-image or KRAMA_RUNNER_IMAGE)`,
    );
  const explicit = (args['runner-control-url'] ?? env['KRAMA_RUNNER_CONTROL_URL'])?.trim();
  // A pod cannot reach this server at `localhost`, and there is no `host.docker.internal` to fall back on.
  if (kind === 'kubernetes' && !explicit && !server.publicUrl)
    throw new HostedConfigError(
      'The kubernetes provisioner needs the address pods reach this server at (--runner-control-url or --public-url)',
    );
  const base = server.publicUrl ?? `http://host.docker.internal:${server.port}`;
  const controlUrl =
    explicit || `${base.replace(/^http/, 'ws').replace(/\/+$/, '')}/api/v1/runners/connect`;
  const packs = (args['hosted-packs'] ?? env['KRAMA_HOSTED_PACKS'])?.trim();
  const hostedPacks =
    !packs || packs === 'none'
      ? []
      : packs === '*'
        ? '*'
        : packs
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
  const auto = hostedAuto(args, env);
  if (kind === 'kubernetes') {
    const sandbox = (k: string) => num(env, k);
    const cpus = sandbox('KRAMA_SANDBOX_CPUS');
    const memoryMb = sandbox('KRAMA_SANDBOX_MEMORY_MB');
    const pids = sandbox('KRAMA_SANDBOX_PIDS');
    const lifetimeSec = sandbox('KRAMA_SANDBOX_LIFETIME_SEC');
    return {
      kind: 'kubernetes',
      image,
      controlUrl,
      hostedPacks,
      ...auto,
      kubernetes: readKubernetesConfig(args, env),
      resources: {
        ...(cpus ? { cpus } : {}),
        ...(memoryMb ? { memoryMb } : {}),
        ...(pids ? { pids } : {}),
        ...(lifetimeSec ? { lifetimeSec } : {}),
      },
    };
  }
  const pull = env['KRAMA_DOCKER_PULL']?.trim();
  if (pull && !['missing', 'never', 'always'].includes(pull))
    throw new HostedConfigError('KRAMA_DOCKER_PULL must be missing, never or always');
  const workspace = env['KRAMA_SANDBOX_WORKSPACE']?.trim();
  if (workspace && !['volume', 'tmpfs'].includes(workspace))
    throw new HostedConfigError('KRAMA_SANDBOX_WORKSPACE must be volume or tmpfs');
  const host = (args['docker-host'] ?? env['KRAMA_DOCKER_HOST'] ?? env['DOCKER_HOST'])?.trim();
  const cpus = num(env, 'KRAMA_SANDBOX_CPUS');
  const memoryMb = num(env, 'KRAMA_SANDBOX_MEMORY_MB');
  const pids = num(env, 'KRAMA_SANDBOX_PIDS');
  const lifetimeSec = num(env, 'KRAMA_SANDBOX_LIFETIME_SEC');
  const opt = <K extends string>(k: K, v: string | undefined) =>
    (v ? { [k]: v } : {}) as Record<K, string>;
  return {
    kind: 'docker',
    image,
    controlUrl,
    ...opt('host', host),
    ...opt('network', env['KRAMA_DOCKER_NETWORK']?.trim()),
    ...opt('owner', env['KRAMA_DOCKER_OWNER']?.trim()),
    ...opt('runtime', env['KRAMA_DOCKER_RUNTIME']?.trim()),
    ...(pull ? { pull: pull as HostedConfig['pull'] } : {}),
    ...(workspace ? { workspace: workspace as HostedConfig['workspace'] } : {}),
    hostedPacks,
    ...auto,
    resources: {
      ...(cpus ? { cpus } : {}),
      ...(memoryMb ? { memoryMb } : {}),
      ...(pids ? { pids } : {}),
      ...(lifetimeSec ? { lifetimeSec } : {}),
    },
  };
}

const csv = (raw: string | undefined): string[] =>
  (raw ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/** `a=b,c=d` as an object. */
function pairs(env: NodeJS.ProcessEnv, key: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const item of csv(env[key])) {
    const at = item.indexOf('=');
    if (at < 1) throw new HostedConfigError(`${key} must be a comma list of name=value`);
    out[item.slice(0, at).trim()] = item.slice(at + 1).trim();
  }
  return Object.keys(out).length ? out : undefined;
}

/** `203.0.113.0/24@443+22` or `api.example.com@443`: an address or host and the ports to allow (all, when none). */
function target(item: string, key: string): { value: string; ports?: number[] } {
  const [value, ports] = item.split('@');
  if (!value) throw new HostedConfigError(`${key} has an empty entry`);
  if (ports === undefined) return { value };
  const list = ports.split('+').map(Number);
  if (list.some((p) => !Number.isInteger(p) || p < 1 || p > 65535))
    throw new HostedConfigError(`${key}: "${item}" has an invalid port`);
  return { value, ports: list };
}

/**
 * The Kubernetes provisioner's settings (`--provisioner kubernetes`), from the environment:
 * `KRAMA_K8S_KUBECONFIG` (or `--kubeconfig`), `KRAMA_K8S_CONTEXT`, `KRAMA_K8S_IN_CLUSTER=1` (the default when the server runs
 * in a pod and no kubeconfig is named), `KRAMA_K8S_MODE` (or `--k8s-mode`: `pod` or `agent-sandbox`), `KRAMA_K8S_RUNTIME_CLASS`
 * (default `gvisor`; `none` for the cluster default), `KRAMA_K8S_OWNER`, `KRAMA_K8S_NAMESPACE_PREFIX`,
 * `KRAMA_K8S_IMAGE_PULL_POLICY`, `KRAMA_K8S_PULL_SECRETS`, `KRAMA_K8S_NODE_SELECTOR` (`k=v,...`),
 * `KRAMA_K8S_DEFAULT_CONCURRENT_RUNS`, `KRAMA_K8S_WARM_POOL`, `KRAMA_K8S_SANDBOX_API`, `KRAMA_K8S_EXTENSIONS_API`, and for
 * the network policy of each organisation: `KRAMA_K8S_CONTROL_CIDRS` (where the control plane is; default: the control URL's
 * host), `KRAMA_K8S_CONTROL_NAMESPACE` with `KRAMA_K8S_CONTROL_LABELS` (when the control plane runs in this cluster),
 * `KRAMA_K8S_EGRESS` (`cidr@443+22,...`), `KRAMA_K8S_EGRESS_HOSTS` (`host@443,...`), `KRAMA_K8S_EGRESS_INTERNET_PORTS` (`443`),
 * `KRAMA_K8S_DNS_CIDRS`; and for least-privilege RBAC `KRAMA_K8S_BIND_CLUSTER_ROLE` with `KRAMA_K8S_SERVICE_ACCOUNT`
 * (`namespace/name`).
 */
export function readKubernetesConfig(
  args: HostedArgs,
  env: NodeJS.ProcessEnv,
): KubernetesHostedConfig {
  const mode = (args['k8s-mode'] ?? env['KRAMA_K8S_MODE'])?.trim() || 'pod';
  if (mode !== 'pod' && mode !== 'agent-sandbox')
    throw new HostedConfigError('KRAMA_K8S_MODE must be pod or agent-sandbox');
  const kubeconfig = (args.kubeconfig ?? env['KRAMA_K8S_KUBECONFIG'])?.trim();
  const inCluster =
    env['KRAMA_K8S_IN_CLUSTER']?.trim() === '1' ||
    (!kubeconfig && !env['KUBECONFIG'] && !!env['KUBERNETES_SERVICE_HOST']);
  const runtime = env['KRAMA_K8S_RUNTIME_CLASS']?.trim();
  const pull = env['KRAMA_K8S_IMAGE_PULL_POLICY']?.trim();
  if (pull && !['Always', 'IfNotPresent', 'Never'].includes(pull))
    throw new HostedConfigError(
      'KRAMA_K8S_IMAGE_PULL_POLICY must be Always, IfNotPresent or Never',
    );
  const count = (key: string, min: number): number | undefined => {
    const raw = env[key]?.trim();
    if (!raw) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min)
      throw new HostedConfigError(`${key} must be a whole number from ${min}`);
    return n;
  };
  const opt = <K extends string, V>(k: K, v: V | undefined) =>
    (v === undefined || (Array.isArray(v) && !v.length) ? {} : { [k]: v }) as Record<K, V>;
  const controlNamespace = env['KRAMA_K8S_CONTROL_NAMESPACE']?.trim();
  const controlLabels = pairs(env, 'KRAMA_K8S_CONTROL_LABELS');
  if (!!controlNamespace !== !!controlLabels)
    throw new HostedConfigError(
      'KRAMA_K8S_CONTROL_NAMESPACE and KRAMA_K8S_CONTROL_LABELS go together (the pods of the control plane)',
    );
  const controlCidrs = csv(env['KRAMA_K8S_CONTROL_CIDRS']);
  const account = env['KRAMA_K8S_SERVICE_ACCOUNT']?.trim();
  const role = env['KRAMA_K8S_BIND_CLUSTER_ROLE']?.trim();
  if (!!account !== !!role)
    throw new HostedConfigError(
      'KRAMA_K8S_BIND_CLUSTER_ROLE and KRAMA_K8S_SERVICE_ACCOUNT (namespace/name) go together',
    );
  let bindClusterRole: KubernetesHostedConfig['bindClusterRole'];
  if (account && role) {
    const [namespace, name] = account.split('/');
    if (!namespace || !name)
      throw new HostedConfigError('KRAMA_K8S_SERVICE_ACCOUNT must be namespace/name');
    bindClusterRole = { name: role, serviceAccount: { name, namespace } };
  }
  const internetPorts = csv(env['KRAMA_K8S_EGRESS_INTERNET_PORTS']).map(Number);
  if (internetPorts.some((p) => !Number.isInteger(p) || p < 1 || p > 65535))
    throw new HostedConfigError('KRAMA_K8S_EGRESS_INTERNET_PORTS must be a comma list of ports');
  return {
    mode,
    runtimeClassName: runtime === 'none' ? null : runtime || 'gvisor',
    ...opt('kubeconfig', kubeconfig),
    ...opt('context', env['KRAMA_K8S_CONTEXT']?.trim() || undefined),
    ...(inCluster ? { inCluster: true } : {}),
    ...opt('owner', env['KRAMA_K8S_OWNER']?.trim() || undefined),
    ...opt('namespacePrefix', env['KRAMA_K8S_NAMESPACE_PREFIX']?.trim() || undefined),
    ...opt('imagePullPolicy', pull as KubernetesHostedConfig['imagePullPolicy']),
    ...opt('imagePullSecrets', csv(env['KRAMA_K8S_PULL_SECRETS'])),
    ...opt('nodeSelector', pairs(env, 'KRAMA_K8S_NODE_SELECTOR')),
    ...opt('defaultConcurrentRuns', count('KRAMA_K8S_DEFAULT_CONCURRENT_RUNS', 1)),
    ...opt('warmPoolSize', count('KRAMA_K8S_WARM_POOL', 0)),
    ...opt('sandboxApi', env['KRAMA_K8S_SANDBOX_API']?.trim() || undefined),
    ...opt('extensionsApi', env['KRAMA_K8S_EXTENSIONS_API']?.trim() || undefined),
    ...opt('bindClusterRole', bindClusterRole),
    egress: {
      cidrs: csv(env['KRAMA_K8S_EGRESS']).map((i) => {
        const t = target(i, 'KRAMA_K8S_EGRESS');
        return { cidr: t.value, ...(t.ports ? { ports: t.ports } : {}) };
      }),
      hosts: csv(env['KRAMA_K8S_EGRESS_HOSTS']).map((i) => {
        const t = target(i, 'KRAMA_K8S_EGRESS_HOSTS');
        return { host: t.value, ...(t.ports ? { ports: t.ports } : {}) };
      }),
      internetPorts,
      ...(controlNamespace && controlLabels
        ? { controlPlane: { peer: { namespace: controlNamespace, labels: controlLabels } } }
        : controlCidrs.length
          ? { controlPlane: { cidrs: controlCidrs } }
          : {}),
      ...opt('dnsCidrs', csv(env['KRAMA_K8S_DNS_CIDRS'])),
    },
  };
}
