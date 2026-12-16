import type { RunnerResources } from '@kramahq/engine';

export class HostedConfigError extends Error {
  override name = 'HostedConfigError';
}

/**
 * Runs placed `hosted` get a sandbox container of their own (M13.4a). Placement per agent is M13.5; until then it is a
 * per-pack switch: `hostedPacks` is `*` (every run) or the ids of the packs whose runs are hosted. Nothing is hosted
 * unless the provisioner is turned on, and a local install keeps the in-process runner.
 */
export interface HostedConfig {
  kind: 'docker';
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
  hostedPacks: '*' | string[];
  resources: RunnerResources;
}

export interface HostedArgs {
  provisioner?: string | undefined;
  'runner-image'?: string | undefined;
  'runner-control-url'?: string | undefined;
  'docker-host'?: string | undefined;
  'hosted-packs'?: string | undefined;
}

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
  if (kind !== 'docker')
    throw new HostedConfigError(`Invalid provisioner "${kind}": use inprocess or docker`);
  const image = (args['runner-image'] ?? env['KRAMA_RUNNER_IMAGE'])?.trim();
  if (!image)
    throw new HostedConfigError(
      'The docker provisioner needs a runner image (--runner-image or KRAMA_RUNNER_IMAGE)',
    );
  const explicit = (args['runner-control-url'] ?? env['KRAMA_RUNNER_CONTROL_URL'])?.trim();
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
    resources: {
      ...(cpus ? { cpus } : {}),
      ...(memoryMb ? { memoryMb } : {}),
      ...(pids ? { pids } : {}),
      ...(lifetimeSec ? { lifetimeSec } : {}),
    },
  };
}
