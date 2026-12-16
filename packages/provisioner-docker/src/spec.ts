import type { RunnerResources } from '@kramahq/engine';
import type { CreateContainerBody } from './engine-api.js';

/** The user the runner image runs as (see `deploy/images/runner/Dockerfile`). */
export const RUNNER_UID = 10001;
export const RUNNER_GID = 10001;
export const WORKSPACE_DIR = '/workspace';
export const HOME_DIR = '/home/krama';

export const LABEL_MANAGED = 'krama.managed';
export const LABEL_OWNER = 'krama.owner';
export const LABEL_ORG = 'krama.org';
export const LABEL_RUN = 'krama.run';
export const LABEL_RUNNER = 'krama.runner';
export const LABEL_EXPIRES = 'krama.expires-at';

const MIB = 1024 * 1024;

export interface ResourcePolicy {
  /** Used when a request names nothing. */
  defaults: Required<
    Pick<RunnerResources, 'cpus' | 'memoryMb' | 'pids' | 'workspaceMb' | 'lifetimeSec'>
  >;
  /** No request may ask for more. */
  ceilings: Required<
    Pick<RunnerResources, 'cpus' | 'memoryMb' | 'pids' | 'workspaceMb' | 'lifetimeSec'>
  >;
}

export const DEFAULT_RESOURCE_POLICY: ResourcePolicy = {
  defaults: { cpus: 1, memoryMb: 2048, pids: 512, workspaceMb: 2048, lifetimeSec: 6 * 3600 },
  ceilings: { cpus: 4, memoryMb: 8192, pids: 2048, workspaceMb: 20_480, lifetimeSec: 24 * 3600 },
};

/** What a request asked for, clamped to the policy: never zero, never above the ceiling. */
export function resolveResources(
  asked: RunnerResources | undefined,
  policy: ResourcePolicy = DEFAULT_RESOURCE_POLICY,
): Required<RunnerResources> {
  const pick = (k: keyof ResourcePolicy['defaults']): number => {
    const v = asked?.[k];
    const n = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : policy.defaults[k];
    return Math.min(n, policy.ceilings[k]);
  };
  return {
    cpus: pick('cpus'),
    memoryMb: Math.floor(pick('memoryMb')),
    pids: Math.floor(pick('pids')),
    workspaceMb: Math.floor(pick('workspaceMb')),
    lifetimeSec: Math.floor(pick('lifetimeSec')),
  };
}

export interface SandboxSpecInput {
  image: string;
  runnerId: string;
  orgId: string;
  runId: string;
  owner: string;
  resources: Required<RunnerResources>;
  /** The environment the runner starts from. Includes the join token: the only place it appears. */
  env: Record<string, string>;
  /** Labels to add (operator's); the adapter's own always win. */
  labels?: Record<string, string> | undefined;
  expiresAt: string;
  network: string;
  workspaceVolume: string | undefined;
  /** Where the runner reaches the control plane on the host, when it is a name only Docker can resolve. */
  hostGateway: boolean;
  dns?: string[] | undefined;
  /** An OCI runtime with stronger isolation (`runsc` for gVisor, `kata`). */
  runtime?: string | undefined;
}

/** Labels from an operator are kept to what a label can hold, and never carry anything but short text. */
export function safeLabels(labels: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels ?? {})) {
    if (!/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(k) || k.startsWith('krama.')) continue;
    out[`krama.label.${k}`] = String(v).slice(0, 128);
  }
  return out;
}

/**
 * The container for one run's runner. Every line of the security posture is here, in one pure function, so a test can
 * read it: not privileged, no capabilities, no new privileges, a read-only root file system with a writable workspace,
 * home and temp (the last two in memory), limits on memory (no swap), CPU and processes, a private network with no
 * traffic between sandboxes, no published ports, and logs of bounded size.
 */
export function sandboxSpec(i: SandboxSpecInput): CreateContainerBody {
  const memory = i.resources.memoryMb * MIB;
  const workspace: CreateContainerBody['HostConfig']['Mounts'][number] = i.workspaceVolume
    ? {
        Type: 'volume',
        Source: i.workspaceVolume,
        Target: WORKSPACE_DIR,
        ReadOnly: false,
        VolumeOptions: { Labels: runLabels(i), NoCopy: false },
      }
    : {
        Type: 'tmpfs',
        Target: WORKSPACE_DIR,
        ReadOnly: false,
        TmpfsOptions: { SizeBytes: i.resources.workspaceMb * MIB, Mode: 0o700 },
      };
  return {
    Image: i.image,
    User: `${RUNNER_UID}:${RUNNER_GID}`,
    Hostname: i.runnerId.slice(0, 63),
    Env: Object.entries(i.env).map(([k, v]) => `${k}=${v}`),
    Labels: { ...safeLabels(i.labels), ...runLabels(i), [LABEL_EXPIRES]: i.expiresAt },
    AttachStdin: false,
    AttachStdout: false,
    AttachStderr: false,
    Tty: false,
    OpenStdin: false,
    StopTimeout: 10,
    HostConfig: {
      Privileged: false,
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Memory: memory,
      MemorySwap: memory,
      NanoCpus: Math.round(i.resources.cpus * 1e9),
      PidsLimit: i.resources.pids,
      Ulimits: [{ Name: 'nofile', Soft: 4096, Hard: 8192 }],
      Tmpfs: {
        '/tmp': `rw,nosuid,nodev,size=${Math.min(512, Math.max(64, Math.floor(i.resources.memoryMb / 4)))}m`,
        [HOME_DIR]: `rw,nosuid,nodev,size=256m,uid=${RUNNER_UID},gid=${RUNNER_GID},mode=0700`,
      },
      Mounts: [workspace],
      NetworkMode: i.network,
      ExtraHosts: i.hostGateway ? ['host.docker.internal:host-gateway'] : [],
      ...(i.dns?.length ? { Dns: i.dns } : {}),
      IpcMode: 'private',
      CgroupnsMode: 'private',
      PublishAllPorts: false,
      AutoRemove: false,
      RestartPolicy: { Name: 'no' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '2' } },
      ...(i.runtime ? { Runtime: i.runtime } : {}),
    },
  };
}

function runLabels(
  i: Pick<SandboxSpecInput, 'owner' | 'orgId' | 'runId' | 'runnerId'>,
): Record<string, string> {
  return {
    [LABEL_MANAGED]: 'true',
    [LABEL_OWNER]: i.owner,
    [LABEL_ORG]: i.orgId,
    [LABEL_RUN]: i.runId,
    [LABEL_RUNNER]: i.runnerId,
  };
}
