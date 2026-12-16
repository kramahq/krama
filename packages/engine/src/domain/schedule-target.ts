import {
  DEFAULT_OFFLINE_WAIT_MINUTES,
  type RunTarget,
  type RunnerState,
  type ScheduleOffline,
  type ScheduleWaiting,
} from '@kramahq/contract';
import { isRunnerUp } from './runner-presence.js';

/**
 * Where a schedule's run goes, and what to do when that machine cannot take it (ADR-0035, OD6). A schedule that targets a
 * person's own machine fires with nobody at it, so the machine must be connected *and* accept unattended runs. This file is
 * the pure decision; the service reads the runner and does what it says.
 */

/** What the engine knows of the runner a schedule targets. `undefined`: it has not connected since the server started. */
export interface TargetRunner {
  state: RunnerState;
  /** Whether its policy takes runs nobody started at it. */
  unattended: boolean;
}

/** Why a machine cannot take the run now. */
export type NotReady = ScheduleWaiting['reason'];

export type TargetReadiness = { ready: true } | { ready: false; reason: NotReady };

export function targetReadiness(
  target: RunTarget | undefined,
  runner: TargetRunner | undefined,
): TargetReadiness {
  if (target?.type !== 'runner') return { ready: true };
  if (!runner || !isRunnerUp(runner.state)) return { ready: false, reason: 'offline' };
  if (!runner.unattended) return { ready: false, reason: 'not_accepting' };
  return { ready: true };
}

/** Whether a hosted sandbox may take the run in place of the machine: a plain refusal when it may not. */
export type HostedFallbackCheck = { ok: true } | { ok: false; message: string };

export interface OfflineInput {
  target: RunTarget | undefined;
  offline: ScheduleOffline | undefined;
  runner: TargetRunner | undefined;
  /** The time the fire is for: a held fire waits from here, however often it is looked at again. */
  fireAt: Date;
  now: Date;
  /** What a hosted fallback would need; only looked at for the `hosted` policy. */
  hosted?: HostedFallbackCheck | undefined;
}

export type OfflineDecision =
  /** Start the run now, on `target` (absent: the organisation's default placement). */
  | { action: 'start'; target?: RunTarget }
  /** Start the run in a hosted sandbox, because the machine could not take it. */
  | { action: 'hosted'; target: RunTarget; reason: NotReady; message: string }
  /** Hold this fire and look again; give up at `until`. */
  | { action: 'wait'; until: Date; reason: NotReady; message: string }
  /** Record a skipped fire. */
  | {
      action: 'skip';
      reason: NotReady | 'wait_expired';
      message: string;
    };

/** The plain sentence for a machine that cannot take the run. No ids, no jargon. */
export function notReadyMessage(reason: NotReady): string {
  switch (reason) {
    case 'offline':
      return 'The computer this schedule runs on is not online.';
    case 'not_accepting':
      return 'The computer this schedule runs on is online but is not set to accept scheduled runs.';
    case 'unknown_runner':
      return 'The computer this schedule runs on is not known any more.';
  }
}

export const offlineWaitMs = (o: ScheduleOffline | undefined): number =>
  (o?.waitMinutes ?? DEFAULT_OFFLINE_WAIT_MINUTES) * 60_000;

/**
 * What to do with a fire. The default policy is to wait four hours, which covers a laptop that is closed overnight and
 * opened in the morning but never holds a fire for days.
 */
export function decideOffline(i: OfflineInput): OfflineDecision {
  const r = targetReadiness(i.target, i.runner);
  if (r.ready) return { action: 'start', ...(i.target ? { target: i.target } : {}) };

  const policy = i.offline?.policy ?? 'wait';
  const note = notReadyMessage(r.reason);

  if (policy === 'skip')
    return { action: 'skip', reason: r.reason, message: `${note} This run was skipped.` };

  let why = note;
  if (policy === 'hosted') {
    if (i.hosted?.ok)
      return {
        action: 'hosted',
        target: { type: 'hosted' },
        reason: r.reason,
        message: `${note} The run started in a hosted sandbox instead.`,
      };
    // Never lose the fire to a refusal: hold it for the machine and say why it could not go hosted.
    why = `${note} It cannot run hosted: ${i.hosted?.ok === false ? i.hosted.message : 'hosted runs are not available.'}`;
  }

  const until = new Date(i.fireAt.getTime() + offlineWaitMs(i.offline));
  if (i.now.getTime() >= until.getTime())
    return {
      action: 'skip',
      reason: 'wait_expired',
      message: `${note} It was still not available when the wait ended, so this run was skipped.`,
    };
  return { action: 'wait', until, reason: r.reason, message: `${why} The run is waiting for it.` };
}
