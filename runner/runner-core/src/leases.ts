import { systemClock, type Clock } from '@kramahq/runner-link';

/** What the control plane said of one run's lease (`lease.renew`). */
export interface LeaseAnswer {
  runId: string;
  state: 'held' | 'released';
  ttlMs?: number | undefined;
}

export interface LeaseKeeperOptions {
  clock?: Clock;
  /** Asks the control plane about these runs. Rejects when it cannot be reached; `deadlineMs` bounds the wait. */
  renew: (runIds: string[], deadlineMs: number) => Promise<LeaseAnswer[]>;
  /** The control plane says the run is no longer this runner's: stop its agents. */
  release: (runId: string) => Promise<void>;
  /** Whether this runner still has agents for the run. A run with none needs no lease. */
  hasAgents: (runId: string) => boolean;
  /** A run's lease changed state. */
  onChange?: (e: { runId: string; state: 'renewed' | 'lapsed' | 'released' }) => void;
  onError?: (e: unknown, where: string) => void;
}

interface Lease {
  ttlMs: number;
  /** On this runner's clock, counted from when the grant arrived (the two clocks need not agree). */
  expiresAt: number;
  lapsed: boolean;
}

/**
 * The runner's end of the leases of its runs (PROTOCOL.md section 7). A spawn grants a lease; the runner renews every
 * third of the time it was given. A lease that was not renewed in time has **lapsed**: the agents keep their state, but
 * the runner refuses new A2A streams for the run (`lease_lapsed`) and keeps trying to renew. The control plane decides on
 * the next answer: `held` ends the fence, `released` means the run is no longer this runner's and its agents stop.
 * Time is read from the injected clock only, so a test moves it by hand and a machine that slept finds out at once.
 */
export class LeaseKeeper {
  private readonly clock: Clock;
  private readonly leases = new Map<string, Lease>();
  private timer: unknown;
  private busy: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly o: LeaseKeeperOptions) {
    this.clock = o.clock ?? systemClock;
  }

  /** A spawn granted the run a lease of `ttlMs`. Another spawn of the same run extends it. */
  grant(runId: string, ttlMs: number): void {
    if (this.closed) return;
    const had = this.leases.get(runId);
    this.leases.set(runId, {
      ttlMs: Math.max(had?.ttlMs ?? 0, ttlMs),
      expiresAt: this.clock.now() + ttlMs,
      lapsed: false,
    });
    this.arm();
  }

  /** The run has no lease to keep any more (its agents are gone). */
  forget(runId: string): void {
    this.leases.delete(runId);
  }

  /** Whether the run's lease has run out. A run this runner holds no lease for is not fenced. */
  lapsed(runId: string): boolean {
    const l = this.leases.get(runId);
    if (!l) return false;
    if (!l.lapsed && this.clock.now() >= l.expiresAt) this.markLapsed(runId, l);
    return l.lapsed;
  }

  /** Renews now (after a reconnect, or when the machine wakes). Resolves when the answer has been applied. */
  renewNow(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.busy ??= this.renewAll().finally(() => {
      this.busy = undefined;
    });
    return this.busy;
  }

  close(): void {
    this.closed = true;
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    this.leases.clear();
  }

  // ---- renewal ---------------------------------------------------------------

  private interval(): number {
    let shortest = Infinity;
    for (const l of this.leases.values()) shortest = Math.min(shortest, l.ttlMs);
    return Math.max(1, Math.floor(shortest / 3));
  }

  private arm(): void {
    if (this.timer !== undefined || this.closed || this.leases.size === 0) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      void this.renewNow().finally(() => this.arm());
    }, this.interval());
  }

  private async renewAll(): Promise<void> {
    for (const runId of [...this.leases.keys()])
      if (!this.o.hasAgents(runId)) this.leases.delete(runId);
    const runIds = [...this.leases.keys()];
    if (!runIds.length) return;
    let answers: LeaseAnswer[];
    try {
      answers = await this.o.renew(runIds, this.interval());
    } catch (e) {
      // Not reachable now: the leases run down, and may lapse, until a renewal gets through.
      for (const runId of runIds) this.lapsed(runId);
      this.o.onError?.(e, 'lease renewal');
      return;
    }
    for (const a of answers) {
      const l = this.leases.get(a.runId);
      if (!l || this.closed) continue;
      if (a.state === 'held') {
        l.ttlMs = a.ttlMs ?? l.ttlMs;
        l.expiresAt = this.clock.now() + l.ttlMs;
        l.lapsed = false;
        this.o.onChange?.({ runId: a.runId, state: 'renewed' });
      } else {
        this.leases.delete(a.runId);
        this.o.onChange?.({ runId: a.runId, state: 'released' });
        try {
          await this.o.release(a.runId);
        } catch (e) {
          this.o.onError?.(e, 'lease release');
        }
      }
    }
  }

  private markLapsed(runId: string, l: Lease): void {
    l.lapsed = true;
    this.o.onChange?.({ runId, state: 'lapsed' });
  }
}
