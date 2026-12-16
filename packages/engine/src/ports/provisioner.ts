import type { PlacementKind } from '../domain/credential-placement.js';

/**
 * Creates runners on demand (ADR-0035): the port behind hosted sandboxes. An adapter starts one runner for one run
 * (a process in this server, a container, a pod, a managed sandbox), waits until that runner has connected to the
 * control plane, and removes it when the run is over. The runner it starts is the same runner a user's machine runs.
 */

/** What a run's runner may use. An adapter clamps each to its own ceiling; an absent one takes its default. */
export interface RunnerResources {
  /** CPU cores (fractions allowed). */
  cpus?: number;
  /** Memory in MiB, with no swap on top. */
  memoryMb?: number;
  /** Most processes and threads. */
  pids?: number;
  /** Size of the ephemeral workspace in MiB, where the adapter can limit it. */
  workspaceMb?: number;
  /** The longest the runner may live, in seconds, whatever the run does. */
  lifetimeSec?: number;
}

export interface RunnerRequest {
  /** The organisation the runner belongs to. It is the hard boundary: a runner never serves another organisation. */
  orgId: string;
  /** The run the runner is for. One runner serves one run. */
  runId: string;
  /** Free-form labels an operator may filter on (never secrets). Adapters add their own. */
  labels?: Record<string, string>;
  resources?: RunnerResources;
  /** The backends the run needs; an adapter may pick an image variant by it. */
  backends?: string[];
  /**
   * The sandbox class the organisation's policy chose (M13.6c). `run` (default): a sandbox of this run's own. `dense`: a
   * place in one long-lived sandbox of the organisation that hosts several of its runs as separate processes. An adapter
   * that has none, or whose dense sandboxes are full, answers with a sandbox of the run's own (`RunnerLease.tier`).
   */
  tier?: SandboxTier;
}

/** Which kind of sandbox a run has (ADR-0035). A dense sandbox never holds another organisation's run. */
export type SandboxTier = 'run' | 'dense';

/** The scope a join token carries for a runner that is not made for one run: the organisation's dense sandbox. */
export const DENSE_JOIN_SCOPE = 'dense';

/** A runner an adapter created, connected to the control plane and ready to be given agents. */
export interface RunnerLease {
  /** The id the runner is known by in the runner registry. */
  runnerId: string;
  orgId: string;
  runId: string;
  placement: PlacementKind;
  /** The adapter that created it (`inprocess`, `docker`, ...). */
  provisioner: string;
  /** What the adapter needs to find it again (a container id, a pod name). Not secret. */
  handle: string;
  acquiredAt: string;
  /** When it will be removed even if nobody releases it. */
  expiresAt?: string;
  /** `dense`: the runner is shared by several runs of the organisation, so releasing the run must not remove it. Absent: `run`. */
  tier?: SandboxTier;
  /** The sandbox was claimed from the organisation's warm pool (it was started before the run asked for it). */
  warm?: boolean;
}

/** What an adapter asks of the runner registry to know a runner has connected. The hub implements it. */
export interface RunnerConnections {
  /** Resolves when the runner is connected; rejects when `timeoutMs` passes or `signal` aborts. */
  whenConnected(
    runnerId: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<void>;
}

/** Mints the short-lived credential a new runner joins with, scoped to one organisation, run and runner. */
export interface JoinTokenMinter {
  mint(scope: { orgId: string; runId: string; runnerId: string }, ttlMs: number): string;
}

export interface RecoveryReport {
  /** Runners found that this server did not know, and removed. */
  removed: { handle: string; runId?: string; reason: 'orphaned' | 'expired' | 'exited' }[];
  /** Runners left alone because a run still holds them. */
  kept: string[];
  /** Things that could not be removed (reported, never thrown: one stuck container must not stop the server). */
  failed: { handle: string; message: string }[];
}

export interface RunnerProvisioner {
  /** `inprocess`, `docker`, ... */
  readonly kind: string;
  /** Starts a runner for a run and resolves when it is connected. Rejects (having cleaned up) when it cannot. */
  acquire(request: RunnerRequest, options?: { signal?: AbortSignal }): Promise<RunnerLease>;
  /** Removes the runner and what it held. Idempotent: a runner that is already gone is not an error. */
  release(lease: RunnerLease, reason?: string): Promise<void>;
  /**
   * Finds runners the adapter created that nothing holds any more (a crashed server's) and removes them. `isHeld`
   * says whether a run still holds its runner; at server start nothing does.
   */
  recover?(isHeld?: (runId: string, handle: string) => boolean): Promise<RecoveryReport>;
}

/** The runner could not be provided. The message is safe to show: it never holds a token or a secret. */
export class ProvisioningError extends Error {
  override name = 'ProvisioningError';
  constructor(
    readonly code: 'timeout' | 'failed' | 'unavailable' | 'canceled' | 'limit',
    message: string,
  ) {
    super(message);
  }
}
