import { describe, expect, it } from 'vitest';
import {
  DEFAULT_POOL_POLICY,
  LeaderElection,
  PoolController,
  nextTarget,
  placeInDense,
  planWarmTarget,
  startRate,
  tierFor,
  type DemandSource,
  type PoolDemand,
  type PoolObservation,
  type SandboxPools,
} from '../src/index.js';
import { MemoryLeaderLeaseStore, leaderLeaseStoreContract } from '../src/testing/index.js';

const h = { describe, it, expect } as never;
leaderLeaseStoreContract(h, () => new MemoryLeaderLeaseStore());

const MIN = 60_000;

describe('planWarmTarget', () => {
  it('keeps warm what the recent start rate and the queue call for', () => {
    // 1 start a minute; 3 minutes of lead = 3 warm, and 2 runs are waiting.
    const plan = planWarmTarget({
      startsPerMinute: 1,
      queuedRuns: 2,
      activeRuns: 1,
      concurrentRuns: null,
    });
    expect(plan).toMatchObject({ wanted: 5, desired: 5, bound: 'demand' });
  });

  it('is held to the room the quota leaves, the organisation cap and the platform cap', () => {
    const base = { startsPerMinute: 100, queuedRuns: 0, activeRuns: 3 };
    expect(planWarmTarget({ ...base, concurrentRuns: 5 })).toMatchObject({
      desired: 2,
      bound: 'quota',
    });
    expect(planWarmTarget({ ...base, concurrentRuns: 50, organisationCap: 4 })).toMatchObject({
      desired: 4,
      bound: 'organisation',
    });
    expect(planWarmTarget({ ...base, concurrentRuns: null })).toMatchObject({
      desired: DEFAULT_POOL_POLICY.platformCap,
      bound: 'platform',
    });
    // An organisation at its limit gets none: a warm sandbox could never be claimed.
    expect(planWarmTarget({ ...base, activeRuns: 5, concurrentRuns: 5 }).desired).toBe(0);
  });

  it('counts starts from samples of a running total, and reads a reset as new starts', () => {
    const s = [
      { at: 0, total: 100 },
      { at: 5 * MIN, total: 104 },
      { at: 9 * MIN, total: 110 },
    ];
    expect(startRate(s, 9 * MIN, 10 * MIN)).toBeCloseTo(10 / 9);
    expect(startRate(s.slice(0, 1), 9 * MIN, 10 * MIN)).toBe(0);
    // Two samples seconds apart do not make a wild rate: the span counts as a minute at least.
    expect(
      startRate(
        [
          { at: 0, total: 0 },
          { at: 5000, total: 3 },
        ],
        5000,
        10 * MIN,
      ),
    ).toBe(3);
    expect(
      startRate(
        [
          { at: 0, total: 50 },
          { at: MIN, total: 3 },
        ],
        MIN,
        10 * MIN,
      ),
    ).toBe(3);
  });
});

describe('nextTarget', () => {
  const plan = (desired: number, ceiling = 10) => ({
    wanted: desired,
    ceiling,
    desired,
    bound: 'demand' as const,
  });

  it('grows at once, shrinks only after demand stayed low, and applies a cap at once', () => {
    expect(nextTarget({ current: 1, plan: plan(4), lowSince: undefined, now: 0 })).toMatchObject({
      target: 4,
      reason: 'grow',
    });
    const first = nextTarget({ current: 4, plan: plan(1), lowSince: undefined, now: 0 });
    expect(first).toMatchObject({ target: 4, reason: 'hold', lowSince: 0 });
    const early = nextTarget({ current: 4, plan: plan(1), lowSince: 0, now: 4 * MIN });
    expect(early.target).toBe(4);
    const late = nextTarget({ current: 4, plan: plan(1), lowSince: 0, now: 5 * MIN });
    expect(late).toMatchObject({ target: 1, reason: 'shrink', lowSince: undefined });
    // A burst between resets the clock.
    expect(nextTarget({ current: 4, plan: plan(4), lowSince: 0, now: 4 * MIN }).lowSince).toBe(
      undefined,
    );
    // Over the ceiling (the quota was lowered): corrected now.
    expect(nextTarget({ current: 6, plan: plan(2, 2), lowSince: undefined, now: 0 })).toMatchObject(
      { target: 2, reason: 'capped' },
    );
  });
});

/** A cluster of two organisations that remembers what the controller set. */
class FakePools implements SandboxPools {
  readonly resizes: { orgId: string; size: number }[] = [];
  constructor(readonly orgs: Map<string, PoolObservation>) {}
  async observe() {
    return [...this.orgs.values()].map((o) => ({ ...o }));
  }
  async resizeWarmPool(orgId: string, size: number) {
    this.resizes.push({ orgId, size });
    const o = this.orgs.get(orgId)!;
    o.warmTarget = size;
    o.warm = size;
  }
}

const obs = (orgId: string, over: Partial<PoolObservation> = {}): PoolObservation => ({
  orgId,
  warmSupported: true,
  warm: 0,
  warmTarget: 0,
  active: 0,
  pending: 0,
  ...over,
});

function rig(replicas: string[] = ['a']) {
  let now = Date.parse('2026-12-16T10:00:00Z');
  const clock = () => new Date(now);
  const store = new MemoryLeaderLeaseStore();
  const pools = new FakePools(
    new Map([
      ['org_a', obs('org_a')],
      ['org_b', obs('org_b')],
    ]),
  );
  const demand = new Map<string, PoolDemand>([
    ['org_a', { startsTotal: 0, queuedRuns: 0, activeRuns: 0, concurrentRuns: 10, tier: 'run' }],
    ['org_b', { startsTotal: 0, queuedRuns: 0, activeRuns: 0, concurrentRuns: 2, tier: 'run' }],
  ]);
  const source: DemandSource = { demandOf: async (id) => demand.get(id) };
  const controllers = replicas.map(
    (id) =>
      new PoolController({
        pools,
        demand: source,
        election: new LeaderElection({ store, name: 'pools', replicaId: id, clock, ttlMs: 30_000 }),
        clock,
        everyMs: 0,
      }),
  );
  return {
    pools,
    demand,
    controllers,
    advance: (ms: number) => (now += ms),
  };
}

describe('PoolController', () => {
  it('sizes each pool from demand and quota, and does nothing when asked again', async () => {
    const r = rig();
    const [c] = r.controllers;
    await c!.reconcile();
    // 12 starts over 4 minutes: 3 a minute, 9 warm wanted; quota of 10 less 2 active leaves 8; platform cap 10.
    r.advance(4 * MIN);
    r.demand.get('org_a')!.startsTotal = 12;
    r.demand.get('org_a')!.activeRuns = 2;
    // org_b is held to its own quota: 2 allowed, 1 active, so one warm at most.
    r.demand.get('org_b')!.startsTotal = 12;
    r.demand.get('org_b')!.activeRuns = 1;
    await c!.reconcile();
    expect(r.pools.resizes).toEqual([
      { orgId: 'org_a', size: 8 },
      { orgId: 'org_b', size: 1 },
    ]);
    expect(c!.stateOf('org_b')).toMatchObject({ bound: 'quota', warmTarget: 1 });
    // The same demand again changes nothing: a round is idempotent.
    await c!.reconcile();
    expect(r.pools.resizes).toHaveLength(2);
  });

  it('scales down when idle, but only after the hold, and to nothing', async () => {
    const r = rig();
    const [c] = r.controllers;
    r.pools.orgs.get('org_a')!.warmTarget = 6;
    r.pools.orgs.get('org_a')!.warm = 6;
    await c!.reconcile();
    r.advance(4 * MIN);
    await c!.reconcile();
    expect(r.pools.resizes).toEqual([]);
    r.advance(2 * MIN);
    await c!.reconcile();
    expect(r.pools.resizes).toEqual([{ orgId: 'org_a', size: 0 }]);
  });

  it('corrects a pool above its quota at once', async () => {
    const r = rig();
    const [c] = r.controllers;
    r.pools.orgs.get('org_b')!.warmTarget = 5;
    r.demand.get('org_b')!.activeRuns = 1;
    r.demand.get('org_b')!.queuedRuns = 3;
    await c!.reconcile();
    expect(r.pools.resizes).toEqual([{ orgId: 'org_b', size: 1 }]);
  });

  it('is reconciled by one replica at a time, and by the next when the leader goes', async () => {
    const r = rig(['a', 'b']);
    const [a, b] = r.controllers;
    r.demand.get('org_a')!.startsTotal = 0;
    await a!.reconcile();
    r.advance(MIN);
    r.demand.get('org_a')!.startsTotal = 10;
    // Both ask in the same moment: only the leader acts.
    await Promise.all([a!.reconcile(), b!.reconcile()]);
    expect(r.pools.resizes.filter((x) => x.orgId === 'org_a')).toHaveLength(1);
    expect(await b!.reconcile()).toEqual([]);
    // The leader stops renewing: after the lease the other takes over, and leaves the pool as it is.
    r.advance(31_000);
    await b!.reconcile();
    expect(b!.snapshot().length).toBeGreaterThan(0);
    expect(a!.snapshot().length).toBeGreaterThan(0); // soft state of the old leader is its own
    expect(r.pools.resizes.filter((x) => x.orgId === 'org_a')).toHaveLength(1);
  });

  it('leaves a pool alone when the adapter keeps no warm sandboxes, and still reports it', async () => {
    const r = rig();
    r.pools.orgs.set('org_a', obs('org_a', { warmSupported: false, active: 3, pending: 1 }));
    r.demand.get('org_a')!.queuedRuns = 4;
    await r.controllers[0]!.reconcile();
    expect(r.pools.resizes).toEqual([]);
    expect(r.controllers[0]!.stateOf('org_a')).toMatchObject({
      active: 3,
      pending: 1,
      queuedRuns: 4,
    });
  });
});

describe('the dense tier policy', () => {
  const platform = { enabled: true, runsPerPod: 3, maxPods: 2, orgs: ['org_a'] } as const;

  it('is chosen only by an organisation the platform allows, and is off by default', () => {
    expect(tierFor('org_a', { tier: 'dense' }, platform)).toBe('dense');
    expect(tierFor('org_b', { tier: 'dense' }, platform)).toBe('run');
    expect(tierFor('org_a', undefined, platform)).toBe('run');
    expect(tierFor('org_a', { tier: 'dense' }, { ...platform, enabled: false })).toBe('run');
    expect(tierFor('org_a', { tier: 'dense' }, undefined)).toBe('run');
  });

  it('fills a pod before starting another, waits for one that is starting, and falls back when full', () => {
    const pod = (
      index: number,
      runs: number,
      state: 'ready' | 'starting' | 'draining' = 'ready',
    ) => ({
      name: `p${index}`,
      index,
      runs,
      state,
    });
    expect(placeInDense([], platform)).toEqual({ action: 'create', index: 0 });
    expect(placeInDense([pod(0, 1), pod(1, 2)], platform)).toEqual({ action: 'use', pod: 'p1' });
    expect(placeInDense([pod(0, 3), pod(1, 0)], platform)).toEqual({ action: 'use', pod: 'p1' });
    expect(placeInDense([pod(0, 3)], platform)).toEqual({ action: 'create', index: 1 });
    expect(placeInDense([pod(0, 3), pod(1, 0, 'starting')], platform)).toEqual({
      action: 'use',
      pod: 'p1',
    });
    expect(placeInDense([pod(0, 3), pod(1, 3)], platform)).toEqual({ action: 'full' });
    // A draining pod takes nothing but still counts as one of the organisation's pods.
    expect(placeInDense([pod(0, 1, 'draining'), pod(1, 3)], platform)).toEqual({ action: 'full' });
    expect(placeInDense([pod(1, 3)], platform)).toEqual({ action: 'create', index: 0 });
  });
});
