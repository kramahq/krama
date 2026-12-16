/**
 * Sizing the warm pool of one organisation (ADR-0035, M13.6c). Pure: the controller reads the numbers, these decide.
 *
 * A warm sandbox is one started before a run asked for it, so the run starts in the time the runner takes to join instead of
 * the time an image takes to pull. It costs a pod and a share of a node while it waits, so the target follows demand and
 * falls to nothing when the organisation is idle.
 */

export interface PoolPolicy {
  /** How far back run starts are counted. Default 10 minutes. */
  windowMs: number;
  /** How much demand to cover ahead: starts expected in this long are kept warm. Default 3 minutes. */
  leadMs: number;
  /** The most warm sandboxes any organisation gets, whatever it asks or its quota allows. Default 10. */
  platformCap: number;
  /** Demand must stay below the target this long before the pool shrinks. Default 5 minutes. */
  scaleDownAfterMs: number;
}

export const DEFAULT_POOL_POLICY: PoolPolicy = {
  windowMs: 10 * 60_000,
  leadMs: 3 * 60_000,
  platformCap: 10,
  scaleDownAfterMs: 5 * 60_000,
};

/** What caps the target, so the dashboard can say why a pool is not larger. */
export type PoolBound = 'demand' | 'quota' | 'platform' | 'organisation';

export interface WarmPlanInput {
  /** Per-run sandboxes started a minute, over the window (see `startRate`). */
  startsPerMinute: number;
  queuedRuns: number;
  activeRuns: number;
  /** The concurrent-runs limit; `null` is none. */
  concurrentRuns: number | null;
  /** The platform administrator's cap for this organisation; absent: none beyond the platform's. */
  organisationCap?: number | null | undefined;
}

export interface WarmPlan {
  /** What demand alone asks for. */
  wanted: number;
  /** The most the pool may hold now: the smallest of the quota's room, the organisation's cap and the platform's. */
  ceiling: number;
  /** `min(wanted, ceiling)`. */
  desired: number;
  bound: PoolBound;
}

/**
 * What an organisation's pool should hold if it could change at once: the runs waiting, plus the starts expected over the
 * lead time at the rate seen in the window, held to the room the concurrent-runs quota leaves (a warm sandbox beyond the
 * limit could never be claimed), to the organisation's own cap and to the platform's.
 */
export function planWarmTarget(i: WarmPlanInput, p: PoolPolicy = DEFAULT_POOL_POLICY): WarmPlan {
  const wanted = Math.max(
    0,
    i.queuedRuns + Math.ceil((i.startsPerMinute * p.leadMs) / 60_000 - 1e-9),
  );
  const room = i.concurrentRuns === null ? Infinity : Math.max(0, i.concurrentRuns - i.activeRuns);
  const own =
    i.organisationCap === null || i.organisationCap === undefined
      ? Infinity
      : Math.max(0, i.organisationCap);
  const ceiling = Math.max(0, Math.min(room, own, p.platformCap));
  const desired = Math.min(wanted, ceiling);
  let bound: PoolBound = 'demand';
  if (wanted > ceiling)
    bound = ceiling === p.platformCap ? 'platform' : ceiling === own ? 'organisation' : 'quota';
  return { wanted, ceiling, desired, bound };
}

export interface TargetInput {
  /** What the pool is set to now. */
  current: number;
  plan: WarmPlan;
  /** Since when demand has been below `current`; absent when it has not. */
  lowSince: number | undefined;
  now: number;
}

export interface TargetDecision {
  target: number;
  lowSince: number | undefined;
  /** Why the target is what it is (a plain phrase for the dashboard). */
  reason: 'grow' | 'hold' | 'shrink' | 'capped' | 'steady';
}

/**
 * The next target. It grows at once and shrinks only after demand has stayed low for `scaleDownAfterMs`, so a quiet minute
 * between two bursts does not throw away the sandboxes the next burst needs. A cap (the quota, the organisation's, the
 * platform's) applies at once: a pool above its ceiling is wrong, not merely idle.
 */
export function nextTarget(i: TargetInput, p: PoolPolicy = DEFAULT_POOL_POLICY): TargetDecision {
  const { current, plan } = i;
  if (current > plan.ceiling)
    return { target: plan.desired, lowSince: i.lowSince, reason: 'capped' };
  if (plan.desired > current) return { target: plan.desired, lowSince: undefined, reason: 'grow' };
  if (plan.desired === current) return { target: current, lowSince: undefined, reason: 'steady' };
  const since = i.lowSince ?? i.now;
  if (i.now - since >= p.scaleDownAfterMs)
    return { target: plan.desired, lowSince: undefined, reason: 'shrink' };
  return { target: current, lowSince: since, reason: 'hold' };
}

/**
 * Sandboxes started a minute, from samples of the running total (oldest first): the rise across the samples inside the
 * window, over the time they span, which is at least a minute so two samples close together cannot give a wild rate. No
 * history (one sample) is no starts: a new leader sizes up only as it watches.
 */
export function startRate(
  samples: readonly { at: number; total: number }[],
  now: number,
  windowMs: number,
): number {
  const inside = samples.filter((s) => now - s.at <= windowMs);
  if (inside.length < 2) return 0;
  const first = inside[0]!;
  const last = inside[inside.length - 1]!;
  // A total that went down was reset (a new database): what is there now was all started since.
  const starts = last.total >= first.total ? last.total - first.total : last.total;
  return starts / Math.max((last.at - first.at) / 60_000, 1);
}
