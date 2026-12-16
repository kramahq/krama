import type { LeaderElection } from './replicas/leader.js';
import {
  DEFAULT_POOL_POLICY,
  nextTarget,
  planWarmTarget,
  startRate,
  type PoolBound,
  type PoolPolicy,
  type TargetDecision,
} from '../domain/sandbox-pool.js';
import type {
  DemandSource,
  PoolDemand,
  PoolObservation,
  SandboxPools,
} from '../ports/sandbox-pool.js';

export interface PoolControllerOptions {
  pools: SandboxPools;
  demand: DemandSource;
  election: Pick<LeaderElection, 'campaign' | 'isLeader'>;
  policy?: Partial<PoolPolicy>;
  clock?: () => Date;
  /** How often `start` reconciles. Default 15 s; 0: no timer (tests call `reconcile`). */
  everyMs?: number;
  /** The most organisations whose pools are changed in one round. Default 50 (the rest are done next round). */
  maxChanges?: number;
  onError?: (e: unknown, where: string) => void;
}

/** What one organisation's pool looked like at the last round: the dashboard and the metrics read it. */
export interface PoolState {
  orgId: string;
  warmSupported: boolean;
  warm: number;
  warmTarget: number;
  active: number;
  pending: number;
  queuedRuns: number;
  /** What demand alone asked for, and what held it back. */
  wanted: number;
  bound: PoolBound;
  reason: TargetDecision['reason'];
  tier: 'run' | 'dense';
  dense?: PoolObservation['dense'];
  /** ISO time of the round that saw this. */
  at: string;
}

interface Memory {
  samples: { at: number; total: number }[];
  lowSince: number | undefined;
}

/**
 * Keeps each organisation's warm pool the size its demand and its quota call for (ADR-0035, M13.6c). Several replicas run
 * one of these, and only the one that holds the leader lease reconciles; the others idle until it is gone. A round is
 * idempotent: it reads what exists, works out what each pool should be, and changes only a pool whose target differs, so a
 * round repeated, or run twice by a leader that changed hands, does no harm. What the controller keeps in memory (the
 * samples that give the start rate, the time demand fell) is soft state: a new leader begins with none, which makes it
 * slow to shrink a pool, never quick.
 */
export class PoolController {
  private readonly memory = new Map<string, Memory>();
  private readonly states = new Map<string, PoolState>();
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<PoolState[]> | undefined;
  private readonly policy: PoolPolicy;

  constructor(private readonly o: PoolControllerOptions) {
    this.policy = { ...DEFAULT_POOL_POLICY, ...(o.policy ?? {}) };
  }

  private now(): number {
    return (this.o.clock?.() ?? new Date()).getTime();
  }

  start(): void {
    const every = this.o.everyMs ?? 15_000;
    if (every <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      void this.reconcile().catch((e) => this.o.onError?.(e, 'pool-controller'));
    }, every);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  /** The state of every pool as the last round saw it, for the dashboard and the metrics. */
  snapshot(): PoolState[] {
    return [...this.states.values()].sort((a, b) => a.orgId.localeCompare(b.orgId));
  }

  stateOf(orgId: string): PoolState | undefined {
    return this.states.get(orgId);
  }

  /** One round. A replica that does not lead does nothing and returns what it last saw (or nothing). */
  reconcile(): Promise<PoolState[]> {
    return (this.running ??= this.round().finally(() => (this.running = undefined)));
  }

  private async round(): Promise<PoolState[]> {
    const { election, pools, demand } = this.o;
    if (!(await election.campaign())) {
      // Not the leader: soft state is dropped so a later turn starts clean rather than from a stale rate.
      this.memory.clear();
      return [];
    }
    const seen = await pools.observe();
    const live = new Set(seen.map((s) => s.orgId));
    for (const orgId of [...this.memory.keys()]) if (!live.has(orgId)) this.memory.delete(orgId);
    for (const orgId of [...this.states.keys()]) if (!live.has(orgId)) this.states.delete(orgId);
    const out: PoolState[] = [];
    let changed = 0;
    for (const obs of seen) {
      try {
        const d = await demand.demandOf(obs.orgId);
        if (!d) continue;
        const state = await this.reconcileOne(obs, d, changed < (this.o.maxChanges ?? 50));
        if (state.changed) changed++;
        out.push(state.state);
        this.states.set(obs.orgId, state.state);
      } catch (e) {
        this.o.onError?.(e, `pool-controller:${obs.orgId}`);
      }
    }
    return out;
  }

  private async reconcileOne(
    obs: PoolObservation,
    d: PoolDemand,
    mayChange: boolean,
  ): Promise<{ state: PoolState; changed: boolean }> {
    const now = this.now();
    const mem = this.memory.get(obs.orgId) ?? { samples: [], lowSince: undefined };
    this.memory.set(obs.orgId, mem);
    mem.samples.push({ at: now, total: d.startsTotal });
    // Keep one sample older than the window, so the oldest in it has a neighbour to measure against.
    while (mem.samples.length > 2 && now - mem.samples[1]!.at > this.policy.windowMs)
      mem.samples.shift();
    const startsPerMinute = startRate(mem.samples, now, this.policy.windowMs);
    const plan = planWarmTarget(
      {
        startsPerMinute,
        queuedRuns: d.queuedRuns,
        activeRuns: d.activeRuns,
        concurrentRuns: d.concurrentRuns,
        organisationCap: d.warmCap,
      },
      this.policy,
    );
    let decision: TargetDecision = {
      target: obs.warmTarget,
      lowSince: mem.lowSince,
      reason: 'steady',
    };
    let changed = false;
    if (obs.warmSupported) {
      decision = nextTarget(
        { current: obs.warmTarget, plan, lowSince: mem.lowSince, now },
        this.policy,
      );
      mem.lowSince = decision.lowSince;
      // A pool above its ceiling is always corrected; growth and shrinking wait their turn when many are changing.
      if (decision.target !== obs.warmTarget && (mayChange || decision.reason === 'capped')) {
        if (!this.o.election.isLeader()) throw new Error('Stopped leading before the change');
        await this.o.pools.resizeWarmPool(obs.orgId, decision.target);
        changed = true;
      }
    }
    return {
      changed,
      state: {
        orgId: obs.orgId,
        warmSupported: obs.warmSupported,
        warm: obs.warm,
        warmTarget: changed ? decision.target : obs.warmTarget,
        active: obs.active,
        pending: obs.pending,
        queuedRuns: d.queuedRuns,
        wanted: plan.wanted,
        bound: plan.bound,
        reason: decision.reason,
        tier: d.tier,
        ...(obs.dense ? { dense: obs.dense } : {}),
        at: new Date(now).toISOString(),
      },
    };
  }
}
