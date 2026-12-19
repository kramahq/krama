import { randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { arch, release } from 'node:os';
import { delimiter, join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { LinkedRunner } from '@kramahq/runner-core';
import type { Connector } from '@kramahq/runner-link';
import {
  defaultConnectorFactory,
  defaultRescueFactory,
  type ConnectorFactory,
  type DialOptions,
  type RescueFactory,
} from './connector.js';
import type { ContainerRunnerConfig } from './config.js';

export interface ContainerRunnerDeps {
  connector?: ConnectorFactory;
  /** Replaces the connector the factory would make (tests). */
  connect?: Connector;
  /**
   * Builds the rescue channel (feature `rescue`). Default: an HTTPS long poll with the join token, unless `connect` was
   * given (a test's own transport); `false`: none.
   */
  rescue?: RescueFactory | false;
  onError?: (e: unknown, where: string) => void;
  /** Where to look for the wrapper programs. Default `PATH`. */
  searchPath?: string;
  /** Replaces the process-level exit (tests). Called once when the runner has stopped, with the exit code. */
  onExit?: (code: number) => void;
}

export interface RunningContainerRunner {
  runner: LinkedRunner;
  /** Resolves with the exit code when the runner has stopped, by `stop()` (0) or because the link was lost for good (1). */
  exited: Promise<number>;
  /** Stops the agents, closes the link. Safe to call twice. */
  stop(reason?: string): Promise<void>;
}

const onPath = (bin: string, searchPath: string): boolean => {
  const exts = process.platform === 'win32' ? ['', '.cmd', '.exe'] : [''];
  return searchPath
    .split(delimiter)
    .filter(Boolean)
    .some((dir) =>
      exts.some((e) => {
        try {
          accessSync(join(dir, bin + e), constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }),
    );
};

/** Starts a `hosted` runner from its configuration and connects it to the control plane. */
export async function startContainerRunner(
  config: ContainerRunnerConfig,
  deps: ContainerRunnerDeps = {},
): Promise<RunningContainerRunner> {
  const catalog = BackendRegistry.withBuiltins();
  const searchPath = deps.searchPath ?? process.env['PATH'] ?? '';
  const wanted = config.backends;
  const backends = catalog
    .list()
    .filter((b) => !wanted || wanted.includes(b.id))
    .map((b) => ({
      id: b.id,
      installed: onPath(b.package.bin, searchPath),
      // A hosted agent signs in with an API key or cloud credential the control plane's broker hands over.
      signedIn: 'unknown' as const,
    }));
  const dial: DialOptions = {
    url: config.controlUrl,
    token: config.token(),
    runnerId: config.runnerId,
    allowInsecure: config.allowInsecureLink,
    ...(deps.onError ? { onError: (m) => deps.onError!(new Error(m), 'connect') } : {}),
  };
  const connect = deps.connect ?? (deps.connector ?? defaultConnectorFactory)(dial);
  const rescueFactory =
    deps.rescue === false
      ? undefined
      : (deps.rescue ?? (deps.connect ? undefined : defaultRescueFactory));
  const rescue = rescueFactory?.(dial);
  let code = 0;
  let resolveExit!: (n: number) => void;
  const exited = new Promise<number>((r) => (resolveExit = r));
  let stopping: Promise<void> | undefined;
  const runner: LinkedRunner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_${randomUUID().replaceAll('-', '')}` as never },
      clock: { now: () => new Date() },
      // A hosted runner is given secret values by the control plane's broker, one spawn at a time; it has no store of its own.
      secrets: { resolve: async () => undefined },
      dataDir: config.dataDir,
      stopGraceMs: config.stopGraceMs,
    },
    connect,
    runner: {
      id: config.runnerId as `rnr_${string}`,
      kind: 'hosted',
      version: config.version,
      name: config.runnerId,
    },
    capabilities: {
      os: { platform: 'linux', arch: arch(), release: release().slice(0, 128) },
      backends,
      labels: ['hosted', 'container'],
      capacity: { maxAgents: config.maxAgents, runningAgents: 0 },
      acceptsUnattended: true,
    },
    ...(rescue ? { rescue } : {}),
    ...(deps.onError ? { onError: deps.onError } : {}),
  });

  const stop = (reason?: string): Promise<void> =>
    (stopping ??= (async () => {
      clearTimeout(lost);
      try {
        await runner.shutdown();
      } catch (e) {
        deps.onError?.(e, `shutdown${reason ? `:${reason}` : ''}`);
        code = code || 1;
      } finally {
        deps.onExit?.(code);
        resolveExit(code);
      }
    })());

  // A hosted runner is disposable and its join token works once: when the link has been down for a while it is not
  // coming back, so the runner stops and the sandbox ends.
  let lost: NodeJS.Timeout | undefined;
  runner.link.on('state', (s) => {
    clearTimeout(lost);
    if (s === 'connected' || s === 'idle' || s === 'connecting') return;
    if (s === 'stopped') return;
    lost = setTimeout(() => {
      code = 1;
      deps.onError?.(new Error('The link to the control plane was lost'), 'link');
      void stop('link lost');
    }, config.linkLostExitMs);
    lost.unref();
  });
  // Never connecting is the same as losing the link: give up after the same time rather than wait for ever.
  let giveUpTimer: NodeJS.Timeout | undefined;
  const giveUp = new Promise<never>((_, reject) => {
    giveUpTimer = setTimeout(
      () => reject(new Error('The control plane did not accept the runner in time')),
      config.linkLostExitMs,
    );
  });
  try {
    await Promise.race([runner.start(), giveUp]);
  } catch (e) {
    code = 1;
    await stop('start failed');
    throw e;
  } finally {
    clearTimeout(giveUpTimer);
  }
  return { runner, exited, stop };
}
