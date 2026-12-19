import type {
  ActorRef,
  OrgUsage,
  QuotaLimits,
  QuotaOverrides,
  QuotaUsage,
} from '@kramahq/contract';
import { DomainError } from '../domain/errors.js';
import {
  COUNTER,
  SLOT_STATUSES,
  admitRun,
  dayOf,
  effectiveLimits,
  monthOf,
  runnerRefusal,
  sandboxRefusal,
  storageRefusal,
  type QuotaRefusal,
  type RunAdmission,
} from '../domain/quotas.js';
import type { Store } from '../ports/index.js';
import { audit, nowIso, type Ctx } from './context.js';

/** What the usage report covers for storage, so nobody mistakes it for the organisation's whole footprint. */
export const STORAGE_COVERS = ['artifacts', 'snapshots'] as const;

/** A quota that is reached is a rule of the platform, with the numbers on it. */
export function quotaError(r: QuotaRefusal): DomainError {
  return new DomainError('quota_exceeded', r.message, {
    quota: r.quota,
    limit: r.limit,
    used: r.used,
    errors: [{ field: `quota.${r.quota}`, message: r.message }],
  });
}

/**
 * The limits of one organisation and what it is using (ADR-0036). The rules are pure (`domain/quotas.ts`); this reads the
 * numbers: the limits set for the organisation, the counters kept as work happens, and a count on the run status index.
 * Nothing here scans runs or files.
 */
export class QuotaService {
  /** Runs after the limits change, so a raised limit starts what was waiting. Set by the engine. */
  onChange?: () => Promise<void>;

  constructor(private readonly c: Ctx) {}

  /** The limits that apply, and what was set for the organisation. */
  async limits(tx: Store = this.c.p.store): Promise<{
    limits: QuotaLimits;
    overrides: QuotaOverrides;
    updatedAt?: string;
  }> {
    const stored = await tx.quotas.get();
    const overrides = stored?.overrides ?? {};
    return {
      limits: effectiveLimits(this.c.p.orgId, this.c.policy.quotas?.defaults, overrides),
      overrides,
      ...(stored ? { updatedAt: stored.updatedAt } : {}),
    };
  }

  /**
   * Decides what happens to a run being created, inside the creating transaction: the organisation's quota lock is taken
   * first, so two runs created together cannot both take the last slot. A run that is not refused counts as today's.
   */
  async admitNewRun(tx: Store): Promise<RunAdmission> {
    await tx.counters.lock();
    const now = this.c.p.clock.now();
    const { limits } = await this.limits(tx);
    const day = COUNTER.runsDay(dayOf(now));
    const runsToday = await tx.counters.get(day);
    const needsOpen = limits.concurrentRuns !== null;
    const decision = admitRun({
      limits,
      runsToday,
      openRuns: needsOpen ? await tx.runs.count(SLOT_STATUSES) : 0,
      queuedRuns: needsOpen ? await tx.runs.count(['queued']) : 0,
      storageBytes: limits.storageBytes === null ? 0 : await tx.counters.get(COUNTER.storage),
      sandboxMs:
        limits.sandboxMinutesPerMonth === null
          ? 0
          : await tx.counters.get(COUNTER.sandboxMonth(monthOf(now))),
    });
    if (decision.action === 'refuse') throw quotaError(decision.refusal);
    await tx.counters.add(day, 1);
    return decision;
  }

  /** Whether this month's hosted sandbox time is used up, with the sentence for the person. */
  async sandboxRefusal(): Promise<QuotaRefusal | undefined> {
    const { limits } = await this.limits();
    if (limits.sandboxMinutesPerMonth === null) return undefined;
    const ms = await this.c.p.store.counters.get(
      COUNTER.sandboxMonth(monthOf(this.c.p.clock.now())),
    );
    return sandboxRefusal(limits, ms);
  }

  /** Refuses when storing `bytes` more would pass the storage limit. */
  async assertCanStore(bytes: number): Promise<void> {
    const { limits } = await this.limits();
    if (limits.storageBytes === null) return;
    const refusal = storageRefusal(
      limits,
      await this.c.p.store.counters.get(COUNTER.storage),
      bytes,
    );
    if (refusal) throw quotaError(refusal);
  }

  /** Whether one more runner may connect, given how many are connected now (not counting the one asking). */
  async runnerRefusal(connected: number): Promise<QuotaRefusal | undefined> {
    return runnerRefusal((await this.limits()).limits, connected);
  }

  /** Adds hosted sandbox time to this month's total (counted from hosted runner time, when there is any). */
  async recordSandboxTime(ms: number, at: Date = this.c.p.clock.now()): Promise<void> {
    if (!(ms > 0)) return;
    await this.c.p.store.counters.add(COUNTER.sandboxMonth(monthOf(at)), Math.round(ms));
  }

  /** The organisation's numbers against its limits. `runners` is what the runner registry says is connected. */
  async usage(runners: number): Promise<Omit<OrgUsage, 'canEdit'>> {
    const { store } = this.c.p;
    const { limits, overrides, updatedAt } = await this.limits();
    const now = this.c.p.clock.now();
    const [open, queued, runsToday, sandboxMs, storage] = await Promise.all([
      store.runs.count(SLOT_STATUSES),
      store.runs.count(['queued']),
      store.counters.get(COUNTER.runsDay(dayOf(now))),
      store.counters.get(COUNTER.sandboxMonth(monthOf(now))),
      store.counters.get(COUNTER.storage),
    ]);
    const usage: QuotaUsage = {
      concurrentRuns: open,
      runsPerDay: runsToday,
      sandboxMinutesPerMonth: Math.round((sandboxMs / 60_000) * 10) / 10,
      storageBytes: storage,
      runners,
    };
    return {
      orgId: this.c.p.orgId,
      limits,
      overrides,
      usage,
      queuedRuns: queued,
      period: { day: dayOf(now), month: monthOf(now) },
      storageCovers: [...STORAGE_COVERS],
      ...(updatedAt ? { updatedAt } : {}),
    };
  }

  /** Replaces the limits set for the organisation, on the record; what was waiting for room starts if there is now. */
  async set(overrides: QuotaOverrides, actor: ActorRef): Promise<void> {
    const { c } = this;
    await c.p.store.transaction(async (tx) => {
      await tx.quotas.put(overrides, nowIso(c), actor.id);
      await audit(
        c,
        tx,
        actor,
        'org.quotas.updated',
        { type: 'org', id: c.p.orgId },
        { limits: overrides },
      );
    });
    await this.onChange?.();
  }
}
