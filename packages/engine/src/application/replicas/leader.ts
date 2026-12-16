import type { LeaderLease, LeaderLeaseStore } from '../../ports/leader.js';

export interface LeaderElectionOptions {
  store: LeaderLeaseStore;
  /** What the work is called: one lease per name. */
  name: string;
  replicaId: string;
  clock?: () => Date;
  /** How long the lease lasts without a renewal. Default 30 s. */
  ttlMs?: number;
  onError?: (e: unknown, where: string) => void;
}

/**
 * Whether this replica may do a piece of work that one replica does at a time. `campaign` takes or renews the lease and says
 * whether it is held; `isLeader` answers from the last campaign and the lease's own expiry, with no round trip, and is false
 * the moment the lease could have lapsed: a replica that stalls stops believing it leads before another can take over.
 * The expiry is counted from when the request was sent, so a slow answer never extends it.
 */
export class LeaderElection {
  private lease: LeaderLease | undefined;
  private validUntil = 0;
  private readonly clock: () => Date;
  private readonly ttl: number;

  constructor(private readonly o: LeaderElectionOptions) {
    this.clock = o.clock ?? (() => new Date());
    this.ttl = o.ttlMs ?? 30_000;
  }

  get name(): string {
    return this.o.name;
  }

  /** The longest a lease lasts without a renewal; campaign more often than this. */
  get ttlMs(): number {
    return this.ttl;
  }

  isLeader(): boolean {
    return this.lease !== undefined && this.clock().getTime() < this.validUntil;
  }

  /** The fencing token while leading: it only grows, so a stale leader's writes can be told apart. */
  token(): number | undefined {
    return this.isLeader() ? this.lease?.token : undefined;
  }

  async campaign(): Promise<boolean> {
    const sent = this.clock();
    try {
      const got = await this.o.store.acquire({
        name: this.o.name,
        replicaId: this.o.replicaId,
        now: sent,
        ttlMs: this.ttl,
      });
      if (got) {
        this.lease = got;
        this.validUntil = sent.getTime() + this.ttl;
      } else {
        this.lease = undefined;
        this.validUntil = 0;
      }
    } catch (e) {
      // The database is away: the lease may still be ours until it runs out, and no longer.
      this.o.onError?.(e, 'leader-campaign');
    }
    return this.isLeader();
  }

  /** Gives the lease up (a clean stop), so another replica leads at once instead of after the lease runs out. */
  async resign(): Promise<void> {
    const lease = this.lease;
    this.lease = undefined;
    this.validUntil = 0;
    if (!lease) return;
    await this.o.store
      .release({ name: this.o.name, replicaId: this.o.replicaId, token: lease.token })
      .catch((e) => this.o.onError?.(e, 'leader-resign'));
  }
}
