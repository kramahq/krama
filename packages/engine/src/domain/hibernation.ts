import type { RunHibernation, RunStatus, StepStatus } from '@kramahq/contract';
import { DomainError } from './errors.js';

/**
 * Hibernating runs that wait (ADR-0035). A run that waits for a person for hours holds a sandbox it does not use. When it
 * has waited long enough and nothing of it is in flight, its workspace and its agents' session files are saved, the
 * sandbox is let go, and everything is put back in a new sandbox when the run carries on. This file is the pure part:
 * the organisation's policy, the rule that says whether a run may be hibernated now, and the states it moves through. It
 * holds no clock and no I/O.
 */

// ---- Policy -------------------------------------------------------------------------------------------------------

export interface HibernationPolicy {
  /** Off: no run of the organisation is hibernated. Default on (it only ever acts on runs that hold a sandbox). */
  enabled: boolean;
  /** How long a run waits before it is hibernated. Default 30 minutes. */
  afterMs: number;
  /**
   * What happens to a run with an agent whose backend cannot continue a conversation in a new process. `keep` (default):
   * the run keeps its sandbox. `restart`: it is hibernated anyway; that agent starts afresh afterwards and is told so,
   * with the run's state to read.
   */
  nonResumable: 'keep' | 'restart';
  /** A run whose snapshot would be larger keeps its sandbox. Default 2 GiB. */
  maxSnapshotBytes: number;
  /** After an attempt that was given up, how long until the next. Default: `afterMs`. */
  retryAfterMs: number;
  /** After this many attempts given up in a row, the run keeps its sandbox until it next carries on. Default 3. */
  maxAttempts: number;
}

export const DEFAULT_HIBERNATION: HibernationPolicy = {
  enabled: true,
  afterMs: 30 * 60_000,
  nonResumable: 'keep',
  maxSnapshotBytes: 2 * 1024 * 1024 * 1024,
  retryAfterMs: 30 * 60_000,
  maxAttempts: 3,
};

const MIN_AFTER_MS = 60_000;
const MAX_AFTER_MS = 30 * 24 * 60 * 60_000;

const whole = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v)
    ? Math.min(max, Math.max(min, Math.floor(v)))
    : fallback;

/** Fills what a policy leaves out and keeps it sane: at least a minute of waiting, at most thirty days. */
export function normalizeHibernation(p: Partial<HibernationPolicy> = {}): HibernationPolicy {
  const afterMs = whole(p.afterMs, MIN_AFTER_MS, MAX_AFTER_MS, DEFAULT_HIBERNATION.afterMs);
  return {
    enabled: p.enabled ?? DEFAULT_HIBERNATION.enabled,
    afterMs,
    nonResumable: p.nonResumable === 'restart' ? 'restart' : 'keep',
    maxSnapshotBytes: whole(
      p.maxSnapshotBytes,
      1,
      Number.MAX_SAFE_INTEGER,
      DEFAULT_HIBERNATION.maxSnapshotBytes,
    ),
    retryAfterMs: whole(p.retryAfterMs, MIN_AFTER_MS, MAX_AFTER_MS, afterMs),
    maxAttempts: whole(p.maxAttempts, 1, 100, DEFAULT_HIBERNATION.maxAttempts),
  };
}

// ---- The rule -----------------------------------------------------------------------------------------------------

/**
 * The statuses in which a run waits for something outside it: a person's decision (which covers a budget cap and an
 * approval), a wake-up it set itself, or a person resuming it after a pause or a block. `queued` is not here: a queued
 * run has no sandbox yet. `interrupted` is not either: its agents are already gone.
 */
export const HIBERNATABLE_STATUSES: readonly RunStatus[] = [
  'awaiting_decision',
  'waiting',
  'paused',
  'blocked',
];

const OPEN_STEP: readonly StepStatus[] = [
  'queued',
  'working',
  'waiting_on_runner',
  'input_required',
];

/** Why a run keeps its sandbox. The first five do not change by waiting; the rest are looked at again later. */
export type KeepReason =
  | 'disabled'
  | 'not_waiting'
  | 'already_hibernated'
  | 'no_sandbox'
  | 'sandbox_not_releasable'
  | 'runner_cannot_snapshot'
  | 'backend_not_resumable'
  | 'attempts_exhausted'
  | 'runner_away'
  | 'consent_pending'
  | 'turn_in_flight'
  | 'step_in_flight'
  | 'uncertain_step'
  | 'wakes_soon'
  | 'not_yet'
  | 'retry_later';

export interface HibernationFacts {
  /** Milliseconds. */
  now: number;
  run: {
    status: RunStatus;
    /** When the run was last written: a waiting run is not written, so this is when its wait began (or later). */
    waitingSince: number;
    /** For a sleeping run: when it wakes. */
    wakeAt?: number;
    hibernation?: RunHibernation['state'];
    /** An agent of the run waits for approval on its runner's machine. */
    consentPending?: boolean;
  };
  /** The sandbox the run holds; `undefined` when it holds none. */
  sandbox?: { releasable: boolean; connected: boolean; snapshots: boolean };
  /** The orchestrator is in a turn, or about to start one. */
  turnInFlight: boolean;
  steps: {
    status: StepStatus;
    /**
     * Whether the agent has the step's message. A finished step still `pending` never left; an open one is in flight
     * whatever this says.
     */
    delivery?: 'pending' | 'sent' | 'uncertain';
    /** The agent it was sent to is still running. */
    agentAlive: boolean;
    /**
     * An open step whose remote task can be saved and carried on in a new process. No backend can today (a wrapper keeps
     * its tasks in memory), so callers pass `false`; the rule is here for when one can.
     */
    snapshotable?: boolean;
  }[];
  /** The run's agents that are running in the sandbox. */
  agents: { id: string; restorable: boolean }[];
  /** The last attempt that was given up, if the run has not carried on since. */
  lastAttempt?: { at: number; failures: number };
}

export type HibernationVerdict =
  | {
      action: 'hibernate';
      mode: 'resume' | 'restart';
      /** What becomes of each agent's conversation. */
      agents: { id: string; session: 'resume' | 'restart' }[];
    }
  /** Not now; look again at `at`. */
  | { action: 'wait'; reason: KeepReason; at: number }
  /** Not while the run waits as it does now. */
  | { action: 'keep'; reason: KeepReason };

/**
 * Whether a run is hibernated now. It is, when all of this holds:
 *
 * - the organisation allows it, and the run has waited (in a waiting status, untouched) for `afterMs`;
 * - it holds a sandbox that can be let go, whose runner is connected and can save a run;
 * - nothing of the run is in flight: the orchestrator is not in a turn, no step is open (unless its task can be saved),
 *   and no step's delivery is unknown while its agent still runs. A message that may be with an agent is never sent
 *   again (ADR-0030), so the agent that may be working on it is not stopped either;
 * - every agent can continue its conversation in a new process, or the organisation chose `restart` for those that
 *   cannot.
 */
export function decideHibernation(f: HibernationFacts, p: HibernationPolicy): HibernationVerdict {
  const keep = (reason: KeepReason): HibernationVerdict => ({ action: 'keep', reason });
  const wait = (reason: KeepReason, at: number): HibernationVerdict => ({
    action: 'wait',
    reason,
    at,
  });
  const later = f.now + p.afterMs;

  if (!p.enabled) return keep('disabled');
  if (f.run.hibernation) return keep('already_hibernated');
  if (!HIBERNATABLE_STATUSES.includes(f.run.status)) return keep('not_waiting');
  if (!f.sandbox) return keep('no_sandbox');
  if (!f.sandbox.releasable) return keep('sandbox_not_releasable');
  if (!f.sandbox.snapshots) return keep('runner_cannot_snapshot');

  if (f.lastAttempt) {
    if (f.lastAttempt.failures >= p.maxAttempts) return keep('attempts_exhausted');
    const retryAt = f.lastAttempt.at + p.retryAfterMs;
    if (f.now < retryAt) return wait('retry_later', retryAt);
  }
  const due = f.run.waitingSince + p.afterMs;
  if (f.now < due) return wait('not_yet', due);
  // A run that wakes before it would have rested for one more threshold is not worth a sandbox round trip.
  if (f.run.status === 'waiting' && f.run.wakeAt !== undefined && f.run.wakeAt - f.now < p.afterMs)
    return keep('wakes_soon');

  if (!f.sandbox.connected) return wait('runner_away', later);
  if (f.run.consentPending) return wait('consent_pending', later);
  if (f.turnInFlight) return wait('turn_in_flight', later);
  if (f.steps.some((s) => OPEN_STEP.includes(s.status) && !s.snapshotable))
    return wait('step_in_flight', later);
  if (f.steps.some((s) => s.delivery === 'uncertain' && s.agentAlive))
    return wait('uncertain_step', later);

  const agents = f.agents.map((a) => ({
    id: a.id,
    session: a.restorable ? ('resume' as const) : ('restart' as const),
  }));
  const restart = agents.some((a) => a.session === 'restart');
  if (restart && p.nonResumable === 'keep') return keep('backend_not_resumable');
  return { action: 'hibernate', mode: restart ? 'restart' : 'resume', agents };
}

// ---- States -------------------------------------------------------------------------------------------------------

/** `active`: the run has (or needs no) sandbox; it is what a run without a `hibernation` record is. */
export type HibernationState = 'active' | RunHibernation['state'];

export type HibernationTrigger =
  /** The decision to hibernate was recorded; nothing was touched yet. */
  | 'begin'
  /** Given up before the sandbox was let go: the run carries on where it is. */
  | 'abort'
  /** Everything is saved and the sandbox is gone. */
  | 'release'
  /** The run carries on: a sandbox is asked for. */
  | 'restore'
  /** Everything is back in a sandbox. */
  | 'restored'
  /** The run ended: what was saved is thrown away. */
  | 'discard';

const TABLE: Record<HibernationState, Partial<Record<HibernationTrigger, HibernationState>>> = {
  active: { begin: 'hibernating' },
  hibernating: { abort: 'active', release: 'hibernated', discard: 'active' },
  hibernated: { restore: 'restoring', discard: 'active' },
  // A restore that did not finish is started again from `restoring`; there is no way back to `hibernated`.
  restoring: { restore: 'restoring', restored: 'active', discard: 'active' },
};

export function transitionHibernation(
  from: HibernationState,
  trigger: HibernationTrigger,
): HibernationState {
  const to = TABLE[from][trigger];
  if (!to)
    throw new DomainError('invalid_transition', `A run that is ${from} cannot ${trigger}`, {
      from,
      trigger,
    });
  return to;
}

export const canTransitionHibernation = (
  from: HibernationState,
  trigger: HibernationTrigger,
): boolean => TABLE[from][trigger] !== undefined;

// ---- After a restart ----------------------------------------------------------------------------------------------

/** What is done about a run found mid-way when the server starts, or when a step failed. */
export type RecoveryStep =
  /** Nothing to do now. */
  | 'none'
  /** Saving did not get far enough to be used: forget it; the run carries on as it is. */
  | 'abort'
  /** Everything is saved: let the sandbox go (it may already be gone) and record `hibernated`. */
  | 'finish'
  /** Put it back (again). */
  | 'restore'
  /** The run is over: throw away what was saved. */
  | 'discard';

/**
 * Where to pick up a run whose hibernation was cut short. Saving is carried on only when every part is in storage and
 * on record (`captured`); before that, whatever was written is not trusted and is thrown away. A restore is always
 * started again: putting a snapshot back twice gives the same files.
 */
export function recoveryStep(r: {
  state: RunHibernation['state'];
  phase?: 'begun' | 'quiesced' | 'captured';
  /** Every part of the recorded snapshot is still in storage. */
  stored: boolean;
  runOver: boolean;
  /** The run is waiting still (its status is one of `HIBERNATABLE_STATUSES`). */
  waiting: boolean;
}): RecoveryStep {
  if (r.runOver) return 'discard';
  switch (r.state) {
    case 'hibernating':
      return r.phase === 'captured' && r.stored ? 'finish' : 'abort';
    case 'hibernated':
      // Left alone while the run waits; put back as soon as it carries on (and when it already has).
      return r.waiting ? 'none' : 'restore';
    case 'restoring':
      return 'restore';
  }
}
