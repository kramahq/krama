import type { RunnerLease, RunnerProvisioner, RunnerRequest, SandboxTier } from '@kramahq/engine';

/** What happened when a run was given its sandbox: the pool controller's demand and the metrics read it. */
export interface SandboxStart {
  orgId: string;
  runId: string;
  /** What the organisation's policy asked for. */
  requested: SandboxTier;
  /** What the run got: a dense request may be answered with a sandbox of the run's own when the tier is full. */
  granted: SandboxTier;
  /** The sandbox was claimed from a warm pool. */
  warm: boolean;
  /** From asking to a connected runner. */
  ms: number;
}

export interface HostedRunnersOptions {
  provisioner: RunnerProvisioner;
  /** The organisation of a run whose own is not named: the built-in one. */
  orgId: string;
  /** The sandbox class an organisation's policy chose (default `run`). Read each time a run is given a sandbox. */
  tierOf?: (orgId: string) => Promise<SandboxTier> | SandboxTier;
  /** Told when a run got its sandbox, and when asking failed (`failed`), for the metrics and the pool controller's demand. */
  onStart?: (e: SandboxStart) => void;
  onStartFailed?: (e: { orgId: string; runId: string; requested: SandboxTier; ms: number }) => void;
  /**
   * A sandbox shared with the organisation's other runs (the dense tier) is not removed when one run ends: first the runner is
   * told to stop that run's agents and clean its workspace, and then the run's place is given back.
   */
  releaseShared?: (lease: RunnerLease, reason: string) => Promise<void>;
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

  /** What makes the sandboxes: the pool controller asks it for the counts it sizes pools from, when it can say them. */
  get provisioner(): RunnerProvisioner {
    return this.o.provisioner;
  }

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
  async ensure(runId: string, agentKey?: string, orgId?: string): Promise<void> {
    if (!(await this.o.isHosted(runId, agentKey))) return;
    await this.acquire(runId, orgId);
  }

  /**
   * Gives the run a sandbox, whatever placement says of the agent at hand: a run that was hibernated had one, and gets
   * one back before any agent of it is placed. One that is already there is kept.
   */
  async acquire(runId: string, orgId: string = this.o.orgId): Promise<void> {
    let lease = this.leases.get(runId);
    if (!lease) {
      lease = this.begin(runId, orgId);
      this.leases.set(runId, lease);
      // A failed attempt is not remembered: the next agent of the run tries again.
      lease.catch(() => this.leases.delete(runId));
    }
    await lease;
  }

  private async begin(runId: string, orgId: string): Promise<RunnerLease> {
    const began = Date.now();
    const requested = (await this.o.tierOf?.(orgId)) ?? 'run';
    try {
      const lease = await this.o.provisioner.acquire({
        orgId,
        runId,
        ...(this.o.request ?? {}),
        ...(requested === 'dense' ? { tier: requested } : {}),
      });
      this.o.onStart?.({
        orgId,
        runId,
        requested,
        granted: lease.tier ?? 'run',
        warm: lease.warm === true,
        ms: Date.now() - began,
      });
      return lease;
    } catch (e) {
      this.o.onStartFailed?.({ orgId, runId, requested, ms: Date.now() - began });
      throw e;
    }
  }

  async leaseOf(runId: string): Promise<RunnerLease | undefined> {
    return this.leases.get(runId)?.catch(() => undefined);
  }

  async release(runId: string, reason = 'run over'): Promise<void> {
    const pending = this.leases.get(runId);
    if (!pending) return;
    this.leases.delete(runId);
    const lease = await pending.catch(() => undefined);
    if (!lease) return;
    // The runs of a shared sandbox end one at a time: the runner stops this run's agents and cleans its workspace first.
    if (lease.tier === 'dense')
      await this.o
        .releaseShared?.(lease, reason)
        .catch((e: unknown) => this.o.onError?.(e, 'hosted-release-shared'));
    await this.o.provisioner.release(lease, reason);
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
