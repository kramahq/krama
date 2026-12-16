import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { LinkedRunner, type LocalTrust } from '@kramahq/runner-core';
import { webSocketConnector, WebSocketConnectError } from '@kramahq/runner-ws';
import { arch, platform, release } from 'node:os';
import { RUNNER_VERSION } from './version.js';

/** What the runtime of the command line needs from a runner, so tests can put a fake in its place. */
export interface RunnerEvents {
  session: { status: 'new' | 'resumed' | 'reset'; id: string; protocol: number; reason?: string };
  disconnected: { code?: string; message?: string };
  rejected: { code: string; message: string };
  stopped: { code?: string; message: string };
  lease: { runId: string; state: 'renewed' | 'lapsed' | 'released' };
}

export interface RunnerHandle {
  on<E extends keyof RunnerEvents>(event: E, fn: (value: RunnerEvents[E]) => void): void;
  /** Connects. Rejects when the control plane refuses for good. */
  start(): Promise<unknown>;
  shutdown(): Promise<void>;
}

export interface CreateRunnerOptions {
  runnerId: string;
  name: string;
  /** The runner connect address (`wss://host/api/v1/runners/connect`). */
  url: URL;
  /** Fresh credentials for one connection (token and proof). */
  headers: () => Promise<Record<string, string>>;
  env: NodeJS.ProcessEnv;
  caFile?: string;
  proxy?: string | false;
  /** This machine's policy file and consent store (M13.3c): the runner asks them, the control plane cannot change them. */
  trust: LocalTrust;
  dataDir: string;
  onConnectError(e: WebSocketConnectError): void;
  onError(e: unknown, where: string): void;
}

const osName = (): 'windows' | 'macos' | 'linux' =>
  platform() === 'win32' ? 'windows' : platform() === 'darwin' ? 'macos' : 'linux';

/** The real runner: the runner core on a WebSocket to the control plane, with this machine's local policy. */
export function createLinkedRunnerHandle(o: CreateRunnerOptions): RunnerHandle {
  const catalog = BackendRegistry.withBuiltins();
  mkdirSync(o.dataDir, { recursive: true });
  const connect = webSocketConnector({
    url: o.url,
    env: o.env,
    headers: o.headers,
    ...(o.caFile ? { caFile: o.caFile } : {}),
    ...(o.proxy !== undefined ? { proxy: o.proxy } : {}),
    userAgent: `krama-runner/${RUNNER_VERSION}`,
    onError: o.onConnectError,
  });
  const runner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_${randomBytes(10).toString('hex')}` as never },
      clock: { now: () => new Date() },
      // A secret reference names an environment variable of this machine; the value never leaves it.
      secrets: { resolve: (ref) => Promise.resolve(o.env[ref.replace(/^env:/, '')]) },
      dataDir: o.dataDir,
    },
    // Required for a runner on a person's machine: policy, backends, folders and digests come from this machine only.
    local: { policy: o.trust.policy, consent: o.trust.consent, machine: o.name },
    connect,
    runner: {
      id: o.runnerId as `rnr_${string}`,
      kind: 'client',
      version: RUNNER_VERSION,
      name: o.name,
    },
    capabilities: {
      os: { platform: osName(), arch: arch(), release: release().slice(0, 128) },
      backends: catalog
        .list()
        .map((b) => ({ id: b.id, installed: true, signedIn: 'unknown' as const })),
      labels: [],
      capacity: { maxAgents: 16, runningAgents: 0 },
      acceptsUnattended: o.trust.readPolicy().policy.acceptUnattended,
    },
    onError: o.onError,
    onLease: (e) => emit('lease', e),
  });
  const handlers: { [E in keyof RunnerEvents]?: ((v: RunnerEvents[E]) => void)[] } = {};
  const emit = <E extends keyof RunnerEvents>(e: E, v: RunnerEvents[E]) =>
    handlers[e]?.forEach((fn) => fn(v));
  runner.link.on('session', (s) =>
    emit('session', {
      status: s.status as RunnerEvents['session']['status'],
      id: s.id,
      protocol: s.protocol,
      ...(s.reason ? { reason: s.reason } : {}),
    }),
  );
  runner.link.on('disconnected', (d) => emit('disconnected', d));
  runner.link.on('rejected', (r) => emit('rejected', { code: r.code, message: r.message }));
  runner.link.on('stopped', (e) => emit('stopped', { code: e.code, message: e.message }));
  return {
    on: (event, fn) => void (handlers[event] ??= []).push(fn as never),
    start: () => runner.start(),
    shutdown: () => runner.shutdown(),
  };
}
