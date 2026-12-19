import type { ActivityItem, Decision, ResolveDecision, Run } from '@kramahq/contract';
import type { EventBus } from './bus.js';
import { ProblemError } from './problems.js';
import type { MockState } from './state.js';

const ME = { type: 'user' as const, id: 'u_priya', name: 'Priya' };
const nowIso = () => new Date().toISOString();

const pendingFor = (s: MockState, runId: string) =>
  s.decisions.filter((d) => d.runId === runId && d.status === 'pending').length;

export function touchRun(
  s: MockState,
  bus: EventBus,
  run: Run,
  type = 'run.updated',
  data: Record<string, unknown> = {},
): void {
  run.updatedAt = nowIso();
  run.pendingDecisions = pendingFor(s, run.id);
  bus.emit(
    type,
    { type: 'run', id: run.id },
    { status: run.status, statusReason: run.statusReason, ...data },
    run.id,
  );
}

const advance = (s: MockState, bus: EventBus, run: Run): void => {
  const phases = run.phases ?? [];
  const i = phases.findIndex((p) => ['awaiting_decision', 'active', 'looping'].includes(p.status));
  if (i >= 0) {
    const p = phases[i]!;
    p.status = 'completed';
    p.outcome = { status: 'success', reason: `${p.label} validated`, gating: 'continue' };
    bus.emit(
      'phase.completed',
      { type: 'phase', id: p.id },
      { phaseId: p.id, iteration: p.iteration },
      run.id,
    );
    const next = phases[i + 1];
    if (next) {
      next.status = 'active';
      next.iteration = 1;
      run.currentPhaseIds = [next.id];
      run.status = 'running';
      delete run.statusReason;
      bus.emit(
        'phase.started',
        { type: 'phase', id: next.id },
        { phaseId: next.id, iteration: 1 },
        run.id,
      );
      touchRun(s, bus, run);
      return;
    }
  }
  run.status = 'completed';
  run.currentPhaseIds = [];
  run.endedAt = nowIso();
  touchRun(s, bus, run, 'run.completed');
};

const loopBack = (s: MockState, bus: EventBus, run: Run, feedback?: string): void => {
  const p = (run.phases ?? []).find((x) =>
    ['awaiting_decision', 'active', 'looping'].includes(x.status),
  );
  if (p) {
    p.status = 'active';
    p.iteration += 1;
    delete p.outcome;
    bus.emit(
      'phase.looped',
      { type: 'phase', id: p.id },
      { from: p.id, to: p.id, iteration: p.iteration, ...(feedback ? { feedback } : {}) },
      run.id,
    );
  }
  run.status = 'running';
  delete run.statusReason;
  touchRun(s, bus, run);
};

/** Applies a decision resolution and its effect on the run, memory and events. First resolve wins. */
export function resolveDecision(
  s: MockState,
  bus: EventBus,
  d: Decision,
  body: ResolveDecision,
): Decision {
  if (d.status !== 'pending')
    throw new ProblemError(
      'decision_resolved',
      'Decision already resolved',
      `Decision ${d.id} is ${d.status}`,
    );
  const option = d.options.find((o) => o.id === body.optionId);
  if (!option)
    throw new ProblemError('validation_failed', 'Unknown option', undefined, [
      { field: 'optionId', message: `Expected one of ${d.options.map((o) => o.id).join(', ')}` },
    ]);
  if (option.input?.required && !body.input?.trim()) {
    throw new ProblemError('validation_failed', 'Input required', undefined, [
      { field: 'input', message: `${option.input.label} is required` },
    ]);
  }

  const approving = d.kind === 'approval' || d.kind === 'review';
  const positive = ['approve', 'autopilot'].includes(option.id);
  if (approving && positive && d.need > 1) {
    d.approvals = [...(d.approvals ?? []), { optionId: option.id, by: ME, at: nowIso() }];
    if (d.approvals.length < d.need) {
      const run = s.runs.find((r) => r.id === d.runId);
      bus.emit(
        'run.updated',
        { type: 'decision', id: d.id },
        { approvals: d.approvals.length, need: d.need },
        run?.id,
        ME,
      );
      return d;
    }
  }

  d.status = 'resolved';
  d.resolvedAt = nowIso();
  d.resolution = {
    optionId: option.id,
    ...(body.input ? { input: body.input } : {}),
    by: ME,
    at: d.resolvedAt,
  };
  bus.emit(
    'decision.resolved',
    { type: 'decision', id: d.id },
    { kind: d.kind, optionId: option.id, title: d.title },
    d.runId,
    ME,
  );
  s.audit.unshift({
    id: `aud_${s.seq}`,
    at: d.resolvedAt,
    actor: ME,
    action: 'decision.resolved',
    subject: { type: 'decision', id: d.id },
  });

  const run = s.runs.find((r) => r.id === d.runId);
  switch (d.kind) {
    case 'memory': {
      const rec = s.memory.find((m) => m.id === d.subject?.id);
      if (rec) {
        rec.status = option.id === 'accept' ? 'active' : 'rejected';
        bus.emit(
          option.id === 'accept' ? 'memory.accepted' : 'memory.rejected',
          { type: 'memory', id: rec.id },
          { recordId: rec.id, scope: rec.scope },
        );
      }
      if (run) touchRun(s, bus, run);
      break;
    }
    case 'consent':
      break;
    case 'budget':
      if (run) {
        if (option.id === 'raise') {
          run.budget.max = { amount: 40, currency: 'USD' };
          run.status = 'running';
          touchRun(s, bus, run);
        } else if (option.id === 'stop') {
          run.status = 'stopped';
          run.statusReason = 'Stopped at budget decision';
          run.endedAt = nowIso();
          touchRun(s, bus, run, 'run.stopped');
        } else {
          run.status = 'running';
          touchRun(s, bus, run);
        }
      }
      break;
    case 'input':
    case 'access':
      if (run) {
        run.status = 'running';
        delete run.statusReason;
        const st = s.steps.find((x) => x.runId === run.id && x.status === 'input_required');
        if (st) st.status = 'working';
        touchRun(s, bus, run);
      }
      break;
    default:
      if (run) {
        if (option.id === 'autopilot') run.mode = 'autopilot';
        if (positive) advance(s, bus, run);
        else if (['reject', 'stop'].includes(option.id)) {
          run.status = 'stopped';
          run.statusReason = 'Rejected at gate';
          run.endedAt = nowIso();
          touchRun(s, bus, run, 'run.stopped');
        } else loopBack(s, bus, run, body.input);
      }
  }
  return d;
}

const pendingOnly = (d: Decision): void => {
  if (d.status !== 'pending')
    throw new ProblemError(
      'decision_resolved',
      'Decision already resolved',
      `Decision ${d.id} is ${d.status}`,
    );
};

/** Snoozes a pending decision, with the same rules as the server: ahead, before the deadline, at most 30 days. */
export function deferDecision(bus: EventBus, d: Decision, until: string): Decision {
  pendingOnly(d);
  const t = Date.parse(until);
  const now = Date.now();
  const refuse = (message: string) =>
    new ProblemError('validation_failed', message, undefined, [{ field: 'until', message }]);
  if (Number.isNaN(t)) throw refuse('Not a date and time');
  if (t <= now) throw refuse('Pick a time in the future');
  if (t - now > 30 * 86_400_000) throw refuse('A decision can be snoozed for at most 30 days');
  if (d.deadline && t >= Date.parse(d.deadline))
    throw refuse('Pick a time before the deadline, or the decision would time out unseen');
  d.deferredUntil = new Date(t).toISOString();
  d.deferredBy = ME;
  bus.emit(
    'decision.deferred',
    { type: 'decision', id: d.id },
    { kind: d.kind, title: d.title, until: d.deferredUntil },
    d.runId,
    ME,
  );
  return d;
}

/** Hands a pending decision to other roles or people. */
export function reassignDecision(
  bus: EventBus,
  d: Decision,
  body: { roles?: string[]; users?: string[]; note?: string },
): Decision {
  pendingOnly(d);
  const clean = (xs?: string[]) => [...new Set((xs ?? []).map((x) => x.trim()).filter(Boolean))];
  const roles = clean(body.roles);
  const users = clean(body.users);
  if (roles.length + users.length === 0)
    throw new ProblemError('validation_failed', 'Name at least one role or person', undefined, [
      { field: 'users', message: 'Name at least one role or person' },
    ]);
  d.assignees = { ...(roles.length ? { roles } : {}), ...(users.length ? { users } : {}) };
  bus.emit(
    'decision.reassigned',
    { type: 'decision', id: d.id },
    {
      kind: d.kind,
      title: d.title,
      assignees: d.assignees,
      ...(body.note ? { note: body.note } : {}),
    },
    d.runId,
    ME,
  );
  return d;
}

export function controlRun(
  s: MockState,
  bus: EventBus,
  run: Run,
  action: 'pause' | 'resume' | 'stop',
  reason?: string,
  context?: string,
): Run {
  const from = run.status;
  const bad = (msg: string) => new ProblemError('conflict', msg, `Run ${run.id} is ${from}`);
  if (action === 'pause') {
    if (!['running', 'awaiting_decision', 'planning'].includes(from))
      throw bad('Run cannot be paused');
    run.status = 'paused';
    run.statusReason = 'Paused by you';
  } else if (action === 'resume') {
    if (!['paused', 'interrupted', 'blocked', 'waiting'].includes(from))
      throw bad('Run cannot be resumed');
    run.status = 'running';
    delete run.statusReason;
    const note = context?.trim();
    if (note) {
      // What the person said on resume shows in the conversation, as the server's transcript records it.
      const e = bus.emit(
        'activity.message',
        { type: 'run', id: run.id },
        { kind: 'message', text: note, from: 'user' },
        run.id,
        ME,
      );
      s.activity.push({ id: e.id, at: e.at, type: 'message', runId: run.id, text: note });
    }
  } else {
    if (['completed', 'failed', 'stopped'].includes(from)) throw bad('Run already ended');
    run.status = 'stopped';
    run.statusReason = reason ?? 'Stopped by you';
    run.endedAt = nowIso();
  }
  touchRun(s, bus, run, action === 'stop' ? 'run.stopped' : 'run.updated');
  return run;
}

/**
 * A person asks a completed run for more. The run reopens with a phase of its own ("Follow-up 1"), the lead says what it
 * is doing, and (when the mock runs by itself) the work finishes a few seconds later and the run completes again.
 */
export function followUpRun(
  s: MockState,
  bus: EventBus,
  run: Run,
  text: string,
  autoProgress: boolean,
): Run {
  if (run.status !== 'completed')
    throw new ProblemError(
      'conflict',
      'Only a completed run can take a follow-up',
      `This run is ${run.status.replace(/_/g, ' ')}. Ask again once it has completed.`,
    );
  const spent = run.budget.spent?.amount ?? 0;
  if (spent >= run.budget.max.amount)
    throw new ProblemError(
      'conflict',
      'This run has used its whole budget',
      'Start a new run to ask for a change.',
    );
  const n = (run.followUps?.length ?? 0) + 1;
  const phaseId = `follow-up-${n}`;
  const at = nowIso();
  run.followUps = [...(run.followUps ?? []), { text, by: ME, at, phaseId }];
  const phase: NonNullable<Run['phases']>[number] = {
    id: phaseId,
    label: `Follow-up ${n}`,
    agentRoles: [],
    dependsOn: [],
    status: 'active',
    iteration: 1,
    startedAt: at,
  };
  run.phases = [...(run.phases ?? []), phase];
  run.status = 'running';
  run.currentPhaseIds = [phaseId];
  delete run.statusReason;
  delete run.endedAt;
  bus.emit('phase.started', { type: 'phase', id: phaseId }, { phaseId, iteration: 1 }, run.id, ME);
  touchRun(s, bus, run, 'run.updated', { followUp: n });

  const agent = {
    id: 'agt_orchestrator',
    role: 'orchestrator',
    backend: run.orchestrator.backend ?? 'a2a-codex',
  };
  const say = (words: string) => {
    if (run.status !== 'running') return;
    const e = bus.emit(
      'activity.message',
      { type: 'run', id: run.id },
      { kind: 'message', agent, text: words, phaseId },
      run.id,
    );
    const item: ActivityItem = {
      id: e.id,
      at: e.at,
      type: 'message',
      runId: run.id,
      agent,
      phaseId,
      text: words,
    };
    s.activity.push(item);
  };
  const finish = () => {
    if (run.status !== 'running' || !run.currentPhaseIds.includes(phaseId)) return;
    phase.status = 'completed';
    phase.endedAt = nowIso();
    bus.emit('phase.completed', { type: 'phase', id: phaseId }, { phaseId, iteration: 1 }, run.id);
    run.status = 'completed';
    run.currentPhaseIds = [];
    run.endedAt = nowIso();
    touchRun(s, bus, run, 'run.completed');
  };
  say('I have your change. I am asking the team to make it now.');
  if (autoProgress) {
    setTimeout(
      () => say('The change is being made. I will check it before I hand it back.'),
      2500,
    ).unref();
    setTimeout(finish, 6000).unref();
  }
  return run;
}
