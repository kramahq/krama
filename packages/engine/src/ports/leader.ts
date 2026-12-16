// ---- One replica at a time (M13.6c) ---------------------------------------------------------------------------------
//
// Some work must be done by one control-plane replica at a time and belongs to no run: sizing the sandbox pools is the first.
// It uses a named lease, taken with one compare-and-set statement like a run's lease (see `RunLeaseStore`).

export interface LeaderLease {
  name: string;
  replicaId: string;
  /** Grows by one each time the lease changes hands. */
  token: number;
  /** ISO time. The lease is dead after it. */
  expiresAt: string;
}

export interface LeaderLeaseStore {
  /**
   * Takes the lease when nobody holds it, or it lapsed, or `replicaId` already holds it (then it is extended and the token
   * kept). `undefined` when another replica holds it and it is alive.
   */
  acquire(q: {
    name: string;
    replicaId: string;
    now: Date;
    ttlMs: number;
  }): Promise<LeaderLease | undefined>;
  /** Gives the lease up, when `token` is still the lease's. Safe when it is not. */
  release(q: { name: string; replicaId: string; token: number }): Promise<void>;
  /** The lease, live or lapsed, unless it was given up. */
  get(name: string): Promise<LeaderLease | undefined>;
}
