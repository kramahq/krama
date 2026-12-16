import type { OrgId } from '@kramahq/contract';

// ---- Several control-plane replicas (M13.6b) ---------------------------------------------------------------------
//
// A replica is one server process behind a load balancer. State that must outlive a process is in the database; state
// that lives in one process (a runner's socket, a run's orchestrator) is owned by one replica at a time, and the others
// reach it through the bus. A local install has one replica, no bus and no leases: none of these ports is used.

/**
 * How replicas talk to each other: small messages, at most once, in order from one sender, to one replica or to all.
 * Nothing here is durable: whatever must not be lost is also written to the database. Postgres `LISTEN/NOTIFY` is the
 * first adapter (the store package); NATS or Redis can replace it without changing a caller.
 */
export interface ReplicaBus {
  /** This replica's id: unique for the life of the process. */
  readonly replicaId: string;
  /**
   * Sends a message to the subscribers of `topic` on `to`, or on every other replica when `to` is absent. A replica never
   * receives its own message. Resolves once the message was handed to the transport (not when it was received).
   */
  publish(topic: string, message: unknown, to?: string): Promise<void>;
  /** Listens to a topic. `from` is the sender's replica id. Returns the way to stop. */
  subscribe(topic: string, handler: (message: unknown, from: string) => void): () => void;
  /** The transport lost its connection and has it again: messages sent meanwhile were missed. Catch up from the database. */
  onResync(fn: () => void): () => void;
  close(): Promise<void>;
}

/** The right of one replica to drive a run (its orchestrator, its agents' records), for a limited time. */
export interface RunLease {
  orgId: OrgId;
  runId: string;
  replicaId: string;
  /** Grows by one each time the run changes hands: a holder that finds a larger one in the table has lost the run. */
  token: number;
  /** ISO time. The lease is dead after it. */
  expiresAt: string;
}

/** The lease rows (the store implements them with one compare-and-set statement each). */
export interface RunLeaseStore {
  /**
   * Takes the run when nobody holds it, or its lease lapsed, or `replicaId` already holds it (then the lease is extended
   * and the token kept). `undefined` when another replica holds it and is alive.
   */
  acquire(q: {
    orgId: OrgId;
    runId: string;
    replicaId: string;
    now: Date;
    ttlMs: number;
  }): Promise<RunLease | undefined>;
  /** Extends every live lease `replicaId` holds. Returns the ones it still holds (a lapsed or taken one is not among them). */
  renew(q: {
    replicaId: string;
    now: Date;
    ttlMs: number;
  }): Promise<{ orgId: OrgId; runId: string; token: number }[]>;
  /** Gives the run up, when `token` is still the lease's. Safe when it is not. */
  release(q: { orgId: OrgId; runId: string; replicaId: string; token: number }): Promise<void>;
  /**
   * This replica is stopping with the run unfinished: the lease is over now, not at its expiry, and the run shows in
   * `lapsed` at once so another replica takes it over. Safe when `token` is no longer the lease's.
   */
  abandon(q: {
    orgId: OrgId;
    runId: string;
    replicaId: string;
    token: number;
    now: Date;
  }): Promise<void>;
  /** The lease of a run, live or lapsed; `undefined` when it has none. */
  get(orgId: OrgId, runId: string): Promise<RunLease | undefined>;
  /** Leases of every organisation that lapsed before `now`: runs whose replica died. Oldest first. */
  lapsed(now: Date, limit: number): Promise<RunLease[]>;
}

export interface ReplicaRecord {
  id: string;
  startedAt: string;
  seenAt: string;
  info: Record<string, unknown>;
}

/** Which replicas are alive: each writes a heartbeat, and one that has not for a while is gone. */
export interface ReplicaDirectory {
  heartbeat(r: { id: string; now: Date; info: Record<string, unknown> }): Promise<void>;
  /** The replicas seen since `since`. */
  live(since: Date): Promise<ReplicaRecord[]>;
  remove(id: string): Promise<void>;
}
