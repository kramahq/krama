import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { LinkedRunner, type LocalTrust, type UpdateHooks } from '@kramahq/runner-core';
import type { UpdateReport } from './update/updater.js';
import { describeBackends } from './backends-report.js';
import { runCommand, type CommandRunner } from './exec.js';
import { Wrappers, pinnedWrapper } from './wrappers.js';
import {
  rescuePoller,
  rescueReason,
  webSocketConnector,
  WebSocketConnectError,
} from '@kramahq/runner-ws';
import { rescueUrlFor } from '@kramahq/runner-protocol';
import { arch, platform, release } from 'node:os';
import { RUNNER_VERSION } from './version.js';

/** What the runtime of the command line needs from a runner, so tests can put a fake in its place. */
export interface RunnerEvents {
  session: { status: 'new' | 'resumed' | 'reset'; id: string; protocol: number; reason?: string };
  disconnected: { code?: string; message?: string };
  rejected: { code: string; message: string };
  stopped: { code?: string; message: string };
  lease: { runId: string; state: 'renewed' | 'lapsed' | 'released' };
  /**
   * The WebSocket is blocked and the runner reaches Krama through the fallback (`active`), with why and after how many
   * failed attempts; or it no longer does.
   */
  rescue: { active: boolean; reason?: string; attempts?: number };
}

export interface RunnerHandle {
  on<E extends keyof RunnerEvents>(event: E, fn: (value: RunnerEvents[E]) => void): void;
  /** Connects. Rejects when the control plane refuses for good. */
  start(): Promise<unknown>;
  shutdown(): Promise<void>;
  /** Stops taking new runs and waits for the working agents (up to the window); how many were still working. */
  drain(windowMs: number): Promise<number>;
  /** Tells the control plane where an update stands. */
  reportUpdate(r: UpdateReport): void;
}

export interface CreateRunnerOptions {
  runnerId: string;
  name: string;
  /** The runner connect address (`wss://host/api/v1/runners/connect`). */
  url: URL;
  /**
   * Fresh credentials for one request (token and proof). `target` is the address and method the proof must name: the
   * connect address (or another address of the service a rescue `retry_at` gave) for the WebSocket, the rescue address
   * for a rescue poll. Without it, the connect address.
   */
  headers: (target?: { url: URL; method: 'GET' | 'POST' }) => Promise<Record<string, string>>;
  env: NodeJS.ProcessEnv;
  caFile?: string;
  proxy?: string | false;
  /** This machine's policy file and consent store (M13.3c): the runner asks them, the control plane cannot change them. */
  trust: LocalTrust;
  dataDir: string;
  /** Where the wrappers it installs for itself live (`<root>/wrappers`). */
  wrappersDir?: string;
  /** Runs programs (npm to install a wrapper, a provider's tool to read its version). Default: the real thing. */
  run?: CommandRunner;
  /** Self-update (M13.3i): the program around the runner answers `update.available` and reads the policy. */
  updates?: UpdateHooks;
  onConnectError(e: WebSocketConnectError): void;
  onError(e: unknown, where: string): void;
  /** Something a person may like to know (a wrapper is being installed). */
  log?(line: string): void;
}

const osName = (): 'windows' | 'macos' | 'linux' =>
  platform() === 'win32' ? 'windows' : platform() === 'darwin' ? 'macos' : 'linux';

/** The real runner: the runner core on a WebSocket to the control plane, with this machine's local policy. */
export function createLinkedRunnerHandle(o: CreateRunnerOptions): RunnerHandle {
  const catalog = BackendRegistry.withBuiltins();
  mkdirSync(o.dataDir, { recursive: true });
  const run = o.run ?? runCommand;
  // `KRAMA_WRAPPERS=path`: the wrappers are the ones on this machine's PATH, as before (a machine with no npm, or a developer).
  const wrappers =
    o.wrappersDir && o.env['KRAMA_WRAPPERS'] !== 'path'
      ? new Wrappers({
          root: o.wrappersDir,
          platform: platform(),
          run,
          log: (l) => o.log?.(l),
        })
      : undefined;
  const refreshBackends = async (): Promise<void> => {
    const backends = await describeBackends({
      catalog: catalog.list(),
      wrappers,
      run,
      platform: platform(),
    });
    await runner.updateCapabilities((c) => ({ ...c, backends: backends as never }));
  };
  const connect = webSocketConnector({
    url: o.url,
    env: o.env,
    headers: (t) => o.headers(t),
    ...(o.caFile ? { caFile: o.caFile } : {}),
    ...(o.proxy !== undefined ? { proxy: o.proxy } : {}),
    userAgent: `krama-runner/${RUNNER_VERSION}`,
    onError: o.onConnectError,
  });
  // When the WebSocket is blocked, the runner says so over HTTPS (feature `rescue`): the same proxy, authorities and
  // credential, a poll that carries no frame, and one directive back.
  const rescue = {
    poll: rescuePoller({
      url: rescueUrlFor(o.url),
      env: o.env,
      headers: (t) => o.headers(t),
      ...(o.caFile ? { caFile: o.caFile } : {}),
      ...(o.proxy !== undefined ? { proxy: o.proxy } : {}),
      userAgent: `krama-runner/${RUNNER_VERSION}`,
    }),
    classify: rescueReason,
    home: o.url,
  };
  const runner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_${randomBytes(10).toString('hex')}` as never },
      clock: { now: () => new Date() },
      // A secret reference names an environment variable of this machine; the value never leaves it.
      secrets: { resolve: (ref) => Promise.resolve(o.env[ref.replace(/^env:/, '')]) },
      dataDir: o.dataDir,
      ...(wrappers
        ? {
            // The wrapper of a backend is put in place the first time an agent needs it, and started from there.
            prepareBackend: async (d) => {
              const p = pinnedWrapper(d);
              if (!p || wrappers.installedSync(p)) return;
              await wrappers.ensure(p);
              void refreshBackends().catch(() => undefined);
            },
            resolveCommand: (d) => {
              const p = pinnedWrapper(d);
              return p && wrappers.installedSync(p)
                ? { command: wrappers.binOf(p), args: [] }
                : { command: d.package.bin, args: [] };
            },
          }
        : {}),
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
      backends: catalog.list().map((b) => {
        const p = wrappers ? pinnedWrapper(b) : undefined;
        const installed = p ? wrappers!.installedSync(p) : true;
        return {
          id: b.id,
          installed,
          ...(p && installed ? { version: p.version } : {}),
          signedIn: 'unknown' as const,
          ...(b.providerCli ? { cli: { name: b.providerCli.name } } : {}),
        };
      }),
      labels: [],
      capacity: { maxAgents: 16, runningAgents: 0 },
      acceptsUnattended: o.trust.readPolicy().policy.acceptUnattended,
    },
    ...(o.updates ? { updates: o.updates } : {}),
    rescue,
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
  let rescuing = false;
  runner.link.on('rescue', (s) => {
    if (s.active && !rescuing)
      o.log?.(
        'The WebSocket to Krama is blocked here; the runner is reaching Krama through the fallback and keeps trying.',
      );
    if (s.refused) o.log?.(`Ignored an answer from the fallback: ${s.refused}.`);
    rescuing = s.active;
    emit('rescue', {
      active: s.active,
      ...(s.reason ? { reason: s.reason } : {}),
      ...(s.attempts !== undefined ? { attempts: s.attempts } : {}),
    });
  });
  return {
    on: (event, fn) => void (handlers[event] ??= []).push(fn as never),
    start: async () => {
      const r = await runner.start();
      // Now that it is connected, find out what the user's provider tools say they are (it runs each once).
      void refreshBackends().catch(() => undefined);
      return r;
    },
    shutdown: () => runner.shutdown(),
    drain: (windowMs) => runner.drain(windowMs),
    reportUpdate: (r) => void runner.reportUpdate(r),
  };
}
