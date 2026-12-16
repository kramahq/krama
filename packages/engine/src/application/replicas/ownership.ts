import type { OrgId } from '@kramahq/contract';
import type { RunLease, RunLeaseStore } from '../../ports/replicas.js';

export interface RunOwnershipOptions {
  store: RunLeaseStore;
  replicaId: string;
  clock?: () => Date;
  /** How long a lease lasts without a renewal. Default 30 s. */
  ttlMs?: number;
  /** How often held leases are renewed. Default a third of the ttl; 0 turns the timer off (call `renewNow`). */
  renewEveryMs?: number;
  /** A lease this replica held was lost (it lapsed, or another replica took the run): stop driving the run, write nothing more. */
  onLost?: (runId: string, orgId: OrgId) => void;
  onError?: (e: unknown, where: string) => void;
}

/** The answer to a request to drive a run. */
export type Acquired = { mine: true; token: number } | { mine: false; holder: string | undefined };

/**
 * The right to drive runs, for one replica. A run is driven by one replica at a time: it takes the run's lease before it
 * starts an orchestrator, renews every lease it holds with one statement, and gives it back when the drive ends. If it
 * cannot renew (it was too slow, or the database was away) it treats the run as lost and stops at once; the replica that
 * takes the run over recovers it as after a crash (ADR-0030). The token only grows, so a replica that was paused and comes
 * back can tell it no longer holds the run.
 */
export class RunOwnership {
  private readonly held = new Map<string, { orgId: OrgId; token: number }>();
  private timer: NodeJS.Timeout | undefined;
  private readonly clock: () => Date;
  private readonly ttl: number;

  constructor(private readonly o: RunOwnershipOptions) {
    this.clock = o.clock ?? (() => new Date());
    this.ttl = o.ttlMs ?? 30_000;
  }

  get replicaId(): string {
    return this.o.replicaId;
  }

  get ttlMs(): number {
    return this.ttl;
  }

  start(): void {
    const every = this.o.renewEveryMs ?? Math.floor(this.ttl / 3);
    if (every <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      void this.renewNow().catch((e) => this.o.onError?.(e, 'lease-renew'));
    }, every);
    this.timer.unref();
  }

  /**
   * Stops renewing and abandons every lease still held (a graceful stop with runs unfinished): they show as lapsed at once,
   * so another replica takes them over without waiting for the lease to run out.
   */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    const now = this.clock();
    for (const [runId, h] of [...this.held]) {
      this.held.delete(runId);
      await this.o.store
        .abandon({ orgId: h.orgId, runId, replicaId: this.o.replicaId, token: h.token, now })
        .catch((e) => this.o.onError?.(e, 'lease-abandon'));
    }
  }

  /** Takes the run, or says who has it. Asking again for a run this replica holds extends the lease. */
  async acquire(orgId: OrgId, runId: string): Promise<Acquired> {
    const lease = await this.o.store.acquire({
      orgId,
      runId,
      replicaId: this.o.replicaId,
      now: this.clock(),
      ttlMs: this.ttl,
    });
    if (lease) {
      this.held.set(runId, { orgId, token: lease.token });
      return { mine: true, token: lease.token };
    }
    return { mine: false, holder: (await this.o.store.get(orgId, runId))?.replicaId };
  }

  /** Gives the run up. Safe when it is not held. */
  async release(runId: string): Promise<void> {
    const h = this.held.get(runId);
    if (!h) return;
    this.held.delete(runId);
    await this.o.store.release({
      orgId: h.orgId,
      runId,
      replicaId: this.o.replicaId,
      token: h.token,
    });
  }

  /** Whether this replica believes it holds the run (it may have lost it since the last renewal). */
  holds(runId: string): boolean {
    return this.held.has(runId);
  }

  /** The fencing token of a run this replica holds. */
  tokenOf(runId: string): number | undefined {
    return this.held.get(runId)?.token;
  }

  heldRuns(): string[] {
    return [...this.held.keys()];
  }

  /** The lease of a run, held by anyone; `undefined` when it has none. */
  lease(orgId: OrgId, runId: string): Promise<RunLease | undefined> {
    return this.o.store.get(orgId, runId);
  }

  /** The live holder of a run, when it is not this replica. */
  async holderOf(
    orgId: OrgId,
    runId: string,
    live: (replicaId: string) => boolean,
  ): Promise<string | undefined> {
    const l = await this.o.store.get(orgId, runId);
    if (!l || l.replicaId === this.o.replicaId) return undefined;
    return l.expiresAt > this.clock().toISOString() && live(l.replicaId) ? l.replicaId : undefined;
  }

  /** Leases that lapsed: runs whose replica is gone. */
  lapsed(limit = 50): Promise<RunLease[]> {
    return this.o.store.lapsed(this.clock(), limit);
  }

  /** Renews every held lease. A run whose lease was not renewed is lost: forgotten here and reported to `onLost`. */
  async renewNow(): Promise<string[]> {
    if (this.held.size === 0) return [];
    // Only what was held when the statement began: a run taken meanwhile was extended by its own acquire.
    const before = new Map(this.held);
    const kept = await this.o.store.renew({
      replicaId: this.o.replicaId,
      now: this.clock(),
      ttlMs: this.ttl,
    });
    const alive = new Map(kept.map((k) => [k.runId, k.token]));
    const lost: string[] = [];
    for (const [runId, h] of before) {
      if (alive.get(runId) === h.token) continue;
      if (this.held.get(runId)?.token !== h.token) continue; // released or taken again meanwhile
      this.held.delete(runId);
      lost.push(runId);
      try {
        this.o.onLost?.(runId, h.orgId);
      } catch (e) {
        this.o.onError?.(e, 'lease-lost');
      }
    }
    return lost;
  }
}
