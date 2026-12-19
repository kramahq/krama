import type {
  ActorRef,
  AuditActor,
  DelegationMode,
  EventEnvelope,
  Phase,
  QuotaOverrides,
  Run,
} from '@kramahq/contract';
import { DomainError } from '../domain/errors.js';
import type { DomainEvent } from '../domain/events.js';
import type { HibernationPolicy } from '../domain/hibernation.js';
import type {
  EventDraft,
  JobQueue,
  Ports,
  RunRecord,
  Store,
  TranscriptWrite,
  Versioned,
} from '../ports/index.js';

/** Platform policy the engine enforces regardless of orchestrator quality. */
export interface Policy {
  /** Empty or undefined = no restriction. */
  allowedBackends?: readonly string[];
  /** Cap for automated evaluator loops when the pack names none (legacy default: 2). */
  defaultMaxLoops?: number;
  defaultBudgetUsd?: number;
  defaultOrchestrator?: { definitionId: string; backend: string; model?: string };
  /** How orchestrators reach their workers when the run does not say. Default `native`. */
  defaultDelegation?: DelegationMode;
  /** Budget raise multiplier when a person raises the cap without giving a number. */
  raiseFactor?: number;
  /** Most times one run may be woken by a trigger (default 50), so it cannot sleep and wake for ever. */
  maxWakes?: number;
  /** Limits on the files attached to one run. Defaults: `DEFAULT_MAX_ATTACHMENTS` files, `DEFAULT_MAX_ATTACHMENT_BYTES` in all. */
  attachments?: { maxPerRun?: number; maxTotalBytes?: number };
  /**
   * Limits per organisation (ADR-0036). `defaults` apply to every organisation except the built-in one of a local install,
   * quota by quota, unless the organisation has its own; absent means no limit.
   */
  quotas?: { defaults?: QuotaOverrides };
  /**
   * Hibernating runs that wait (ADR-0035): the deployment's policy, and what single organisations set differently
   * (`orgs`, by organisation id). Absent: the defaults of `DEFAULT_HIBERNATION`.
   */
  hibernation?: Partial<HibernationPolicy> & {
    orgs?: Record<string, Partial<HibernationPolicy>>;
  };
}

/** Most files one run may carry. */
export const DEFAULT_MAX_ATTACHMENTS = 20;
/** Most bytes all of one run's files may add up to (500 MB). */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 500 * 1000 * 1000;

export const SYSTEM: ActorRef = { type: 'system', id: 'engine', name: 'Engine' };

export interface Ctx {
  p: Ports;
  policy: Policy;
  /** Called after events that end a run are published: a slot may have opened for a queued run. Does not wait. */
  afterRunEnded?: () => void;
}

export const nowIso = (c: Ctx): string => c.p.clock.now().toISOString();

/** Appends domain events to the log and notifies; call after the transaction commits. */
export async function publish(
  c: Ctx,
  events: DomainEvent[],
  actor?: ActorRef,
): Promise<EventEnvelope[]> {
  const out: EventEnvelope[] = [];
  for (const e of events) {
    // A question put to a person (a gate, a budget cap, the orchestrator's own) is on record, in full, before anyone can see
    // it. The id is the same whichever path opened it, so a request already recorded by its caller is not recorded twice.
    if (e.type === 'decision.requested' && e.runId && c.p.transcript) {
      const d = await c.p.store.decisions.get(e.subject.id);
      if (d)
        await transcribe(c, {
          runId: e.runId,
          actor: actor ? auditActorOf(actor) : { type: 'system', id: 'engine' },
          kind: 'decision.requested',
          source: 'system',
          sourceEventId: `decision.requested:${e.subject.id}`,
          decisionId: e.subject.id,
          ...(d.value.decision.phaseId ? { phaseId: d.value.decision.phaseId } : {}),
          payload: { decision: d.value.decision },
        });
    }
    const env = await c.p.events.append({
      type: e.type,
      subject: e.subject,
      ...(e.runId ? { runId: e.runId as EventEnvelope['runId'] } : {}),
      ...(actor ? { actor } : {}),
      data: e.data,
    });
    out.push(env);
    if (notifies(e)) await c.p.notifier.notify(env);
    // A run nobody started by hand has nobody watching it: its owner hears how it ended.
    if (e.runId && RUN_END.has(e.type)) {
      const told = await unattendedOutcome(c, e);
      if (told) {
        const o = await c.p.events.append(told);
        out.push(o);
        await c.p.notifier.notify(o);
      }
    }
  }
  // A run that ended frees its slot: tell whoever starts the runs waiting for one (after the events are on the log).
  if (
    events.some(
      (e) => e.type === 'run.completed' || e.type === 'run.failed' || e.type === 'run.stopped',
    )
  )
    c.afterRunEnded?.();
  return out;
}

const RUN_END = new Set(['run.completed', 'run.failed', 'run.stopped']);

/** The offline reasons a schedule records when it skips a fire: a person wants to hear these (not `overlap` or `missed`). */
const SKIP_NOTIFIED = new Set(['offline', 'not_accepting', 'unknown_runner', 'wait_expired']);

/** Which events go to the notifier: what a person must act on, and what happened without anyone there. */
function notifies(e: DomainEvent): boolean {
  switch (e.type) {
    // A decision handed to other people: they have to hear it is theirs now.
    case 'decision.requested':
    case 'decision.reassigned':
    case 'budget.exceeded':
    case 'run.paused_runner_away':
    case 'run.approval_needed_unattended':
    case 'schedule.waiting':
    case 'schedule.hosted_fallback':
      return true;
    case 'schedule.skipped':
      return SKIP_NOTIFIED.has(String((e.data as { reason?: unknown } | undefined)?.reason));
    default:
      return false;
  }
}

/**
 * How a run that nobody started by hand ended (a schedule, a webhook, an event), as the event the notifier hears. Its owner
 * was not there, so it says what happened in a sentence and names the schedule when there is one.
 */
async function unattendedOutcome(c: Ctx, e: DomainEvent): Promise<EventDraft | undefined> {
  const rec = await c.p.store.runs.get(e.runId as Run['id']);
  const run = rec?.value.run;
  if (!run || run.trigger.type === 'manual' || run.trigger.type === 'api') return undefined;
  const outcome =
    e.type === 'run.completed' ? 'completed' : e.type === 'run.failed' ? 'failed' : 'stopped';
  return {
    type: 'run.unattended_outcome',
    subject: { type: 'run', id: run.id },
    runId: run.id,
    data: {
      outcome,
      title: run.title,
      trigger: run.trigger.type,
      ...(run.trigger.scheduleId ? { scheduleId: run.trigger.scheduleId } : {}),
      ...(run.statusReason ? { reason: run.statusReason } : {}),
      ...(run.summary ? { summary: run.summary } : {}),
      ...(run.runner?.id ? { runnerId: run.runner.id } : {}),
    },
  };
}

export async function audit(
  c: Ctx,
  tx: Store,
  actor: ActorRef,
  action: string,
  subject: { type: string; id: string },
  detail?: Record<string, unknown>,
): Promise<void> {
  const entry = {
    id: c.p.ids.next('aud'),
    at: nowIso(c),
    actor,
    action,
    subject,
    ...(detail ? { detail } : {}),
  };
  await tx.audit.append(entry);
  // The same fact goes on the hash-chained control record, in the same transaction when the store can do that, so the
  // record of who did what cannot be missing from a change that happened, or present for one that was rolled back.
  const ledger = tx.ledger ?? c.p.ledger;
  await ledger?.append({
    chain: 'control',
    actor: auditActorOf(actor),
    kind: action,
    source: actor.type === 'system' ? 'system' : 'api',
    // The audit entry's id makes a retry of the same action write nothing twice.
    sourceEventId: entry.id,
    ...(subject.type === 'run' ? { runId: subject.id } : {}),
    ...(subject.type === 'decision' ? { decisionId: subject.id } : {}),
    payload: {
      subject,
      ...(actor.name ? { actorName: actor.name } : {}),
      ...(detail ? { detail } : {}),
    },
  });
}

export async function loadRun(tx: Store, id: string): Promise<Versioned<RunRecord>> {
  const r = await tx.runs.get(id);
  if (!r) throw new DomainError('not_found', `Run ${id} not found`, { id });
  return r;
}

export const findPhase = (run: Run, phaseId: string): Phase => {
  const p = run.phases?.find((x) => x.id === phaseId);
  if (!p)
    throw new DomainError('unknown_phase', `Phase ${phaseId} not found in run ${run.id}`, {
      phaseId,
    });
  return p;
};

export const phaseEvent = (
  run: Run,
  type: DomainEvent['type'],
  phase: Phase,
  extra: Record<string, unknown> = {},
): DomainEvent => ({
  type,
  subject: { type: 'phase', id: phase.id },
  runId: run.id,
  data: { phaseId: phase.id, iteration: phase.iteration, ...extra },
});

export const runEvent = (
  run: Run,
  type: DomainEvent['type'],
  extra: Record<string, unknown> = {},
): DomainEvent => ({
  type,
  subject: { type: 'run', id: run.id },
  runId: run.id,
  data: {
    status: run.status,
    ...(run.statusReason ? { statusReason: run.statusReason } : {}),
    ...extra,
  },
});

/** A contract actor as the audit record names it. A schedule acts as the system. */
export const auditActorOf = (a: ActorRef): AuditActor => ({
  type: a.type === 'schedule' ? 'system' : a.type,
  id: a.id,
  ...(a.role ? { role: a.role } : {}),
});

/**
 * Writes an entry of a run's transcript, if a transcript is configured. Call it **before** the thing it records is
 * published or acted on, so what a person sees is never ahead of what is on record. It does not throw (the recorder
 * counts a failure and the run goes on) unless the recorder was made strict.
 */
export async function transcribe(c: Ctx, w: TranscriptWrite): Promise<void> {
  await c.p.transcript?.record(w);
}

/** The job queue of a store, or a clear error when this deployment has none. */
export function needJobs(store: Store): JobQueue {
  if (!store.jobs) throw new DomainError('triggers_unavailable', 'Triggers are not available');
  return store.jobs;
}

/** A run that has ended has nothing left to wake, expire or curate: its timers go with it. Call inside the transaction. */
export async function releaseRunJobs(tx: Store, runId: string): Promise<void> {
  await tx.jobs?.cancelByOwner(`run:${runId}`);
}

/**
 * The error a job handler throws for "not ready, try again then". The timer loop recognises it by `name`, so the engine
 * does not need to import it.
 */
export function retryLater(message: string, at: Date): Error & { at: Date } {
  return Object.assign(new Error(message), { name: 'RetryLater', at });
}
