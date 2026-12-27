import type { ActorRef, Decision, Run } from '@kramahq/contract';
import {
  SKIP,
  deferDecision,
  openDecision,
  reassignDecision,
  resolve,
  type DecisionRecord,
  type EffectKind,
  type OpenDecision,
} from '../domain/decision.js';
import { DomainError } from '../domain/errors.js';
import type { DomainEvent } from '../domain/events.js';
import { assertCanAdvance } from '../domain/invariants.js';
import { transitionPhase } from '../domain/phase-machine.js';
import { isTerminalRun, transitionRun } from '../domain/run-machine.js';
import { jobTime, type Job, type RunRecord, type Store } from '../ports/index.js';
import {
  audit,
  auditActorOf,
  findPhase,
  nowIso,
  phaseEvent,
  publish,
  releaseRunJobs,
  retryLater,
  runEvent,
  transcribe,
  type Ctx,
} from './context.js';
import { holdForBudget, raisedCap } from './budget-hold.js';
import {
  allPhasesDone,
  completeIfDone,
  finishRun,
  openFinalApproval,
  reopenForLoop,
  startReadyPhases,
} from './run-ops.js';

export interface ResolveCommand {
  optionId: string;
  input?: string;
  scope?: 'once' | 'project';
}

export class DecisionService {
  constructor(private readonly c: Ctx) {}

  /**
   * Raises a decision (input, budget, access, …). If it blocks a running run, the run waits.
   *
   * With `fromOrchestrator` the question is the orchestrator's own. A plain question can be skipped. An approval it asks
   * for while the final approval is open is taken for the same thing asked twice, so a person is not asked again and the
   * open one is returned (its id is not the one asked for), unless it says it is `separate`. A run that has ended takes
   * no question.
   */
  async request(
    input: OpenDecision,
    opts: { fromOrchestrator?: boolean; separate?: boolean } = {},
  ): Promise<Decision> {
    const { c } = this;
    const { record, events, asked } = await c.p.store.transaction(async (tx) => {
      const record = openDecision(input);
      if (opts.fromOrchestrator) {
        record.fromOrchestrator = true;
        if (record.decision.kind === 'input' && !record.effects[SKIP]) {
          record.effects[SKIP] = 'answer';
          record.decision.options = [
            ...record.decision.options,
            {
              id: SKIP,
              label: 'Skip',
              style: 'neutral',
              effect: 'Goes on without an answer to this',
            },
          ];
        }
      }
      const events: DomainEvent[] = [];
      const runId = record.decision.runId;
      if (runId) {
        const cur = await tx.runs.get(runId);
        if (!cur) throw new DomainError('not_found', `Run ${runId} not found`);
        if (opts.fromOrchestrator) {
          if (isTerminalRun(cur.value.run.status))
            throw new DomainError(
              'invalid_transition',
              `The run is ${cur.value.run.status}; there is nothing left to ask`,
            );
          const repeat = record.decision.kind === 'approval' && !opts.separate;
          const open = repeat ? await openFinalApproval(tx, runId) : undefined;
          if (open) return { record: open, events, asked: false };
        }
        const rec: RunRecord = structuredClone(cur.value);
        if (rec.run.status === 'running')
          rec.run.status = transitionRun(rec.run.status, 'await_decision');
        rec.run.pendingDecisions += 1;
        rec.run.updatedAt = nowIso(c);
        await tx.runs.put(rec, cur.version);
        events.push(runEvent(rec.run, 'run.updated'));
      }
      await tx.decisions.put(record);
      // The deadline is a timer: the loop expires the decision when it is due, without anyone having to sweep.
      if (record.decision.deadline && tx.jobs)
        await tx.jobs.enqueue({
          kind: 'decision.expire',
          dueAt: jobTime(record.decision.deadline),
          payload: { decisionId: record.decision.id },
          ...(runId ? { owner: `run:${runId}` } : {}),
          dedupeKey: `decision.expire:${record.decision.id}`,
        });
      events.unshift({
        type: 'decision.requested',
        subject: { type: 'decision', id: record.decision.id },
        ...(runId ? { runId } : {}),
        data: { kind: record.decision.kind, title: record.decision.title },
      });
      return { record, events, asked: true };
    });
    if (!asked) return record.decision;
    // The question put to a person is on record before the person can see it.
    if (record.decision.runId)
      await transcribe(c, {
        runId: record.decision.runId,
        actor: { type: 'orchestrator', id: 'orchestrator' },
        kind: 'decision.requested',
        source: 'mcp',
        sourceEventId: `decision.requested:${record.decision.id}`,
        decisionId: record.decision.id,
        ...(record.decision.phaseId ? { phaseId: record.decision.phaseId } : {}),
        payload: { decision: record.decision },
      });
    await publish(c, events);
    return record.decision;
  }

  /** Resolves a decision and applies its effect. First resolve wins; the executor is always told. */
  async resolve(decisionId: string, cmd: ResolveCommand, by: ActorRef): Promise<Decision> {
    const { c } = this;
    const out = await c.p.store.transaction(async (tx) => {
      const cur = await tx.decisions.get(decisionId);
      if (!cur)
        throw new DomainError('not_found', `Decision ${decisionId} not found`, { decisionId });
      const at = nowIso(c);
      const res = resolve(cur.value, {
        optionId: cmd.optionId,
        ...(cmd.input ? { input: cmd.input } : {}),
        by,
        at,
      });
      // A cap that cannot be applied refuses the answer before anything is written: the question stays open.
      if (res.settled && res.effect === 'raise_cap' && res.record.decision.runId) {
        const run = await tx.runs.get(res.record.decision.runId);
        if (run) this.raisedCapFor(run.value, cmd);
      }
      await tx.decisions.put(res.record, cur.version);
      const events: DomainEvent[] = [];
      const d = res.record.decision;
      if (!res.settled) {
        events.push({
          type: 'run.updated',
          subject: { type: 'decision', id: d.id },
          ...(d.runId ? { runId: d.runId } : {}),
          data: { approvals: d.approvals?.length ?? 0, need: d.need },
        });
        return { decision: d, events, effect: undefined as EffectKind | undefined };
      }
      await audit(
        c,
        tx,
        by,
        'decision.resolved',
        { type: 'decision', id: d.id },
        { optionId: cmd.optionId, effect: res.effect },
      );
      events.push({
        type: 'decision.resolved',
        subject: { type: 'decision', id: d.id },
        ...(d.runId ? { runId: d.runId } : {}),
        data: { kind: d.kind, optionId: cmd.optionId, title: d.title },
      });
      events.push(...(await this.applyEffect(tx, res.record, res.effect, cmd, by)));
      return { decision: d, events, effect: res.effect };
    });
    // The answer a person gave, and who gave it, is on record before it takes effect. A vote that does not settle
    // the decision (one of several approvers) is recorded too: who approved what is part of the record.
    if (out.decision.runId)
      await transcribe(c, {
        runId: out.decision.runId,
        actor: auditActorOf(by),
        kind: out.effect ? 'decision.resolved' : 'decision.vote',
        source: 'api',
        decisionId: out.decision.id,
        payload: {
          optionId: cmd.optionId,
          ...(cmd.input ? { input: cmd.input } : {}),
          by,
          settled: Boolean(out.effect),
          ...(out.effect ? { effect: out.effect } : {}),
        },
      });
    if (out.effect === 'finalize')
      for (const id of out.decision.context?.artifacts ?? []) {
        // A version superseded while the question was open is not the one that stands, so it keeps its status.
        const a = await c.p.artifacts.get(id);
        if (a && a.status !== 'superseded') await c.p.artifacts.setStatus(id, 'final');
      }
    await publish(c, out.events, by);
    if (out.effect && out.decision.runId && c.p.executor) {
      await c.p.executor.onDecisionResolved({
        runId: out.decision.runId,
        orgId: c.p.orgId,
        decisionId: out.decision.id,
        effect: out.effect,
        optionId: cmd.optionId,
        ...(cmd.input ? { input: cmd.input } : {}),
      });
    }
    return out.decision;
  }

  /**
   * Snoozes a pending decision until `until`. Nothing about the run changes: it keeps waiting. Who snoozed it, and until
   * when, goes on the control record and the run transcript.
   */
  async defer(decisionId: string, until: string, by: ActorRef): Promise<Decision> {
    const { c } = this;
    const d = await c.p.store.transaction(async (tx) => {
      const cur = await tx.decisions.get(decisionId);
      if (!cur)
        throw new DomainError('not_found', `Decision ${decisionId} not found`, { decisionId });
      const next = deferDecision(cur.value, until, by, nowIso(c));
      await tx.decisions.put(next, cur.version);
      await audit(
        c,
        tx,
        by,
        'decision.deferred',
        { type: 'decision', id: decisionId },
        { until: next.decision.deferredUntil },
      );
      return next.decision;
    });
    if (d.runId)
      await transcribe(c, {
        runId: d.runId,
        actor: auditActorOf(by),
        kind: 'decision.deferred',
        source: 'api',
        decisionId: d.id,
        payload: { until: d.deferredUntil, by },
      });
    await publish(
      c,
      [
        {
          type: 'decision.deferred',
          subject: { type: 'decision', id: d.id },
          ...(d.runId ? { runId: d.runId } : {}),
          data: { kind: d.kind, title: d.title, until: d.deferredUntil },
        },
      ],
      by,
    );
    return d;
  }

  /**
   * Hands a pending decision to other roles or people, replacing who could answer it before. The new assignees hear of
   * it through the notifier (`decision.reassigned`).
   */
  async reassign(
    decisionId: string,
    to: { roles?: string[]; users?: string[]; note?: string },
    by: ActorRef,
  ): Promise<Decision> {
    const { c } = this;
    const out = await c.p.store.transaction(async (tx) => {
      const cur = await tx.decisions.get(decisionId);
      if (!cur)
        throw new DomainError('not_found', `Decision ${decisionId} not found`, { decisionId });
      const before = cur.value.decision.assignees;
      const next = reassignDecision(cur.value, to);
      await tx.decisions.put(next, cur.version);
      await audit(
        c,
        tx,
        by,
        'decision.reassigned',
        { type: 'decision', id: decisionId },
        {
          from: before ?? {},
          to: next.decision.assignees ?? {},
          ...(to.note ? { note: to.note } : {}),
        },
      );
      return { d: next.decision, before };
    });
    const d = out.d;
    if (d.runId)
      await transcribe(c, {
        runId: d.runId,
        actor: auditActorOf(by),
        kind: 'decision.reassigned',
        source: 'api',
        decisionId: d.id,
        payload: {
          from: out.before ?? {},
          to: d.assignees ?? {},
          ...(to.note ? { note: to.note } : {}),
          by,
        },
      });
    await publish(
      c,
      [
        {
          type: 'decision.reassigned',
          subject: { type: 'decision', id: d.id },
          ...(d.runId ? { runId: d.runId } : {}),
          data: {
            kind: d.kind,
            title: d.title,
            assignees: d.assignees ?? {},
            ...(to.note ? { note: to.note } : {}),
          },
        },
      ],
      by,
    );
    return d;
  }

  /** Expires pending decisions past their deadline, honouring `onTimeout`. */
  async sweepExpired(): Promise<string[]> {
    const { c } = this;
    const now = nowIso(c);
    const { items } = await c.p.store.decisions.list({ status: ['pending'] });
    const done: string[] = [];
    for (const { value } of items) {
      const d = value.decision;
      if (!d.deadline || d.deadline > now) continue;
      await this.timeOut(value);
      done.push(d.id);
    }
    return done;
  }

  /** What a decision does when its deadline passes: the automatic answer its `onTimeout` names, or expiry. */
  private async timeOut(value: DecisionRecord): Promise<void> {
    const d = value.decision;
    const auto =
      d.onTimeout === 'auto_approve'
        ? d.options.find((o) => value.effects[o.id] === 'advance')
        : d.onTimeout === 'auto_reject'
          ? d.options.find((o) => value.effects[o.id] === 'halt')
          : undefined;
    if (auto)
      await this.resolve(
        d.id,
        { optionId: auto.id },
        { type: 'system', id: 'timeout', name: 'Timeout' },
      );
    else await this.expire(d.id);
  }

  /**
   * Job handler for `decision.expire`. Safe to repeat: a decision that is already settled (or gone) is left alone, and
   * one that someone answers while this runs is not an error.
   */
  async handleExpireJob(job: Job): Promise<void> {
    const decisionId = job.payload.decisionId;
    if (typeof decisionId !== 'string') throw new Error('decision.expire job has no decisionId');
    const cur = await this.c.p.store.decisions.get(decisionId);
    if (!cur || cur.value.decision.status !== 'pending') return;
    const deadline = cur.value.decision.deadline;
    if (deadline && deadline > nowIso(this.c))
      throw retryLater('The decision is not due yet', new Date(deadline));
    try {
      await this.timeOut(cur.value);
    } catch (e) {
      if (e instanceof DomainError && e.code === 'decision_resolved') return;
      throw e;
    }
  }

  async expire(decisionId: string): Promise<Decision> {
    const { c } = this;
    const out = await c.p.store.transaction(async (tx) => {
      const cur = await tx.decisions.get(decisionId);
      if (!cur) throw new DomainError('not_found', `Decision ${decisionId} not found`);
      if (cur.value.decision.status !== 'pending')
        throw new DomainError(
          'decision_resolved',
          `Decision ${decisionId} is already ${cur.value.decision.status}`,
        );
      const next: DecisionRecord = {
        ...cur.value,
        decision: { ...cur.value.decision, status: 'expired', resolvedAt: nowIso(c) },
      };
      await tx.decisions.put(next, cur.version);
      const d = next.decision;
      const events: DomainEvent[] = [
        {
          type: 'decision.expired',
          subject: { type: 'decision', id: d.id },
          ...(d.runId ? { runId: d.runId } : {}),
          data: { kind: d.kind },
        },
      ];
      if (d.runId) {
        const run = await tx.runs.get(d.runId);
        if (run && run.value.run.status === 'awaiting_decision') {
          const rec: RunRecord = structuredClone(run.value);
          rec.run.status = transitionRun(rec.run.status, 'block');
          rec.run.statusReason = `Decision expired: ${d.title}`;
          rec.run.pendingDecisions = Math.max(0, rec.run.pendingDecisions - 1);
          await tx.runs.put(rec, run.version);
          events.push(runEvent(rec.run, 'run.updated'));
        }
      }
      return { d, events };
    });
    await publish(c, out.events);
    return out.d;
  }

  /**
   * After a decision expired that nobody is blocked on any more (an agent prompt that was declined for lack of an
   * answer): takes the run out of the `blocked` state the expiry put it in. Leaves it alone if anything else changed it.
   */
  async resumeAfterExpiry(decisionId: string): Promise<void> {
    const { c } = this;
    const events = await c.p.store.transaction(async (tx) => {
      const d = (await tx.decisions.get(decisionId))?.value.decision;
      if (!d?.runId || d.status !== 'expired') return [];
      const cur = await tx.runs.get(d.runId);
      if (!cur || cur.value.run.status !== 'blocked') return [];
      if (cur.value.run.statusReason !== `Decision expired: ${d.title}`) return [];
      const rec: RunRecord = structuredClone(cur.value);
      rec.run.status = transitionRun(rec.run.status, 'unblock');
      delete rec.run.statusReason;
      const held = await holdForBudget(c, tx, rec);
      rec.run.updatedAt = nowIso(c);
      await tx.runs.put(rec, cur.version);
      return [...held, runEvent(rec.run, 'run.updated')];
    });
    await publish(c, events);
  }

  // ---- effects -------------------------------------------------------------

  private raisedCapFor(rec: RunRecord, cmd: ResolveCommand): number {
    const { budget } = rec.run;
    return raisedCap(budget.max.amount, budget.spent, cmd.input, this.c.policy.raiseFactor ?? 1.5);
  }

  private async pendingFor(
    tx: Store,
    runId: string,
    exceptId: string,
    phaseId?: string,
  ): Promise<DecisionRecord[]> {
    const { items } = await tx.decisions.list({ runId, status: ['pending'] });
    return items
      .map((i) => i.value)
      .filter(
        (r) =>
          r.decision.id !== exceptId && (phaseId === undefined || r.decision.phaseId === phaseId),
      );
  }

  private async cancelOthers(
    tx: Store,
    runId: string,
    exceptId: string,
    phaseId?: string,
  ): Promise<number> {
    const others = await this.pendingFor(tx, runId, exceptId, phaseId);
    for (const o of others) await this.cancel(tx, o);
    return others.length;
  }

  private async cancel(tx: Store, o: DecisionRecord): Promise<void> {
    const cur = await tx.decisions.get(o.decision.id);
    await tx.decisions.put(
      { ...o, decision: { ...o.decision, status: 'canceled', resolvedAt: nowIso(this.c) } },
      cur?.version,
    );
  }

  private async applyEffect(
    tx: Store,
    rec: DecisionRecord,
    effect: EffectKind,
    cmd: ResolveCommand,
    by: ActorRef,
  ): Promise<DomainEvent[]> {
    const { c } = this;
    const d = rec.decision;

    if (effect === 'accept_memory' || effect === 'reject_memory') {
      const memId = d.subject?.id;
      const cur = memId ? await c.p.memory?.get(memId) : undefined;
      if (cur && c.p.memory) {
        const status = effect === 'accept_memory' ? 'active' : 'rejected';
        await c.p.memory.put(
          { ...cur.value, status, updatedAt: nowIso(c), version: cur.value.version + 1 },
          cur.version,
        );
        return [
          {
            type: status === 'active' ? 'memory.accepted' : 'memory.rejected',
            subject: { type: 'memory', id: cur.value.id },
            data: { recordId: cur.value.id, scope: cur.value.scope },
          },
        ];
      }
      return [];
    }
    if (!d.runId) return [];

    const cur = await tx.runs.get(d.runId);
    if (!cur) throw new DomainError('not_found', `Run ${d.runId} not found`);
    const r: RunRecord = structuredClone(cur.value);
    const run = r.run;
    const events: DomainEvent[] = [];
    const now = nowIso(c);
    const othersForRun = async () => (await this.pendingFor(tx, run.id, d.id)).length;
    const resume = async () => {
      run.pendingDecisions = await othersForRun();
      if (run.status === 'awaiting_decision' && run.pendingDecisions === 0) {
        run.status = transitionRun(run.status, 'decision_resolved');
        delete run.statusReason;
      }
    };
    // A run whose last phase ended while it waited for more budget has nothing left to do but finish.
    const finishIfDone = async () => {
      if (run.status !== 'running') return;
      const pack = await c.p.packs.get(run.pack.id, run.pack.sha);
      events.push(...(await finishRun(c, r, tx, pack, now)));
    };
    const advance = async () => {
      const phase = d.phaseId ? findPhase(run, d.phaseId) : undefined;
      if (phase && phase.status === 'awaiting_decision') {
        const siblings = await this.pendingFor(tx, run.id, d.id, phase.id);
        if (siblings.length === 0) {
          const pack = await c.p.packs.get(run.pack.id, run.pack.sha);
          if (pack) {
            // Safety net: a required gate can never be skipped, whatever the orchestrator did.
            const resolved = (
              await tx.decisions.list({ runId: run.id, status: ['resolved'] })
            ).items.map((i) => i.value);
            const approved = new Map<string, boolean>();
            for (const x of [...resolved, rec])
              if (
                x.decision.phaseId === phase.id &&
                x.decision.resolution &&
                (x.effects[x.decision.resolution.optionId] === 'advance' ||
                  x.effects[x.decision.resolution.optionId] === 'advance_autopilot')
              )
                approved.set(x.decision.title, true);
            if (pack.methodology)
              assertCanAdvance(pack.methodology, phase.id, { mode: run.mode }, approved);
          }
          phase.status = transitionPhase(phase.status, 'approve');
          phase.endedAt = now;
          events.push(phaseEvent(run, 'phase.completed', phase));
          await resume();
          if (run.status === 'running')
            events.push(...startReadyPhases(run, now), ...(await finishRun(c, r, tx, pack, now)));
          return;
        }
      }
      await resume();
    };

    // The orchestrator asked something else while the final approval was open, and got an answer it has to act on. What the
    // person would approve may change, so that approval is withdrawn; it is asked again once the orchestrator is done.
    if (rec.fromOrchestrator && effect !== 'halt' && d.resolution?.optionId !== SKIP) {
      const final = await openFinalApproval(tx, run.id);
      if (final) await this.cancel(tx, final);
    }

    switch (effect) {
      case 'finalize':
        // The person who must approve a review-mode run before it completes did so: it completes now, whatever else was
        // still being asked and even if the run was paused or blocked meanwhile.
        r.finalApproved = true;
        if (allPhasesDone(run)) {
          await this.cancelOthers(tx, run.id, d.id);
          run.pendingDecisions = 0;
          delete run.statusReason;
          delete run.wake;
          if (run.status === 'awaiting_decision')
            run.status = transitionRun(run.status, 'decision_resolved');
          else if (run.status !== 'running') run.status = transitionRun(run.status, 'resume');
          events.push(...completeIfDone(run, now));
        } else await resume();
        break;
      case 'advance_autopilot':
        run.mode = 'autopilot';
        await advance();
        break;
      case 'advance':
        await advance();
        break;
      case 'loop_back': {
        const phase = d.phaseId ? findPhase(run, d.phaseId) : undefined;
        if (phase && phase.status === 'awaiting_decision') {
          await this.cancelOthers(tx, run.id, d.id, phase.id);
          phase.status = transitionPhase(phase.status, 'revise');
          phase.iteration += 1;
          delete phase.outcome;
          events.push(
            phaseEvent(run, 'phase.looped', phase, {
              from: phase.id,
              to: phase.id,
              human: true,
              ...(cmd.input ? { feedback: cmd.input } : {}),
            }),
          );
        } else if (phase) {
          events.push(...reopenForLoop(run, phase.id, phase.id, now));
        }
        await resume();
        break;
      }
      case 'halt': {
        await this.cancelOthers(tx, run.id, d.id);
        const phase = d.phaseId ? run.phases?.find((p) => p.id === d.phaseId) : undefined;
        if (phase && phase.status === 'awaiting_decision')
          phase.status = transitionPhase(phase.status, 'fail');
        run.status = transitionRun(
          run.status === 'awaiting_decision' ? 'awaiting_decision' : run.status,
          'stop',
        );
        run.statusReason = `Rejected: ${d.title}`;
        run.endedAt = now;
        run.pendingDecisions = 0;
        events.push(runEvent(run, 'run.stopped'));
        break;
      }
      case 'raise_cap': {
        run.budget.max = { amount: this.raisedCapFor(r, cmd), currency: 'USD' };
        r.warned = false;
        await resume();
        await finishIfDone();
        break;
      }
      case 'continue_capped':
        r.capWaived = true;
        await resume();
        await finishIfDone();
        break;
      case 'grant_once':
      case 'grant_project':
      case 'deny':
        await audit(
          c,
          tx,
          by,
          effect === 'deny' ? 'access.denied' : 'access.granted',
          { type: 'decision', id: d.id },
          {
            ...(d.access ? { path: d.access.path, agent: d.access.agent } : {}),
            scope: effect === 'grant_project' ? 'project' : 'once',
            ...(run.projectId ? { projectId: run.projectId } : {}),
          },
        );
        await resume();
        break;
      case 'answer':
        for (const s of await tx.steps.listByRun(run.id)) {
          if (s.status === 'input_required' && (!d.phaseId || s.phaseId === d.phaseId))
            await tx.steps.put({ ...s, status: 'working' }, (await tx.steps.get(s.id))?.version);
        }
        await resume();
        break;
      default:
        await resume();
    }

    // An answer never sets a run going past its cap, whatever the question was.
    if (run.status === 'running') events.push(...(await holdForBudget(c, tx, r)));
    run.updatedAt = now;
    await tx.runs.put(r, cur.version);
    if (isTerminalRun(run.status)) await releaseRunJobs(tx, run.id);
    events.push(runEvent(run, 'run.updated'));
    return events;
  }
}

export type { Run };
