import {
  ManualClock,
  LinkServer,
  RunnerLink,
  memoryConnector,
  type LinkServerOptions,
  type MemoryPipe,
  type MemoryPipeOptions,
  type RunnerIdentity,
  type RunnerLinkOptions,
} from '../src/index.js';

export const RUNNER_ID = 'rnr_test';
export const RUN = 'run_01TEST';
export const AGENT = 'agt_dev1';

export const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};

export const identity: RunnerIdentity = { orgId: 'org_test', runnerId: RUNNER_ID, kind: 'client' };

export interface HarnessOptions {
  server?: Omit<LinkServerOptions, 'clock'>;
  runner?: Partial<Omit<RunnerLinkOptions, 'clock' | 'connect'>>;
  pipe?: Omit<MemoryPipeOptions, 'clock'>;
  identity?: RunnerIdentity;
}

/** A runner and a control plane joined by in-memory pipes on a manual clock. */
export function harness(options: HarnessOptions = {}) {
  const clock = new ManualClock();
  const pipes: MemoryPipe[] = [];
  let server = new LinkServer({ clock, ...options.server });
  const id = options.identity ?? identity;
  let offline = false;
  const dial = memoryConnector((t) => server.accept(t, id), {
    clock,
    ...options.pipe,
    onPipe: (p) => pipes.push(p),
  });
  const runner = new RunnerLink({
    connect: () => (offline ? Promise.reject(new Error('offline')) : dial()),
    runner: { id: RUNNER_ID, kind: 'client', version: '0.0.1' },
    capabilities,
    clock,
    random: () => 0,
    backoff: { initialMs: 10, maxMs: 200 },
    ...options.runner,
  });
  return {
    clock,
    runner,
    get server() {
      return server;
    },
    pipes,
    /** While offline the runner cannot connect. */
    setOffline(value: boolean) {
      offline = value;
    },
    /** Cuts the current connection. */
    cut: () => pipes.at(-1)?.disconnect(),
    /** Replaces the control plane by a new one that knows no session (a restart). */
    restartServer(opts: Omit<LinkServerOptions, 'clock'> = options.server ?? {}) {
      server.close();
      server = new LinkServer({ clock, ...opts });
      return server;
    },
    serverSession: () => server.session(RUNNER_ID)!,
  };
}

export const agentOpen = (requestId: string, replay: 'never' | 'idempotent' = 'never') => ({
  requestId,
  replay,
  target: { kind: 'agent' as const, agentInstanceId: AGENT as `agt_${string}` },
  runId: RUN as `run_${string}`,
  method: 'POST' as const,
  path: '/',
  headers: [['content-type', 'application/json'] as [string, string]],
});

export const endpointOpen = (requestId: string, replay: 'never' | 'idempotent' = 'idempotent') => ({
  requestId,
  replay,
  target: { kind: 'endpoint' as const, endpoint: 'events' as const },
  binding: { runId: RUN as `run_${string}`, agentInstanceId: AGENT as `agt_${string}` },
  method: 'POST' as const,
  path: '/agent-events',
  headers: [['content-type', 'application/json'] as [string, string]],
});
