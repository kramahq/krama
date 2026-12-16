import type { RunnerLease, RunnerProvisioner, RunnerRequest } from '@kramahq/engine';

export interface HostedRunnersOptions {
  provisioner: RunnerProvisioner;
  orgId: string;
  /** Whether the agent about to be placed (`agentKey`, when known) runs hosted: placement decided it (ADR-0035). */
  isHosted: (runId: string, agentKey?: string) => Promise<boolean>;
  /** Whether a run is over, so its sandbox can be removed. */
  isRunOver: (runId: string) => Promise<boolean>;
  /** What each sandbox may use, unless a run's pack says otherwise. */
  request?: Pick<RunnerRequest, 'resources' | 'labels'>;
  /** How often the sandboxes of finished runs are looked for. Default 15 s; 0 turns the timer off (call `sweep`). */
  sweepEveryMs?: number;
  onError?: (e: unknown, where: string) => void;
}

/**
 * Gives each hosted run a sandbox of its own, once, when its first agent is placed, and removes it when the run is over
 * (or the server stops). The runner it creates joins the hub scoped to the run, so the runtime's default placement finds
 * it without being told.
 */
export class HostedRunners {
  private readonly leases = new Map<string, Promise<RunnerLease>>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly o: HostedRunnersOptions) {}

  /** The provisioner's recovery of orphans, then the timer that removes sandboxes of finished runs. */
  async start(): Promise<void> {
    try {
      await this.o.provisioner.recover?.();
    } catch (e) {
      // A daemon that is down at start must not stop the server: the first hosted run reports it.
      this.o.onError?.(e, 'provisioner-recover');
    }
    const every = this.o.sweepEveryMs ?? 15_000;
    if (every > 0) {
      this.timer = setInterval(() => void this.sweep(), every);
      this.timer.unref();
    }
  }

  /** Makes sure the run has its sandbox when the agent being placed is hosted. Called before an agent is placed. */
  async ensure(runId: string, agentKey?: string): Promise<void> {
    if (!(await this.o.isHosted(runId, agentKey))) return;
    await this.acquire(runId);
  }

  /**
   * Gives the run a sandbox, whatever placement says of the agent at hand: a run that was hibernated had one, and gets
   * one back before any agent of it is placed. One that is already there is kept.
   */
  async acquire(runId: string): Promise<void> {
    let lease = this.leases.get(runId);
    if (!lease) {
      lease = this.o.provisioner.acquire({
        orgId: this.o.orgId,
        runId,
        ...(this.o.request ?? {}),
      });
      this.leases.set(runId, lease);
      // A failed attempt is not remembered: the next agent of the run tries again.
      lease.catch(() => this.leases.delete(runId));
    }
    await lease;
  }

  async leaseOf(runId: string): Promise<RunnerLease | undefined> {
    return this.leases.get(runId)?.catch(() => undefined);
  }

  async release(runId: string, reason = 'run over'): Promise<void> {
    const pending = this.leases.get(runId);
    if (!pending) return;
    this.leases.delete(runId);
    const lease = await pending.catch(() => undefined);
    if (lease) await this.o.provisioner.release(lease, reason);
  }

  /** Releases the sandboxes of runs that are over. */
  async sweep(): Promise<string[]> {
    const released: string[] = [];
    for (const runId of [...this.leases.keys()]) {
      try {
        if (await this.o.isRunOver(runId)) {
          await this.release(runId);
          released.push(runId);
        }
      } catch (e) {
        this.o.onError?.(e, 'hosted-sweep');
      }
    }
    return released;
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const runId of [...this.leases.keys()])
      await this.release(runId, 'server stopping').catch((e: unknown) =>
        this.o.onError?.(e, 'hosted-close'),
      );
  }
}
