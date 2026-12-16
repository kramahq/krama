import type { ActorRef, Spend, Usage } from '@kramahq/contract';
import { addSpend, aggregateUsage } from '../domain/cost.js';
import type { DomainEvent } from '../domain/events.js';
import { budgetAction } from '../domain/invariants.js';
import { isTerminalRun } from '../domain/run-machine.js';
import { holdForBudget } from './budget-hold.js';
import { SYSTEM, loadRun, nowIso, publish, releaseRunJobs, type Ctx } from './context.js';

export interface UsageReport {
  runId: string;
  phaseId?: string;
  stepId?: string;
  /** Provider-reported cost; `null` when the backend does not report it. */
  cost: Spend;
  usage?: Usage[];
  /**
   * What the reporting agent's whole session has cost so far, in USD, for agents that report a running total. Only its
   * growth since the last report of the same session is counted, and replaces `cost`.
   */
  session?: { series: string; total: number };
  /** Who reported it, carried on the `cost.updated` event so cost can be shown per agent. */
  agent?: { id: string; role: string; backend: string };
}

/** Accumulates provider-reported spend and enforces the budget cap in the engine, not in prompts. */
export class BudgetService {
  constructor(private readonly c: Ctx) {}

  async record(r: UsageReport, actor: ActorRef = SYSTEM): Promise<void> {
    const { c } = this;
    const events = await c.p.store.transaction(async (tx) => {
      const cur = await loadRun(tx, r.runId);
      const rec = structuredClone(cur.value);
      const run = rec.run;
      const at = nowIso(c);
      let cost = r.cost;
      if (r.session) {
        // A total that did not grow (the same report again, or one that arrived late) adds nothing.
        const counted = rec.sessionTotals?.[r.session.series] ?? 0;
        const growth = Math.round((r.session.total - counted) * 1e9) / 1e9;
        cost = growth > 0 ? { amount: growth, currency: 'USD' } : null;
        if (growth > 0)
          rec.sessionTotals = { ...rec.sessionTotals, [r.session.series]: r.session.total };
      }
      await tx.usage.append({
        runId: r.runId,
        ...(r.phaseId ? { phaseId: r.phaseId } : {}),
        ...(r.stepId ? { stepId: r.stepId } : {}),
        at,
        cost,
        usage: r.usage ?? [],
        ...(r.agent ? { agent: r.agent } : {}),
      });

      if (r.stepId) {
        const s = await tx.steps.get(r.stepId);
        if (s)
          await tx.steps.put(
            {
              ...s.value,
              cost: addSpend(s.value.cost ?? null, cost),
              usage: aggregateUsage([s.value.usage ?? [], r.usage ?? []]),
            },
            s.version,
          );
      }
      const phase = r.phaseId ? run.phases?.find((p) => p.id === r.phaseId) : undefined;
      if (phase) phase.cost = addSpend(phase.cost ?? null, cost);
      run.budget.spent = addSpend(run.budget.spent, cost);
      // Project scope is the main accumulation point (multi-project): spend rolls up, null stays "not reported".
      if (run.projectId) {
        const proj = await tx.projects.get(run.projectId);
        if (proj?.value.budget) {
          await tx.projects.put(
            {
              ...proj.value,
              budget: {
                ...proj.value.budget,
                spent: addSpend(proj.value.budget.spent ?? null, cost),
              },
            },
            proj.version,
          );
        }
      }
      run.updatedAt = at;

      const pct =
        run.budget.spent && run.budget.max.amount > 0
          ? Math.round((run.budget.spent.amount / run.budget.max.amount) * 100)
          : null;
      const events: DomainEvent[] = [
        {
          type: 'cost.updated',
          subject: { type: 'run', id: run.id },
          runId: run.id,
          data: {
            spent: run.budget.spent,
            percentUsed: pct,
            usage: r.usage ?? [],
            ...(r.agent ? { agent: r.agent } : {}),
          },
        },
      ];

      const action = rec.capWaived ? 'none' : budgetAction(run.budget);
      if (action === 'warn' && !rec.warned) {
        rec.warned = true;
        events.push({
          type: 'budget.threshold',
          subject: { type: 'run', id: run.id },
          runId: run.id,
          data: { scope: 'run', pct },
        });
      }
      // Whatever the run is doing now: a report usually lands after the turn that spent it, when the run may already be
      // waiting for a person, paused or asleep.
      events.push(...(await holdForBudget(c, tx, rec)));
      await tx.runs.put(rec, cur.version);
      if (isTerminalRun(run.status)) await releaseRunJobs(tx, run.id);
      return events;
    });
    await publish(c, events, actor);
  }
}
