import { readFileSync } from 'node:fs';

/** The runner could not be configured. The message never holds the join token. */
export class RunnerConfigError extends Error {
  override name = 'RunnerConfigError';
}

export interface ContainerRunnerConfig {
  /** The control plane's runner link, `wss://` or `ws://` (a `http(s)://` address is read as its `ws(s)://` twin). */
  controlUrl: string;
  /** How this runner is known in the control plane's registry. */
  runnerId: string;
  /** The organisation and run the sandbox was made for, as the provisioner stated them (the hub checks the token, not these). */
  orgId?: string;
  runId?: string;
  /** Where the runner keeps agent configs and workspaces. */
  dataDir: string;
  maxAgents: number;
  /** Backends to offer; absent: every built-in one that is installed. */
  backends?: string[];
  version: string;
  /** How long the link may stay down before the runner gives up and exits. Default 2 minutes. */
  linkLostExitMs: number;
  /** `ws://` to a non-loopback host is allowed (`KRAMA_ALLOW_INSECURE_LINK=1`): the sandbox reaches its host over a container network. */
  allowInsecureLink: boolean;
  /** How long agents get to stop on shutdown. Default 10 s. */
  stopGraceMs: number;
  /**
   * The join token. Read it with `token()`: it is deliberately not a plain property, so that logging or serialising the
   * config can never print it.
   */
  token(): string;
}

const RUNNER_ID = /^[A-Za-z0-9_.-]{3,80}$/;

const int = (
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number => {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new RunnerConfigError(`${key} must be a whole number from ${min} to ${max}`);
  return n;
};

/**
 * Reads the runner's configuration from its environment:
 *
 * - `KRAMA_CONTROL_URL` (required): the control plane's runner link.
 * - `KRAMA_JOIN_TOKEN` or `KRAMA_JOIN_TOKEN_FILE` (required): the one-time join token the provisioner minted. TEMPORARY:
 *   M13.3b replaces it with the runner's own identity.
 * - `KRAMA_RUNNER_ID` (required), `KRAMA_ORG_ID`, `KRAMA_RUN_ID`.
 * - `KRAMA_RUNNER_DATA` (default `/workspace/.krama`), `KRAMA_MAX_AGENTS` (8), `KRAMA_BACKENDS` (comma list),
 *   `KRAMA_RUNNER_VERSION`, `KRAMA_LINK_LOST_EXIT_MS`, `KRAMA_STOP_GRACE_MS`, `KRAMA_ALLOW_INSECURE_LINK`.
 */
export function readContainerConfig(env: NodeJS.ProcessEnv = process.env): ContainerRunnerConfig {
  const rawUrl = env['KRAMA_CONTROL_URL']?.trim();
  if (!rawUrl) throw new RunnerConfigError('KRAMA_CONTROL_URL is not set');
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new RunnerConfigError('KRAMA_CONTROL_URL is not a URL');
  }
  if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol))
    throw new RunnerConfigError(
      'KRAMA_CONTROL_URL must be a ws://, wss://, http:// or https:// address',
    );
  if (url.username || url.password || url.search)
    throw new RunnerConfigError(
      'KRAMA_CONTROL_URL must carry no credentials and no query (the token is given apart)',
    );
  url.protocol =
    url.protocol === 'http:' ? 'ws:' : url.protocol === 'https:' ? 'wss:' : url.protocol;

  let token = env['KRAMA_JOIN_TOKEN']?.trim();
  const file = env['KRAMA_JOIN_TOKEN_FILE']?.trim();
  if (!token && file) {
    try {
      token = readFileSync(file, 'utf8').trim();
    } catch (e) {
      throw new RunnerConfigError(
        `KRAMA_JOIN_TOKEN_FILE cannot be read: ${(e as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
  }
  if (!token) throw new RunnerConfigError('KRAMA_JOIN_TOKEN (or KRAMA_JOIN_TOKEN_FILE) is not set');

  const runnerId = env['KRAMA_RUNNER_ID']?.trim();
  if (!runnerId) throw new RunnerConfigError('KRAMA_RUNNER_ID is not set');
  if (!RUNNER_ID.test(runnerId))
    throw new RunnerConfigError('KRAMA_RUNNER_ID is not a valid runner id');

  const backends = env['KRAMA_BACKENDS']
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const orgId = env['KRAMA_ORG_ID']?.trim();
  const runId = env['KRAMA_RUN_ID']?.trim();
  const secret = token;
  const config: ContainerRunnerConfig = {
    controlUrl: url.toString(),
    runnerId,
    ...(orgId ? { orgId } : {}),
    ...(runId ? { runId } : {}),
    dataDir: env['KRAMA_RUNNER_DATA']?.trim() || '/workspace/.krama',
    maxAgents: int(env, 'KRAMA_MAX_AGENTS', 8, 1, 256),
    ...(backends?.length ? { backends } : {}),
    version: env['KRAMA_RUNNER_VERSION']?.trim() || '0.0.0',
    linkLostExitMs: int(env, 'KRAMA_LINK_LOST_EXIT_MS', 120_000, 1000, 86_400_000),
    allowInsecureLink: env['KRAMA_ALLOW_INSECURE_LINK']?.trim() === '1',
    stopGraceMs: int(env, 'KRAMA_STOP_GRACE_MS', 10_000, 100, 120_000),
    token: () => secret,
  };
  // `token` is a function, so JSON and console output of the config hold no value of it.
  return config;
}

/** The variables that hold the token or lead to it. A runner removes them from its own environment once read. */
export const TOKEN_VARIABLES = ['KRAMA_JOIN_TOKEN', 'KRAMA_JOIN_TOKEN_FILE'] as const;
