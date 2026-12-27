import { titleFromText } from '../domain/title.js';
import type {
  ActorRef,
  Artifact,
  CreateRun,
  Phase,
  Pack,
  PlacementRequest,
  PhaseOutcome,
  Run,
  RunConsent,
  RunRunner,
  RunTarget,
} from '@kramahq/contract';
import { DomainError } from '../domain/errors.js';
import type { DomainEvent } from '../domain/events.js';
import { evaluate } from '../domain/evaluator-loop.js';
import { checkPackInputs } from '../domain/pack-inputs.js';
import { applyPlan, implicitPhase, validatePlan, type PlanPhase } from '../domain/plan.js';
import { assertBackendAllowed, requiredGatesAfter } from '../domain/invariants.js';
import { transitionPhase } from '../domain/phase-machine.js';
import { isTerminalRun, transitionRun, type RunTrigger } from '../domain/run-machine.js';
import { SLOT_STATUSES, freeSlots } from '../domain/quotas.js';
import { VersionConflictError, type Job, type RunRecord, type Store } from '../ports/index.js';
import {
  DEFAULT_MAX_ATTACHMENTS,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  SYSTEM,
  audit,
  auditActorOf,
  findPhase,
  loadRun,
  needJobs,
  nowIso,
  phaseEvent,
  publish,
  releaseRunJobs,
  runEvent,
  transcribe,
  type Ctx,
} from './context.js';
import { budgetForbids, holdForBudget } from './budget-hold.js';
import { finishRun, gateDecision, reopenForLoop, downstream, startReadyPhases } from './run-ops.js';
import type { QuotaService } from './quota-service.js';

/** The fields of a run a person can change (`PATCH /runs/{id}`). */
export interface RunPatch {
  title?: string;
  labels?: string[];
  mode?: Run['mode'];
  budget?: { max: number };
}

const DEFAULT_MAX_LOOPS = 2;
const DEFAULT_MAX_WAKES = 50;
/** A sleep longer than this is almost certainly a mistake; a run that must wait longer can sleep again when it wakes. */
const MAX_SLEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** What `RunService.create` takes besides the command, for runs that something other than a person starts. */
export interface CreateRunOptions {
  idempotencyKey?: string;
  /** Who started the run; a person's run is `manual`. */
  trigger?: Run['trigger'];
  /** Run this exact version of the pack (a schedule pinned to a commit) instead of the current one. */
  packSha?: string;
  /**
   * What the trigger carried (a webhook body, an event). Kept in the run's params under `trigger`, and left out of the
   * check against the pack's input schema because the pack did not ask for it.
   */
  triggerData?: Record<string, unknown>;
  /** Where the run's agents are asked to go (a schedule's machine, or a hosted fallback). Absent: the default placement. */
  target?: RunTarget;
}
const DEFAULT_DELEGATION = 'native' as const;

/** Most queued runs started in one step; a longer queue is worked through in several. */
const PROMOTE_BATCH = 100;

export class RunService {
  /** The queue being worked through, so promotions never overlap. */
  private promoting: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly c: Ctx,
    private readonly quotas: QuotaService,
    /** Starts the orchestrator of a run that left the queue; the engine only moves it out of `queued`. */
    private readonly startRun?: (run: Run) => Promise<void>,
  ) {}

  /** What the engine wires in so a run paused for an absent runner is only resumed once the runner is back (ADR-0035). */
  hooks: {
    beforeResume?: (run: Run) => Promise<void>;
    /** Answers an open budget question with "raise the cap to this", when a person raised the cap on the run itself. */
    capRaised?: (decisionId: string, max: number, actor: ActorRef) => Promise<void>;
  } = {};

  /** Creates a run in `planning`. Idempotent per key. */
  async create(cmd: CreateRun, actor: ActorRef, opts: CreateRunOptions = {}): Promise<Run> {
    const { c } = this;
    const pack = await c.p.packs.get(cmd.packId, opts.packSha);
    if (!pack)
      throw new DomainError('not_found', `Pack ${cmd.packId} not found`, { packId: cmd.packId });
    // What the pack declares it needs is checked here, so every caller gets the same answer as the New Run form.
    const inputs = checkPackInputs(pack.inputsSchema, cmd.input.params);
    if (!inputs.ok)
      throw new DomainError('input_required', 'The input does not match what this pack asks for', {
        errors: inputs.errors,
      });
    const attached = await this.checkAttachments(cmd.input.attachments);
    const orch = {
      ...(c.policy.defaultOrchestrator ?? {
        definitionId: 'orchestrator/default',
        backend: 'a2a-claude',
      }),
      ...cmd.orchestrator,
      delegation: cmd.orchestrator?.delegation ?? c.policy.defaultDelegation ?? DEFAULT_DELEGATION,
    } as Run['orchestrator'];
    const graph = pack.agents ? c.p.graphs?.resolve(pack, c.p.orgId) : undefined;
    if (graph) {
      // A graph pack names its own orchestrator, so what the run records is what will really start, and the policy applies
      // to every agent Krama will start for it. A caller cannot swap the orchestrator of a graph yet: say so, not ignore it.
      if (cmd.orchestrator?.backend || cmd.orchestrator?.model || cmd.orchestrator?.definitionId)
        throw new DomainError(
          'invalid_option',
          'This pack declares its own agents, so its orchestrator backend and model cannot be overridden yet',
          {
            errors: [
              { field: 'orchestrator', message: 'overrides are not supported for a graph pack' },
            ],
          },
        );
      orch.backend = graph.root.backend;
      if (graph.root.model) orch.model = graph.root.model;
      else delete orch.model;
      for (const backend of graph.backends) assertBackendAllowed(backend, c.policy.allowedBackends);
    } else assertBackendAllowed(orch.backend, c.policy.allowedBackends);

    // Where each agent will run is decided before the run exists, so a run that cannot be placed is refused with the
    // reason instead of failing at its first agent.
    const placement = await this.placeAgents(cmd, actor, pack, orch, opts);
    // What the organisation's setting for the pack says now is what the run keeps: a later change is for later runs.
    const sandboxSetting = await c.p.packSandbox?.(c.p.orgId, pack);

    const created = await c.p.store.transaction(async (tx) => {
      if (opts.idempotencyKey) {
        const prior = await tx.runs.findByIdempotencyKey(opts.idempotencyKey);
        if (prior) return { run: prior.value.run, fresh: false };
      }
      // The organisation's limits decide, in this transaction, whether the run starts, waits for a slot or is refused.
      const admission = await this.quotas.admitNewRun(tx);
      const queued = admission.action === 'queue' ? admission : undefined;
      const now = nowIso(c);
      const run: Run = {
        id: c.p.ids.next('run'),
        title: cmd.title ?? titleFromText(cmd.input.text) ?? pack.name,
        input: opts.triggerData
          ? {
              ...cmd.input,
              params: { ...cmd.input.params, trigger: opts.triggerData },
            }
          : cmd.input,
        pack: { id: pack.id, version: pack.version, sha: pack.source.sha },
        ...(cmd.projectId ? { projectId: cmd.projectId } : {}),
        ...(cmd.workItem ? { workItem: cmd.workItem } : {}),
        status: queued ? 'queued' : 'planning',
        ...(queued ? { statusReason: queued.message } : {}),
        mode: cmd.mode ?? 'review',
        orchestrator: orch,
        budget: {
          max: { amount: cmd.budget?.max ?? c.policy.defaultBudgetUsd ?? 40, currency: 'USD' },
          spent: null,
          warnAtPct: 80,
          onExceed: 'pause',
        },
        ...(placement ? { placement } : {}),
        ...(sandboxSetting ? { sandbox: { setting: sandboxSetting, agents: {} } } : {}),
        currentPhaseIds: [],
        pendingDecisions: 0,
        trigger: opts.trigger ?? { type: 'manual' },
        ...(opts.target ? { target: opts.target } : {}),
        labels: cmd.labels ?? [],
        createdBy: actor,
        createdAt: now,
        updatedAt: now,
        links: {},
        // A pack without a methodology has no phases of its own: one implicit phase until the orchestrator plans (D16).
        phases: (pack.methodology?.phases ?? []).map((t) => ({
          id: t.id,
          label: t.label,
          ...(t.kind ? { kind: t.kind } : {}),
          agentRoles: t.roles,
          dependsOn: t.dependsOn,
          ...(t.parallel ? { parallel: true } : {}),
          status: 'pending' as const,
          iteration: 0,
        })),
      };
      if (run.phases?.length === 0) run.phases = [implicitPhase()];
      await tx.runs.put({
        run,
        loops: {},
        ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      });
      await audit(
        c,
        tx,
        actor,
        'run.created',
        { type: 'run', id: run.id },
        queued ? { queued: true, limit: queued.limit, position: queued.position } : undefined,
      );
      return { run, fresh: true };
    });
    // After the commit: the event log may use its own connection, and a rolled-back run must not announce itself.
    if (created.fresh) {
      // What the person asked for is the first thing on the run's record.
      await transcribe(c, {
        runId: created.run.id,
        actor: auditActorOf(actor),
        kind: 'message.user',
        source: 'api',
        sourceEventId: `run.created:${created.run.id}`,
        payload: {
          input: created.run.input,
          title: created.run.title,
          pack: created.run.pack,
          mode: created.run.mode,
          orchestrator: created.run.orchestrator,
          ...(created.run.projectId ? { projectId: created.run.projectId } : {}),
          ...(created.run.workItem ? { workItem: created.run.workItem } : {}),
          budget: created.run.budget.max,
        },
      });
      // The files are named, never carried: the bytes stay in the artifact store.
      await publish(
        c,
        [
          runEvent(
            created.run,
            'run.created',
            attached.length
              ? {
                  attachments: attached.map((a) => ({
                    id: a.id,
                    name: a.name,
                    mediaType: a.mediaType,
                    size: a.size,
                  })),
                }
              : {},
          ),
        ],
        actor,
      );
      // A run that waits is told so; a slot may also have opened since it was counted.
      if (created.run.status === 'queued') this.kickQueue();
    }
    return created.run;
  }

  /** Asks the placement planner where the run's agents go. `undefined` when there is none; a refusal throws with the reasons. */
  private async placeAgents(
    cmd: CreateRun,
    actor: ActorRef,
    pack: Pack,
    orchestrator: Run['orchestrator'],
    opts: CreateRunOptions,
  ): Promise<Run['placement']> {
    const { c } = this;
    const planner = c.p.placement;
    if (!planner) {
      if (cmd.placement)
        throw new DomainError('invalid_option', 'This server does not place agents yet', {
          errors: [{ field: 'placement', message: 'placement is not available' }],
        });
      return undefined;
    }
    // A schedule's target is a placement request like any other: its machine, or the hosted sandbox it fell back to.
    const fromTarget: PlacementRequest | undefined = opts.target
      ? { default: opts.target.type === 'hosted' ? 'hosted' : { runner: opts.target.runnerId } }
      : undefined;
    const { request, outcome } = await planner.plan({
      orgId: c.p.orgId,
      pack,
      request: cmd.placement ?? fromTarget,
      orchestrator,
      caller: actor,
    });
    // A run a schedule, a webhook or an event starts is not refused because a runner is away: its agents wait for the runner
    // as they always did (a schedule that targets a machine is held before it gets here, ADR-0035).
    const unattended =
      !!opts.trigger && ['schedule', 'webhook', 'event'].includes(opts.trigger.type);
    if (!outcome.ok && outcome.runnerOffline && unattended) return undefined;
    // Nor because a login ran out: refusing it would stop its schedule for good. The run is made, and says what to do
    // when its first agent cannot start.
    if (!outcome.ok && outcome.ifSignedIn && unattended)
      return { request, agents: outcome.ifSignedIn, decidedAt: nowIso(c) };
    if (!outcome.ok)
      throw new DomainError('placement_refused', outcome.refusals.map((r) => r.message).join(' '), {
        refusals: outcome.refusals,
      });
    return { request, agents: outcome.agents, decidedAt: nowIso(c) };
  }

  /** The files a run is created with must exist and stay within the limits; the error names the field. */
  private async checkAttachments(ids: readonly string[] | undefined): Promise<Artifact[]> {
    if (!ids || ids.length === 0) return [];
    const { c } = this;
    const field = 'input.attachments';
    const fail = (message: string): never => {
      throw new DomainError('invalid_option', message, { errors: [{ field, message }] });
    };
    const maxPerRun = c.policy.attachments?.maxPerRun ?? DEFAULT_MAX_ATTACHMENTS;
    const maxTotal = c.policy.attachments?.maxTotalBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    if (ids.length > maxPerRun) fail(`A run takes at most ${maxPerRun} attachments`);
    if (new Set(ids).size !== ids.length) fail('An attachment is listed twice');
    const found: Artifact[] = [];
    for (const id of ids) {
      const a = await c.p.artifacts.get(id);
      if (!a) fail(`Attachment ${id} does not exist`);
      found.push(a!);
    }
    const total = found.reduce((n, a) => n + a.size, 0);
    if (total > maxTotal)
      fail(`The attachments add up to ${total} bytes; a run takes at most ${maxTotal}`);
    return found;
  }

  /**
   * Starts the queued runs that now have a slot, oldest first, and hands each to the orchestrator. Called when a run ends,
   * when the limits change and when the server starts; safe to call at any time and from several places at once.
   */
  promoteQueued(): Promise<Run[]> {
    const next = this.promoting.catch(() => undefined).then(() => this.promoteNow());
    this.promoting = next;
    return next;
  }

  /** Starts promotion without waiting for it; `settled()` waits for what was started. */
  kickQueue(): void {
    void this.promoteQueued().catch(() => undefined);
  }

  /** Resolves when the promotion in progress, if any, is done. */
  async settled(): Promise<void> {
    await this.promoting.catch(() => undefined);
  }

  private async promoteNow(): Promise<Run[]> {
    const { c } = this;
    const all: Run[] = [];
    for (;;) {
      const batch = await c.p.store.transaction(async (tx) => {
        if ((await tx.runs.count(['queued'])) === 0) return [];
        await tx.counters.lock();
        const { limits } = await this.quotas.limits(tx);
        const room = freeSlots(limits, await tx.runs.count(SLOT_STATUSES));
        if (room <= 0) return [];
        const { items } = await tx.runs.list({
          status: ['queued'],
          oldestFirst: true,
          limit: Math.min(room, PROMOTE_BATCH),
        });
        const out: Run[] = [];
        for (const item of items) {
          const rec: RunRecord = structuredClone(item.value);
          rec.run.status = transitionRun(rec.run.status, 'dequeue');
          delete rec.run.statusReason;
          rec.run.updatedAt = nowIso(c);
          await tx.runs.put(rec, item.version);
          await audit(c, tx, SYSTEM, 'run.dequeued', { type: 'run', id: rec.run.id });
          out.push(rec.run);
        }
        return out;
      });
      if (batch.length === 0) break;
      await publish(
        c,
        batch.map((r) => runEvent(r, 'run.updated', { dequeued: true })),
        SYSTEM,
      );
      for (const run of batch) {
        if (!this.startRun) continue;
        try {
          await this.startRun(run);
        } catch (e) {
          const why = e instanceof Error ? e.message : 'unknown error';
          await this.fail(run.id, `Could not start the orchestrator: ${why}`, SYSTEM).catch(
            () => undefined,
          );
        }
      }
      all.push(...batch);
      if (batch.length < PROMOTE_BATCH) break;
    }
    return all;
  }

  /** `planning → running`; starts the phases that have no dependencies. */
  async plan(runId: string): Promise<Run> {
    const { c } = this;
    return this.mutate(runId, SYSTEM, (rec) => {
      const run = rec.run;
      run.status = transitionRun(run.status, 'plan_ok');
      run.startedAt = nowIso(c);
      const started = startReadyPhases(run, nowIso(c));
      // (A plan is made before any agent works, so there is nothing to hold here.)
      return [
        runEvent(run, 'run.planned', { phases: (run.phases ?? []).map((p) => p.id) }),
        ...started,
      ];
    });
  }

  /**
   * The orchestrator declares (or revises) the run's phases (D16). The first plan replaces the implicit phase; a later one
   * may add, drop or reorder phases that have not started but cannot rewrite those that have. Phases that are ready start
   * at once, and any final approval already given no longer counts, because there may be new work to approve.
   */
  async setPlan(runId: string, plan: readonly PlanPhase[], actor: ActorRef = SYSTEM): Promise<Run> {
    const { c } = this;
    validatePlan(plan);
    return this.mutate(runId, actor, async (rec, tx) => {
      const run = rec.run;
      if (run.status !== 'planning' && run.status !== 'running')
        throw new DomainError(
          'invalid_transition',
          `The run is ${run.status}; a plan can only be set while it is planning or running`,
        );
      const pack = await c.p.packs.get(run.pack.id, run.pack.sha);
      if (pack?.methodology)
        throw new DomainError(
          'invalid_option',
          'This pack declares its own phases, so the plan cannot be changed',
        );
      run.phases = applyPlan(run.phases ?? [], plan);
      delete rec.finalApproved;
      const now = nowIso(c);
      const events: DomainEvent[] = [
        runEvent(run, 'run.planned', {
          phases: run.phases.map((p) => p.id),
          replanned: run.status === 'running',
        }),
      ];
      if (run.status === 'running')
        events.push(...startReadyPhases(run, now), ...(await finishRun(c, rec, tx, pack, now)));
      await audit(c, tx, actor, 'run.planned', { type: 'run', id: runId }, { phases: plan.length });
      return events;
    });
  }

  /**
   * What the orchestrator last said to the person, shown with the run. It is a note, not state: it can be set on a run
   * that has already ended, because the closing report is usually written just after the last approval.
   */
  setSummary(runId: string, summary: string, actor: ActorRef = SYSTEM): Promise<Run> {
    return this.mutate(runId, actor, (rec) => {
      if (rec.run.summary === summary) return [];
      rec.run.summary = summary;
      return [runEvent(rec.run, 'run.updated')];
    });
  }

  /**
   * A person asks for more on a run that finished. The run is running again, with one new phase for what they asked; its
   * files, artifacts, spend and budget are the ones it already has. In review mode it needs a final approval again.
   */
  async followUp(runId: string, text: string, actor: ActorRef): Promise<Run> {
    const { c } = this;
    return this.mutate(runId, actor, async (rec, tx) => {
      const run = rec.run;
      if (run.status !== 'completed')
        throw new DomainError(
          'invalid_transition',
          `A run that is ${run.status} cannot take a follow-up; only a completed run can`,
          { from: run.status },
        );
      const { spent, max } = run.budget;
      if (!rec.capWaived && spent && max.amount > 0 && spent.amount >= max.amount)
        throw new DomainError(
          'budget_exceeded',
          'This run has used its whole budget. Raise the cap, or start a new run',
        );
      const now = nowIso(c);
      const n = (run.followUps?.length ?? 0) + 1;
      const phase: Phase = {
        id: `follow-up-${n}`,
        label: `Follow-up ${n}`,
        status: 'active',
        iteration: 1,
        dependsOn: [],
        agentRoles: [],
        startedAt: now,
      };
      run.phases = [...(run.phases ?? []), phase];
      run.status = transitionRun(run.status, 'reopen');
      run.currentPhaseIds = [phase.id];
      run.followUps = [...(run.followUps ?? []), { text, by: actor, at: now, phaseId: phase.id }];
      delete run.endedAt;
      delete run.statusReason;
      delete rec.finalApproved;
      await audit(c, tx, actor, 'run.follow_up', { type: 'run', id: runId }, { phaseId: phase.id });
      return [runEvent(run, 'run.updated')];
    });
  }

  /**
   * Finishes a run that has nothing left to do: every phase is done and the orchestrator has said all it had to. It
   * completes, or waits for its final approval. Any other run is left as it is.
   */
  async finish(runId: string): Promise<Run> {
    const { c } = this;
    const pack = await this.packOf(runId);
    return this.mutate(runId, SYSTEM, (rec, tx) => finishRun(c, rec, tx, pack, nowIso(c)));
  }

  /**
   * The pack a run is of, read before a transaction is opened: on a server that has not loaded its packs yet this reads
   * the database, and a query outside an open transaction waits for it to end.
   */
  private async packOf(runId: string): Promise<Pack | undefined> {
    const run = (await this.c.p.store.runs.get(runId))?.value.run;
    return run && this.c.p.packs.get(run.pack.id, run.pack.sha);
  }

  /** Parks a run that cannot continue without a person (e.g. the orchestrator gave up). Resumable. */
  block(runId: string, reason: string, actor: ActorRef = SYSTEM): Promise<Run> {
    return this.mutate(runId, actor, (rec) => {
      rec.run.status = transitionRun(rec.run.status, 'block');
      rec.run.statusReason = reason;
      return [runEvent(rec.run, 'run.updated')];
    });
  }

  /** Ends a run as failed (unrecoverable). */
  fail(runId: string, reason: string, actor: ActorRef = SYSTEM): Promise<Run> {
    return this.mutate(runId, actor, (rec) => {
      rec.run.status = transitionRun(rec.run.status, 'fail');
      rec.run.statusReason = reason;
      rec.run.endedAt = nowIso(this.c);
      return [runEvent(rec.run, 'run.failed')];
    });
  }

  /**
   * Changes what a person may change on a run: its title, labels, mode and budget cap. `expectedVersion` makes the
   * change conditional on the version the caller last saw (`VersionConflictError` otherwise).
   */
  async update(
    runId: string,
    patch: RunPatch,
    actor: ActorRef,
    expectedVersion?: number,
  ): Promise<{ run: Run; version: number }> {
    const { c } = this;
    const out = await c.p.store.transaction(async (tx) => {
      const cur = await loadRun(tx, runId);
      if (expectedVersion !== undefined && cur.version !== expectedVersion)
        throw new VersionConflictError(runId, expectedVersion, cur.version);
      const rec: RunRecord = structuredClone(cur.value);
      const run = rec.run;
      if (patch.title !== undefined) run.title = patch.title;
      if (patch.labels !== undefined) run.labels = [...new Set(patch.labels)];
      if (patch.mode !== undefined) run.mode = patch.mode;
      if (patch.budget) {
        run.budget.max = { amount: patch.budget.max, currency: 'USD' };
        rec.warned = false; // the warning fires again against the new cap
      }
      // A cap lowered to or below what was spent is reached now, not at the next report.
      const held = patch.budget ? await holdForBudget(c, tx, rec) : [];
      run.updatedAt = nowIso(c);
      const saved = await tx.runs.put(rec, cur.version);
      if (isTerminalRun(run.status)) await releaseRunJobs(tx, runId);
      const changed = Object.keys(patch).filter((k) => patch[k as keyof RunPatch] !== undefined);
      await audit(c, tx, actor, 'run.updated', { type: 'run', id: runId }, { changed });
      let answers: string | undefined;
      if (patch.budget && !isTerminalRun(run.status) && !budgetForbids(rec)) {
        const { items } = await tx.decisions.list({ runId, status: ['pending'] });
        answers = items.find((i) => i.value.decision.kind === 'budget')?.value.decision.id;
      }
      return {
        run: saved.value.run,
        version: saved.version,
        events: [...held, runEvent(run, 'run.updated', { changed })],
        answers,
      };
    });
    await publish(c, out.events, actor);
    if (out.answers && patch.budget && this.hooks.capRaised) {
      await this.hooks.capRaised(out.answers, patch.budget.max, actor);
      const cur = await loadRun(c.p.store, runId);
      return { run: cur.value.run, version: cur.version };
    }
    return { run: out.run, version: out.version };
  }

  pause(runId: string, actor: ActorRef): Promise<Run> {
    return this.control(runId, actor, 'pause', 'run.updated', 'Paused');
  }
  /**
   * Continues a paused, interrupted, blocked or sleeping run. `context` is what the person who resumed it wants the
   * orchestrator to know; it goes on the run's transcript once the run is going again (the runner hands it on).
   */
  async resume(runId: string, actor: ActorRef, opts: { context?: string } = {}): Promise<Run> {
    // A run paused because its runner stayed away: the runner must be back, and what waited for it is settled first, so
    // the orchestrator that is woken sees the steps as they are.
    const cur = (await this.c.p.store.runs.get(runId))?.value.run;
    if (cur?.runner?.pause) await this.hooks.beforeResume?.(cur);
    const context = opts.context?.trim();
    const run = await this.control(
      runId,
      actor,
      'resume',
      'run.updated',
      undefined,
      context ? { withContext: true } : undefined,
    );
    if (context)
      await transcribe(this.c, {
        runId,
        actor: auditActorOf(actor),
        kind: 'message.user',
        source: 'api',
        payload: { resume: true, context },
      });
    return run;
  }

  /**
   * Records where the run's runner stands (`undefined`: it is back to normal and the record goes). Quiet for a run that is
   * over. Publishes `run.updated`, so a screen that shows the run hears it.
   */
  async noteRunner(runId: string, runner: RunRunner | undefined): Promise<Run | undefined> {
    const cur = await this.c.p.store.runs.get(runId);
    if (!cur || isTerminalRun(cur.value.run.status)) return undefined;
    if (!runner && !cur.value.run.runner) return cur.value.run;
    return this.mutate(runId, SYSTEM, (rec) => {
      if (runner) rec.run.runner = runner;
      else delete rec.run.runner;
      return [runEvent(rec.run, 'run.updated', { runner: runner ?? null })];
    });
  }

  /**
   * Records that an agent of the run waits for its owner to approve it on the runner's machine (`undefined`: it was
   * answered, or the wait ended, and the record goes). Quiet for a run that is over. Publishes `run.updated`.
   */
  async noteConsent(runId: string, consent: RunConsent | undefined): Promise<Run | undefined> {
    const cur = await this.c.p.store.runs.get(runId);
    if (!cur || isTerminalRun(cur.value.run.status)) return undefined;
    if (!consent && !cur.value.run.consent) return cur.value.run;
    return this.mutate(runId, SYSTEM, (rec) => {
      if (consent) rec.run.consent = consent;
      else delete rec.run.consent;
      return [runEvent(rec.run, 'run.updated', { consent: consent ?? null })];
    });
  }

  /**
   * An agent of a run nobody is watching needs its owner to approve it on the machine, which nobody can do while the run
   * goes on. The run is not held for it: the agent was refused, and the owner is told through the notifier what to do
   * (`run.approval_needed_unattended`). Quiet for a run that is over.
   */
  async noteUnattendedApproval(
    runId: string,
    info: { name: string; machine?: string; code: string; message: string },
  ): Promise<void> {
    const cur = await this.c.p.store.runs.get(runId as Run['id']);
    if (!cur || isTerminalRun(cur.value.run.status)) return;
    await publish(
      this.c,
      [
        runEvent(cur.value.run, 'run.approval_needed_unattended', {
          title: cur.value.run.title,
          agent: info.name,
          ...(info.machine ? { machine: info.machine } : {}),
          code: info.code,
          message: info.message,
        }),
      ],
      SYSTEM,
    );
  }

  /**
   * Records how an agent of the run was started: sandboxed or not, and why, as its runner reported it. Quiet for a run
   * that is over, and when nothing changed. Publishes `run.updated`.
   */
  async noteSandbox(
    runId: string,
    agentKey: string,
    did: { enabled: boolean; reason: string },
  ): Promise<Run | undefined> {
    const cur = await this.c.p.store.runs.get(runId);
    if (!cur || isTerminalRun(cur.value.run.status)) return undefined;
    const known = cur.value.run.sandbox?.agents[agentKey];
    if (known && known.enabled === did.enabled && known.reason === did.reason) return cur.value.run;
    return this.mutate(runId, SYSTEM, (rec) => {
      rec.run.sandbox = {
        setting: rec.run.sandbox?.setting ?? 'on',
        agents: { ...rec.run.sandbox?.agents, [agentKey]: { ...did } },
      };
      return [runEvent(rec.run, 'run.updated', { sandbox: rec.run.sandbox })];
    });
  }

  /**
   * Records where the run's agents run, decided again because a runner they were placed on is gone for good (ADR-0035).
   * Quiet for a run that is over. Publishes `run.updated`.
   */
  async notePlacement(
    runId: string,
    placement: NonNullable<Run['placement']>,
  ): Promise<Run | undefined> {
    const cur = await this.c.p.store.runs.get(runId);
    if (!cur || isTerminalRun(cur.value.run.status)) return undefined;
    return this.mutate(runId, SYSTEM, (rec) => {
      rec.run.placement = placement;
      return [runEvent(rec.run, 'run.updated', { placement })];
    });
  }

  /**
   * The run's runner stayed away past the grace period: the run is paused, with the reason and what a person can do. Does
   * nothing for a run that is not running (a person may have paused or stopped it already). The owner is told through the
   * notifier (`run.paused_runner_away`).
   */
  async pauseForRunner(runId: string, runner: RunRunner, reason: string): Promise<Run | undefined> {
    const cur = await this.c.p.store.runs.get(runId);
    const status = cur?.value.run.status;
    if (status !== 'running' && status !== 'planning') return undefined;
    return this.mutate(runId, SYSTEM, async (rec, tx) => {
      rec.run.status = transitionRun(rec.run.status, 'pause');
      rec.run.statusReason = reason;
      rec.run.runner = runner;
      await audit(this.c, tx, SYSTEM, 'run.pause', { type: 'run', id: runId }, { reason });
      return [
        runEvent(rec.run, 'run.updated', { runner }),
        runEvent(rec.run, 'run.paused_runner_away', {
          runnerId: runner.id,
          graceMs: runner.graceMs,
          options: runner.pause?.options ?? [],
        }),
      ];
    });
  }

  /**
   * The run goes to sleep until `until` (an ISO time between now and 30 days ahead), leaving itself a note. A wake-up job
   * brings it back; a person can resume it earlier. The number of wake-ups per run is capped (`maxWakes`).
   */
  async sleep(
    runId: string,
    input: { until: string; note?: string },
    actor: ActorRef,
  ): Promise<Run> {
    const { c } = this;
    needJobs(c.p.store);
    const at = new Date(input.until);
    if (Number.isNaN(at.getTime()))
      throw new DomainError('invalid_option', `"${input.until}" is not a time`, {
        errors: [{ field: 'until', message: 'must be an ISO-8601 time' }],
      });
    const now = c.p.clock.now().getTime();
    if (at.getTime() <= now)
      throw new DomainError('invalid_option', 'The wake-up time must be in the future', {
        errors: [{ field: 'until', message: 'must be in the future' }],
      });
    if (at.getTime() - now > MAX_SLEEP_MS)
      throw new DomainError('invalid_option', 'A run cannot sleep for more than 30 days at once', {
        errors: [{ field: 'until', message: 'must be within 30 days' }],
      });
    const until = at.toISOString();
    return this.mutate(runId, actor, async (rec, tx) => {
      const run = rec.run;
      // The state is checked first so a run that cannot sleep says why, not that it ran out of wake-ups.
      run.status = transitionRun(run.status, 'sleep');
      const wakes = rec.wakes ?? 0;
      const max = c.policy.maxWakes ?? DEFAULT_MAX_WAKES;
      if (wakes >= max)
        throw new DomainError('wake_cap_reached', `This run has been woken ${max} times already`, {
          wakes,
          max,
        });
      delete run.statusReason;
      run.wake = { at: until, count: wakes, ...(input.note ? { note: input.note } : {}) };
      // One wake-up at a time: a new sleep replaces the one before it.
      await cancelWakeJobs(tx, runId);
      await needJobs(tx).enqueue({
        kind: 'run.wake',
        dueAt: until,
        payload: { runId, ...(input.note ? { note: input.note } : {}) },
        owner: `run:${runId}`,
        dedupeKey: `wake:${runId}:${until}`,
      });
      await audit(c, tx, actor, 'run.sleep', { type: 'run', id: runId }, { until, wakes });
      return [
        runEvent(run, 'run.waiting', {
          until,
          count: wakes,
          ...(input.note ? { note: input.note } : {}),
        }),
      ];
    });
  }

  /**
   * Wakes a sleeping run. Anything but `waiting` changes nothing and returns the run, so a late or repeated wake-up job is
   * harmless.
   */
  async wake(
    runId: string,
    actor: ActorRef = SYSTEM,
    opts: { reason?: string } = {},
  ): Promise<Run> {
    const { c } = this;
    const out = await c.p.store.transaction(async (tx) => {
      const cur = await loadRun(tx, runId);
      if (cur.value.run.status !== 'waiting') return { run: cur.value.run, events: [] };
      const rec: RunRecord = structuredClone(cur.value);
      const events = await this.wakeUp(rec, tx, 'wake', opts.reason ?? 'due');
      events.push(...(await holdForBudget(c, tx, rec)));
      rec.run.updatedAt = nowIso(c);
      await tx.runs.put(rec, cur.version);
      await audit(
        c,
        tx,
        actor,
        'run.wake',
        { type: 'run', id: runId },
        { reason: opts.reason ?? 'due' },
      );
      return { run: rec.run, events };
    });
    await publish(c, out.events, actor);
    return out.run;
  }

  /**
   * Job handler for `run.wake`. Safe to repeat. A job older than the sleep the run is in now (the person resumed it early
   * and it slept again) is ignored, so it cannot cut the new sleep short.
   */
  async handleWakeJob(job: Job): Promise<void> {
    const runId = job.payload.runId;
    if (typeof runId !== 'string') throw new Error('run.wake job has no runId');
    const cur = await this.c.p.store.runs.get(runId);
    if (!cur) return;
    const wake = cur.value.run.wake;
    if (wake && Date.parse(job.dueAt) < Date.parse(wake.at)) return;
    await this.wake(runId, SYSTEM, { reason: 'timer' });
  }

  /** The bookkeeping of a wake-up, however it came: back to `running`, the sleep cleared, the wake counted. */
  private async wakeUp(
    rec: RunRecord,
    tx: Store,
    trigger: 'wake' | 'resume',
    reason: string,
  ): Promise<DomainEvent[]> {
    const run = rec.run;
    run.status = transitionRun(run.status, trigger);
    delete run.statusReason;
    // The sleep began when the run was last written (the sleep itself); nothing else touches a waiting run.
    const sleptMs = Math.max(0, this.c.p.clock.now().getTime() - Date.parse(run.updatedAt));
    const note = run.wake?.note;
    delete run.wake;
    rec.wakes = (rec.wakes ?? 0) + 1;
    await cancelWakeJobs(tx, run.id);
    return [runEvent(run, 'run.woken', { note, sleptMs, reason })];
  }
  async stop(runId: string, actor: ActorRef, reason?: string): Promise<Run> {
    return this.control(runId, actor, 'stop', 'run.stopped', reason ?? 'Stopped');
  }

  /**
   * On engine start: runs left `running` are marked `interrupted` (durable state makes resuming safe). With several
   * servers, `mine` says which runs this one may take: a run another server drives is left alone.
   */
  async markInterrupted(mine?: (runId: string) => Promise<boolean>): Promise<string[]> {
    const { c } = this;
    const { items } = await c.p.store.runs.list({ status: ['running', 'planning'] });
    const ids: string[] = [];
    for (const { value } of items) {
      if (mine && !(await mine(value.run.id))) continue;
      await this.mutate(value.run.id, SYSTEM, (rec) => {
        rec.run.status = transitionRun(rec.run.status, 'interrupt');
        rec.run.statusReason = 'Engine restarted; resume to continue';
        return [runEvent(rec.run, 'run.updated')];
      });
      ids.push(value.run.id);
    }
    return ids;
  }

  /**
   * Records the evaluator/orchestrator's verdict for an active phase and applies it:
   * accept (gate or advance), revise (loop with an engine-enforced cap), skip downstream, or halt.
   */
  async recordPhaseOutcome(
    runId: string,
    phaseId: string,
    outcome: PhaseOutcome,
    opts: { human?: boolean } = {},
  ): Promise<Run> {
    const { c } = this;
    return this.mutate(runId, SYSTEM, async (rec, tx) => {
      const run = rec.run;
      const phase = findPhase(run, phaseId);
      if (phase.status !== 'active')
        throw new DomainError(
          'invalid_transition',
          `Phase ${phaseId} is ${phase.status}, not active`,
          { phaseId },
        );
      phase.outcome = outcome;
      const events: DomainEvent[] = [phaseEvent(run, 'phase.outcome', phase, { outcome })];

      const roles = new Map((run.phases ?? []).map((p) => [p.id, p.agentRoles]));
      const target = outcome.loopTarget ?? phaseId;
      const pack = await c.p.packs.get(run.pack.id, run.pack.sha);
      const rule = pack?.methodology?.evaluators.find(
        (r) =>
          (roles.get(phaseId) ?? []).includes(r.evaluator) &&
          (roles.get(target) ?? []).includes(r.producer),
      );
      const step = evaluate(new Map(Object.entries(rec.loops)), {
        phaseId,
        outcome,
        maxLoops: rule?.maxLoops ?? c.policy.defaultMaxLoops ?? DEFAULT_MAX_LOOPS,
        ...(opts.human ? { human: true } : {}),
      });
      rec.loops = Object.fromEntries(step.counts);

      const v = step.verdict;
      switch (v.action) {
        case 'accept':
          events.push(...(await this.completeOrGate(rec, phaseId, tx)));
          break;
        case 'revise':
          events.push(...reopenForLoop(run, phaseId, v.target, nowIso(c)));
          events.push(
            phaseEvent(run, 'phase.looped', findPhase(run, phaseId), {
              from: phaseId,
              to: v.target,
              iteration: v.iteration,
              ...(outcome.findings ? { findings: outcome.findings } : {}),
            }),
          );
          events.push(...startReadyPhases(run, nowIso(c)));
          break;
        case 'skip_downstream':
          for (const d of downstream(run, phaseId))
            if (d.status === 'pending') d.status = transitionPhase('pending', 'skip');
          events.push(...(await this.completeOrGate(rec, phaseId, tx)));
          break;
        case 'halt': {
          phase.status = transitionPhase(phase.status, 'fail');
          phase.endedAt = nowIso(c);
          run.status = transitionRun(run.status, 'block');
          run.statusReason = v.reason;
          events.push(
            phaseEvent(run, 'phase.failed', phase, { reason: v.reason }),
            runEvent(run, 'run.updated'),
          );
          break;
        }
      }
      return events;
    });
  }

  /** After an accepted phase: raise the methodology's required gates, or complete and move on. */
  private async completeOrGate(
    rec: RunRecord,
    phaseId: string,
    tx: import('../ports/index.js').Store,
  ): Promise<DomainEvent[]> {
    const { c } = this;
    const run = rec.run;
    const phase = findPhase(run, phaseId);
    const pack = await c.p.packs.get(run.pack.id, run.pack.sha);
    const gates = pack?.methodology
      ? requiredGatesAfter(pack.methodology, phaseId, { mode: run.mode })
      : [];
    const events: DomainEvent[] = [];
    if (gates.length > 0) {
      phase.status = transitionPhase(phase.status, 'await_decision');
      run.status = transitionRun(run.status, 'await_decision');
      for (const g of gates) {
        const rec2 = gateDecision(c, run, phase, g);
        await tx.decisions.put(rec2);
        events.push({
          type: 'decision.requested',
          subject: { type: 'decision', id: rec2.decision.id },
          runId: run.id,
          data: { kind: rec2.decision.kind, title: rec2.decision.title },
        });
      }
      run.pendingDecisions += gates.length;
      events.push(
        phaseEvent(run, 'phase.outcome', phase, { awaiting: gates.map((g) => g.label) }),
        runEvent(run, 'run.updated'),
      );
      return events;
    }
    phase.status = transitionPhase(phase.status, 'complete');
    phase.endedAt = nowIso(c);
    events.push(phaseEvent(run, 'phase.completed', phase));
    events.push(
      ...startReadyPhases(run, nowIso(c)),
      ...(await finishRun(c, rec, tx, pack, nowIso(c))),
    );
    return events;
  }

  private async control(
    runId: string,
    actor: ActorRef,
    trigger: RunTrigger,
    type: 'run.updated' | 'run.stopped',
    reason?: string,
    detail?: Record<string, unknown>,
  ): Promise<Run> {
    const pack = trigger === 'resume' ? await this.packOf(runId) : undefined;
    return this.mutate(runId, actor, async (rec, tx) => {
      const run = rec.run;
      const events: DomainEvent[] = [];
      if (trigger === 'resume' && run.status === 'waiting') {
        // A person cutting a sleep short is an early wake-up.
        events.push(...(await this.wakeUp(rec, tx, 'resume', 'resumed by a person')));
        events.push(...(await holdForBudget(this.c, tx, rec)));
        await audit(this.c, tx, actor, `run.${trigger}`, { type: 'run', id: runId }, detail);
        return events;
      }
      run.status = transitionRun(run.status, trigger);
      if (trigger === 'resume') {
        delete run.statusReason;
        // Back to normal; a runner still away keeps its record so the run goes on showing it.
        if (run.runner && run.runner.state !== 'disconnected') delete run.runner;
        else if (run.runner) delete run.runner.pause;
        // A run paused while asleep has no wake-up to wait for any more.
        if (run.wake) {
          delete run.wake;
          await cancelWakeJobs(tx, runId);
        }
      } else if (reason) run.statusReason = reason;
      if (trigger === 'stop') {
        run.endedAt = nowIso(this.c);
        for (const { value } of (await tx.decisions.list({ runId, status: ['pending'] })).items) {
          await tx.decisions.put(
            {
              ...value,
              decision: { ...value.decision, status: 'canceled', resolvedAt: nowIso(this.c) },
            },
            (await tx.decisions.get(value.decision.id))?.version,
          );
        }
        run.pendingDecisions = 0;
      }
      if (trigger === 'resume') {
        // Resume does not get a run past its cap: it waits for the person to raise or waive it.
        events.push(...(await holdForBudget(this.c, tx, rec)));
        // Nothing left to do but finish: every phase was done when it stopped.
        events.push(...(await finishRun(this.c, rec, tx, pack, nowIso(this.c))));
      }
      events.push(runEvent(run, type));
      await audit(this.c, tx, actor, `run.${trigger}`, { type: 'run', id: runId }, detail);
      return events;
    });
  }

  /** Loads, mutates, bumps `updatedAt`, saves with the optimistic version, then publishes the events. */
  async mutate(
    runId: string,
    actor: ActorRef,
    fn: (
      rec: RunRecord,
      tx: import('../ports/index.js').Store,
    ) => DomainEvent[] | Promise<DomainEvent[]>,
  ): Promise<Run> {
    const { c } = this;
    const { run, events } = await c.p.store.transaction(async (tx) => {
      const cur = await loadRun(tx, runId);
      const rec: RunRecord = structuredClone(cur.value);
      const evs = await fn(rec, tx);
      rec.run.updatedAt = nowIso(c);
      await tx.runs.put(rec, cur.version);
      // A run that ended has nothing left to wake or expire.
      if (isTerminalRun(rec.run.status)) await releaseRunJobs(tx, runId);
      return { run: rec.run, events: evs };
    });
    await publish(c, events, actor);
    return run;
  }
}

/** Cancels the pending wake-up jobs of a run (the wake-up that was replaced, or is no longer wanted). */
async function cancelWakeJobs(tx: Store, runId: string): Promise<void> {
  const jobs = tx.jobs;
  if (!jobs) return;
  const { items } = await jobs.list({
    owner: `run:${runId}`,
    kind: 'run.wake',
    status: ['pending', 'claimed'],
  });
  for (const j of items) await jobs.cancel(j.id);
}
