import type { RunStatus } from '@kramahq/contract';
import { DomainError } from './errors.js';

export type RunTrigger =
  | 'plan_ok'
  | 'pause'
  | 'resume'
  | 'await_decision'
  | 'decision_resolved'
  | 'block'
  | 'unblock'
  | 'complete'
  | 'fail'
  | 'stop'
  | 'interrupt'
  | 'recover'
  | 'sleep'
  | 'wake'
  | 'dequeue'
  | 'reopen';

type Table = Record<RunStatus, Partial<Record<RunTrigger, RunStatus>>>;

/** Run state machine (contract section 15). */
const TABLE: Table = {
  // Waiting for a free slot (ADR-0036); `dequeue` is the engine starting it when one opens.
  queued: { dequeue: 'planning', fail: 'failed', stop: 'stopped' },
  planning: {
    plan_ok: 'running',
    pause: 'paused',
    fail: 'failed',
    stop: 'stopped',
    interrupt: 'interrupted',
  },
  running: {
    pause: 'paused',
    await_decision: 'awaiting_decision',
    sleep: 'waiting',
    block: 'blocked',
    complete: 'completed',
    fail: 'failed',
    stop: 'stopped',
    interrupt: 'interrupted',
  },
  paused: { resume: 'running', stop: 'stopped', interrupt: 'interrupted' },
  awaiting_decision: {
    decision_resolved: 'running',
    pause: 'paused',
    block: 'blocked',
    fail: 'failed',
    stop: 'stopped',
    interrupt: 'interrupted',
  },
  // Asleep until a trigger fires `wake`. A person may `resume` it early; a restart does not disturb it.
  waiting: {
    wake: 'running',
    resume: 'running',
    pause: 'paused',
    fail: 'failed',
    stop: 'stopped',
  },
  blocked: {
    unblock: 'running',
    resume: 'running',
    fail: 'failed',
    stop: 'stopped',
    interrupt: 'interrupted',
  },
  interrupted: { recover: 'running', resume: 'running', stop: 'stopped' },
  // A person came back and asked for more. Only a run that ended well can be picked up again.
  completed: { reopen: 'running' },
  failed: {},
  stopped: {},
};

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['completed', 'failed', 'stopped'];
export const isTerminalRun = (s: RunStatus): boolean => TERMINAL_RUN_STATUSES.includes(s);

export const canTransitionRun = (from: RunStatus, trigger: RunTrigger): boolean =>
  TABLE[from][trigger] !== undefined;

export function transitionRun(from: RunStatus, trigger: RunTrigger): RunStatus {
  const to = TABLE[from][trigger];
  if (!to)
    throw new DomainError('invalid_transition', `Run cannot ${trigger} while ${from}`, {
      from,
      trigger,
    });
  return to;
}
