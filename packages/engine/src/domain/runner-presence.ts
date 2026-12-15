import type { RunnerState } from '@kramahq/contract';

/**
 * Runners that come and go (ADR-0035). A laptop sleeps, changes network and restarts, so a runner being away is a normal
 * state of a run, not an error. This file is the pure part: the states a runner moves through, how long a run waits for
 * one (the grace period), and who owns a run's lease. It holds no clock and no I/O.
 */

/** What happened to a runner's connection. */
export type RunnerSignal =
  /** Its link is up: a first connection, or a resumed session where it stopped. */
  | 'link_up'
  /** Its link dropped (sleep, a network change, a restart). Its session is kept for a resume. */
  | 'link_down'
  /** It came back on a new session: what was in flight on the old one is unknown and must be read from the agents. */
  | 'session_reset';

/**
 * The runner state machine. A drop always means `disconnected`; coming back is `connected` when the session resumed and
 * `reset` when it did not. `reset` stays until the runner next drops: it tells the engine to read each in-flight call
 * back from its agent instead of expecting the stream to carry on.
 */
export function nextRunnerState(_prev: RunnerState | undefined, signal: RunnerSignal): RunnerState {
  switch (signal) {
    case 'link_up':
      return 'connected';
    case 'session_reset':
      return 'reset';
    case 'link_down':
      return 'disconnected';
  }
}

/** Whether a runner in this state can be talked to. */
export const isRunnerUp = (s: RunnerState | undefined): boolean =>
  s === 'connected' || s === 'reset';

// ---- Grace period -------------------------------------------------------------------------------------------------

/**
 * How long a run waits for a runner that went away, per organisation. Within it nothing fails: steps wait and recover
 * when the runner is back. Past it the steps are `uncertain` and the run is paused for a person.
 */
export interface RunnerGracePolicy {
  /** Default 15 minutes. */
  graceMs: number;
  /** For a runner that accepts unattended runs (the owner is not at the machine): never shorter than `graceMs`. Default 2 hours. */
  unattendedGraceMs: number;
  /** Whether a run paused for an absent runner carries on by itself when the runner is back. Default off. */
  autoResume: boolean;
  /** Whether a person may move a paused run's remaining work to another runner (not built yet). Default off. */
  allowMove: boolean;
}

export const DEFAULT_RUNNER_GRACE: RunnerGracePolicy = {
  graceMs: 15 * 60_000,
  unattendedGraceMs: 2 * 60 * 60_000,
  autoResume: false,
  allowMove: false,
};

const MAX_GRACE_MS = 7 * 24 * 60 * 60_000;

const clampMs = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v)
    ? Math.min(MAX_GRACE_MS, Math.max(0, Math.floor(v)))
    : fallback;

/** Fills what a policy leaves out and keeps it sane: whole milliseconds, at most a week, unattended never shorter. */
export function normalizeRunnerGrace(p: Partial<RunnerGracePolicy> = {}): RunnerGracePolicy {
  const graceMs = clampMs(p.graceMs, DEFAULT_RUNNER_GRACE.graceMs);
  return {
    graceMs,
    unattendedGraceMs: Math.max(
      graceMs,
      clampMs(p.unattendedGraceMs, Math.max(graceMs, DEFAULT_RUNNER_GRACE.unattendedGraceMs)),
    ),
    autoResume: p.autoResume ?? DEFAULT_RUNNER_GRACE.autoResume,
    allowMove: p.allowMove ?? DEFAULT_RUNNER_GRACE.allowMove,
  };
}

/** The grace period for one runner: the longer one when it takes unattended runs. */
export const graceFor = (policy: RunnerGracePolicy, runner: { unattended?: boolean }): number =>
  runner.unattended ? policy.unattendedGraceMs : policy.graceMs;

// ---- Leases -------------------------------------------------------------------------------------------------------

export interface LeaseQuestion {
  runId: string;
  /** The runner asking. */
  runnerId: string;
  orgId: string;
  /** Which runner the control plane placed the run on, if it knows. */
  placement?: { runnerId: string; orgId: string } | undefined;
  /** The engine decided the run is over, or moves to another runner. */
  released: boolean;
  /** The grace period of this runner. */
  graceMs: number;
}

export type LeaseAnswer =
  { state: 'held'; ttlMs: number } | { state: 'released'; reason: 'not_owner' | 'run_released' };

/**
 * The control plane's answer to a runner asking whether it still holds a run (`lease.renew`). The runner holds a run when
 * the control plane placed it there and the engine has not released it. A run is released only when the engine decided
 * it ends or moves, never because the runner was quiet: a runner that was away is `held` again as soon as it asks. The
 * lease lasts as long as the grace period, so the runner fences new calls (not its agents) just when the engine gives up
 * waiting for it.
 */
export function decideLease(q: LeaseQuestion): LeaseAnswer {
  if (!q.placement || q.placement.runnerId !== q.runnerId || q.placement.orgId !== q.orgId)
    return { state: 'released', reason: 'not_owner' };
  if (q.released) return { state: 'released', reason: 'run_released' };
  return { state: 'held', ttlMs: Math.max(1, q.graceMs) };
}

// ---- What a person can do about a run paused for a runner -------------------------------------------------------------

export interface AwayOptions {
  /** Resume the run: possible once the runner is back. */
  resume: { available: boolean };
  /** Move the remaining work to another runner. `built` is false until that exists; `allowed` is the organisation's choice. */
  move: { allowed: boolean; built: boolean };
}

/** The decision point of a run paused for an absent runner: wait for it, or (if the organisation allows) move the work. */
export function awayOptions(
  policy: Pick<RunnerGracePolicy, 'allowMove'>,
  runner: RunnerState | undefined,
): AwayOptions {
  return {
    resume: { available: isRunnerUp(runner) },
    move: { allowed: policy.allowMove, built: false },
  };
}

/** The options a run records when it is paused: what a person may choose from, now. */
export const awayChoices = (o: AwayOptions): ('resume' | 'move')[] => [
  'resume',
  ...(o.move.allowed && o.move.built ? (['move'] as const) : []),
];
