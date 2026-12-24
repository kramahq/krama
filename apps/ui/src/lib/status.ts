import type { DecisionKind, Run, Schedule } from '@kramahq/contract';

/** `you` is what waits for a person. It is the only state that is filled, so it is found first. */
export type Tone = 'neutral' | 'you' | 'ok' | 'warn' | 'bad' | 'info';

/** What a run status means to a person, in the words the product uses. */
export const RUN_STATUS: Record<Run['status'], { label: string; tone: Tone; active: boolean }> = {
  queued: { label: 'Queued', tone: 'neutral', active: true },
  planning: { label: 'Planning', tone: 'info', active: true },
  running: { label: 'Running', tone: 'info', active: true },
  paused: { label: 'Paused', tone: 'neutral', active: true },
  awaiting_decision: { label: 'Needs you', tone: 'you', active: true },
  waiting: { label: 'Sleeping', tone: 'neutral', active: true },
  blocked: { label: 'Blocked', tone: 'bad', active: true },
  completed: { label: 'Completed', tone: 'ok', active: false },
  failed: { label: 'Failed', tone: 'bad', active: false },
  stopped: { label: 'Stopped', tone: 'neutral', active: false },
  interrupted: { label: 'Interrupted', tone: 'neutral', active: true },
};

export const DECISION_KIND: Record<DecisionKind, { label: string; hint: string }> = {
  review: { label: 'Review', hint: 'Check the work and approve or send it back' },
  input: { label: 'Input', hint: 'An agent needs an answer from you' },
  budget: { label: 'Budget', hint: 'A spending cap was reached' },
  approval: { label: 'Approval', hint: 'A person has to approve before this continues' },
  access: { label: 'Access', hint: 'An agent asks to use a folder outside its workspace' },
  consent: { label: 'Pack install', hint: 'Review what a pack will be allowed to do' },
  memory: { label: 'Memory', hint: 'Something an agent wants to remember' },
  publish: { label: 'Publish', hint: 'A draft is ready to be published' },
};

/** Inbox filter order, as in the design. */
export const KIND_ORDER: DecisionKind[] = [
  'review',
  'input',
  'budget',
  'approval',
  'access',
  'consent',
  'memory',
  'publish',
];

/** What a schedule's status means to a person. `proposed` is the one that needs them. */
export const SCHEDULE_STATUS: Record<Schedule['status'], { label: string; tone: Tone }> = {
  active: { label: 'Active', tone: 'ok' },
  paused: { label: 'Paused', tone: 'neutral' },
  proposed: { label: 'Proposed', tone: 'you' },
  error: { label: 'Error', tone: 'bad' },
  budget_exhausted: { label: 'Budget used up', tone: 'bad' },
};
