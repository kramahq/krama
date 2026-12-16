import type { SandboxTier } from './provisioner.js';

// ---- Pools of sandboxes (M13.6c) -------------------------------------------------------------------------------------

/** What an adapter sees of one organisation's sandboxes. Counts only: nothing here names a run or holds a secret. */
export interface PoolObservation {
  orgId: string;
  /** The adapter can keep warm sandboxes at all (agent-sandbox mode on Kubernetes). `false`: `warm` and `warmTarget` are 0. */
  warmSupported: boolean;
  /** Warm sandboxes started and not yet claimed. */
  warm: number;
  /** How many the pool is set to keep. */
  warmTarget: number;
  /** Sandboxes of this organisation that hold a run, dense pods not counted. */
  active: number;
  /** Sandboxes asked for that no node has taken yet (what a node autoscaler sees). */
  pending: number;
  /** The organisation's dense sandboxes, when the adapter has the tier. */
  dense?: DenseObservation;
}

export interface DenseObservation {
  /** Dense pods that exist. */
  pods: number;
  /** Dense pods that have a connected runner and can take a run. */
  ready: number;
  /** Runs placed in dense pods now. */
  runs: number;
  /** Runs one pod may hold. */
  runsPerPod: number;
  /** Pods the organisation may have. */
  maxPods: number;
}

/** The adapter's side of pool autoscaling. The controller decides sizes; the adapter makes them so. */
export interface SandboxPools {
  /** Every organisation the adapter has a sandbox namespace for. One listing, however many organisations. */
  observe(): Promise<PoolObservation[]>;
  /** Sets the number of warm sandboxes kept for the organisation. Idempotent: the same size again changes nothing. */
  resizeWarmPool(orgId: string, size: number): Promise<void>;
}

/** What the control plane knows of one organisation's demand, read by the pool controller. */
export interface PoolDemand {
  /** Per-run sandboxes started, ever (a running total; the controller works out the rate). */
  startsTotal: number;
  /** Runs waiting for a free slot. */
  queuedRuns: number;
  /** Runs that hold a slot. */
  activeRuns: number;
  /** The organisation's concurrent-runs limit; `null` is none. */
  concurrentRuns: number | null;
  /** The most warm sandboxes this organisation may be given, set by a platform administrator; absent: the platform's cap. */
  warmCap?: number | null | undefined;
  /** The tier the organisation chose. */
  tier: SandboxTier;
}

export interface DemandSource {
  demandOf(orgId: string): Promise<PoolDemand | undefined>;
}
