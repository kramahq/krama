import type { Money, Run } from '@kramahq/contract';
import type { ActivityItem } from '@kramahq/sdk';
import { plain } from './stage';

/**
 * Talking to a run after it has finished, and hearing from it while it works. A person can ask a completed run for a
 * change ("make the title bigger"); the same team then works on the same files and the run completes again. While a run
 * works, the lead's newest short note says what is going on. No React here, so the rules can be tested on their own.
 */

/** How one follow-up stands. Only the newest can still be going; earlier ones were finished before it was asked. */
export type FollowUpState = 'working' | 'waiting' | 'paused' | 'done' | 'failed' | 'stopped';

export const FOLLOW_UP_STATE: Record<FollowUpState, string> = {
  working: 'Working on this',
  waiting: 'Waiting for you',
  paused: 'On hold',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
};

export interface FollowUpView {
  text: string;
  by: NonNullable<Run['followUps']>[number]['by'];
  at: string;
  phaseId: string;
  state: FollowUpState;
}

type RunLike = Pick<Run, 'status' | 'followUps' | 'phases'>;

/** What the run's own state means for the follow-up it is working on. */
function newestState(status: Run['status']): FollowUpState {
  switch (status) {
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'stopped':
      return 'stopped';
    case 'awaiting_decision':
      return 'waiting';
    case 'paused':
    case 'interrupted':
    case 'blocked':
      return 'paused';
    default:
      return 'working';
  }
}

/** The follow-ups of a run, oldest first, each with how it stands. */
export function followUpThread(run: RunLike): FollowUpView[] {
  const list = run.followUps ?? [];
  return list.map((f, i) => {
    const phase = run.phases?.find((p) => p.id === f.phaseId);
    const state: FollowUpState =
      i === list.length - 1
        ? newestState(run.status)
        : phase?.status === 'failed'
          ? 'failed'
          : 'done';
    return { text: f.text, by: f.by, at: f.at, phaseId: f.phaseId, state };
  });
}

/** Whether a person can ask this run for more now, and if not, why. */
export type FollowUpGate =
  | { show: false }
  | { show: true; ok: false; reason: 'budget'; max: Money }
  | { show: true; ok: true; left?: Money };

export function followUpGate(run: Pick<Run, 'status' | 'budget'>): FollowUpGate {
  if (run.status !== 'completed') return { show: false };
  const { max, spent } = run.budget;
  if (spent && spent.amount >= max.amount) return { show: true, ok: false, reason: 'budget', max };
  if (!spent) return { show: true, ok: true };
  return {
    show: true,
    ok: true,
    left: { ...max, amount: Math.round((max.amount - spent.amount) * 100) / 100 },
  };
}

// ---- What is going on ------------------------------------------------------------------------------------------------

/** Run states in which the lead's note is the best answer to "why is nothing happening". Others have their own banner. */
const NOTE_STATES: readonly Run['status'][] = ['planning', 'running', 'waiting'];

export interface ProgressNote {
  /** The activity item it came from. */
  id: string;
  at: string;
  text: string;
}

const fromLead = (item: ActivityItem, run: Pick<Run, 'orchestrator'>): boolean =>
  !!item.agent &&
  (item.agent.role === 'orchestrator' ||
    (!!run.orchestrator.agentId && item.agent.id === run.orchestrator.agentId));

/**
 * The lead's newest note to the person, while the run works: one plain sentence. Nothing when the run is not working,
 * when a decision waits (the decision is the headline then), or when the newest note was about an earlier round of work
 * (it came before the latest follow-up).
 */
export function progressNote(
  items: readonly ActivityItem[],
  run: Pick<Run, 'status' | 'pendingDecisions' | 'followUps' | 'orchestrator'>,
): ProgressNote | undefined {
  if (!NOTE_STATES.includes(run.status) || run.pendingDecisions > 0) return undefined;
  const asked = run.followUps?.at(-1)?.at;
  const since = asked ? Date.parse(asked) : -Infinity;
  let best: ProgressNote | undefined;
  let bestAt = -Infinity;
  for (const item of items) {
    if (item.type !== 'message' || !fromLead(item, run)) continue;
    const t = Date.parse(item.at);
    if (t < since || t < bestAt) continue;
    const text = plain(item.text);
    if (!text) continue;
    best = { id: item.id, at: item.at, text };
    bestAt = t;
  }
  return best;
}

/** Whether a run is in a state that can have a progress note at all, so the page only loads activity when it can. */
export const mayHaveProgressNote = (run: Pick<Run, 'status' | 'pendingDecisions'>): boolean =>
  NOTE_STATES.includes(run.status) && run.pendingDecisions === 0;
