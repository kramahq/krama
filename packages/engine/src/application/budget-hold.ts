import type { Run, Spend } from '@kramahq/contract';
import { openDecision } from '../domain/decision.js';
import { DomainError } from '../domain/errors.js';
import type { DomainEvent } from '../domain/events.js';
import { budgetAction } from '../domain/invariants.js';
import { isTerminalRun, transitionRun } from '../domain/run-machine.js';
import type { RunRecord, Store } from '../ports/index.js';
import { nowIso, runEvent, type Ctx } from './context.js';

/** Whether the cap forbids further agent work on this run: reported spend is at or over it, and nobody waived it. */
export function budgetForbids(rec: RunRecord): boolean {
  const action = rec.capWaived ? 'none' : budgetAction(rec.run.budget);
  return action === 'pause' || action === 'stop';
}

const dollars = (n: number) => `$${n.toFixed(2)}`;

const questionFor = (run: Run) =>
  `Spend is **${dollars(run.budget.spent?.amount ?? 0)}** against a **${dollars(run.budget.max.amount)}** cap.`;

/**
 * Enforces the cap on a run record that is about to be saved, in the same transaction. Call it after anything that
 * changes what was spent or that sets a run going again (a decision resolved, Resume, a wake-up): the rule is checked
 * against the record as it will be stored, so no path can leave a run working past its cap.
 *
 * With `onExceed: 'pause'` the run gets one budget decision (an open one is reused) and a `running` run waits for it. A
 * run that is paused, blocked, interrupted or asleep keeps its state; whatever sets it going again comes back here. With
 * `onExceed: 'stop'` the run is stopped. Mutates `rec`; the caller saves it and publishes the returned events.
 */
export async function holdForBudget(c: Ctx, tx: Store, rec: RunRecord): Promise<DomainEvent[]> {
  const run = rec.run;
  if (isTerminalRun(run.status) || run.status === 'queued' || !budgetForbids(rec)) return [];
  const at = nowIso(c);
  const action = budgetAction(run.budget);
  const pct =
    run.budget.spent && run.budget.max.amount > 0
      ? Math.round((run.budget.spent.amount / run.budget.max.amount) * 100)
      : null;
  const exceeded: DomainEvent = {
    type: 'budget.exceeded',
    subject: { type: 'run', id: run.id },
    runId: run.id,
    data: { scope: 'run', pct, action },
  };
  const { items } = await tx.decisions.list({ runId: run.id, status: ['pending'] });

  if (action === 'stop') {
    for (const { value, version } of items)
      await tx.decisions.put(
        { ...value, decision: { ...value.decision, status: 'canceled', resolvedAt: at } },
        version,
      );
    run.status = transitionRun(run.status, 'stop');
    run.statusReason = 'Budget cap reached';
    run.endedAt = at;
    run.pendingDecisions = 0;
    return [exceeded, runEvent(run, 'run.stopped')];
  }

  const events: DomainEvent[] = [];
  const open = items.find((i) => i.value.decision.kind === 'budget');
  if (open) {
    // Asked already. More may have been spent since (work that was in flight), so the figure is kept current.
    const question = questionFor(run);
    if (open.value.decision.question !== question)
      await tx.decisions.put(
        { ...open.value, decision: { ...open.value.decision, question } },
        open.version,
      );
  } else {
    const dec = openDecision({
      decision: {
        id: c.p.ids.next('dec'),
        kind: 'budget',
        runId: run.id,
        title: `Budget cap reached: raise it?`,
        question: questionFor(run),
        options: [
          {
            id: 'raise',
            label: 'Raise the cap',
            style: 'primary',
            input: { required: false, label: 'New cap (USD)', kind: 'text' },
            effect: 'Run continues',
          },
          {
            id: 'cap',
            label: 'Continue without a cap',
            style: 'neutral',
            effect: 'Budget enforcement is waived for this run',
          },
          {
            id: 'stop',
            label: 'Stop the run',
            style: 'danger',
            effect: 'Delivers what exists',
          },
        ],
        createdAt: at,
        links: {},
      },
    });
    await tx.decisions.put(dec);
    run.pendingDecisions += 1;
    events.push(exceeded, {
      type: 'decision.requested',
      subject: { type: 'decision', id: dec.decision.id },
      runId: run.id,
      data: { kind: 'budget', title: dec.decision.title },
    });
  }
  const before = run.status;
  if (run.status === 'running') run.status = transitionRun(run.status, 'await_decision');
  else if (run.status === 'planning') run.status = transitionRun(run.status, 'pause');
  if (!open || run.status !== before) events.push(runEvent(run, 'run.updated'));
  return events;
}

/** `5`, `$5`, `2.50`, `1,200`. Anything else is not an amount of dollars. */
function parseDollars(text: string): number | undefined {
  const t = text.trim().replace(/^\$\s*/, '');
  if (!/^(\d+|\d{1,3}(,\d{3})+)?(\.\d+)?$/.test(t) || !/\d/.test(t)) return undefined;
  return Number(t.replace(/,/g, ''));
}

/**
 * The cap a person's "Raise the cap" answer sets. A figure they typed must be above what was already spent (otherwise
 * the run would stop again at once), and one that is not is refused before anything changes. With no figure the cap
 * grows by `factor`, and by enough to clear what was spent.
 */
export function raisedCap(
  max: number,
  spent: Spend,
  input: string | undefined,
  factor: number,
): number {
  const used = spent?.amount ?? 0;
  if (input?.trim()) {
    const amount = parseDollars(input);
    if (amount === undefined || amount <= 0)
      throw new DomainError('invalid_option', `"${input}" is not an amount in dollars`, {
        field: 'input',
      });
    if (amount <= used)
      throw new DomainError(
        'invalid_option',
        `The new cap must be more than the ${dollars(used)} this run has already spent`,
        { field: 'input', spent: used },
      );
    return amount;
  }
  const next = Math.ceil(max * factor);
  return next > used ? next : Math.max(Math.ceil(used * factor), Math.floor(used) + 1);
}
