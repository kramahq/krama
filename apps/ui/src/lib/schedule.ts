import type { Schedule, ScheduleWaiting } from '@kramahq/contract';

type Trigger = Schedule['trigger'];

/** "every 15 min", "every 2 hr", "every day": the largest unit that divides evenly, so the words match what was typed. */
export function describeInterval(seconds: number): string {
  if (seconds >= 86_400 && seconds % 86_400 === 0) {
    const n = seconds / 86_400;
    return n === 1 ? 'every day' : `every ${n} days`;
  }
  if (seconds >= 3600 && seconds % 3600 === 0) return `every ${seconds / 3600} hr`;
  if (seconds >= 60 && seconds % 60 === 0) return `every ${seconds / 60} min`;
  return `every ${seconds} s`;
}

/** When a person reads it: "Cron 0 9 * * 1-5 · Europe/London", "every 15 min", "once at 3 Mar 2027, 09:00", "Webhook". */
export function describeTrigger(t: Trigger): string {
  switch (t.type) {
    case 'cron':
      return `Cron ${t.expression} · ${t.timezone}`;
    case 'interval':
      return describeInterval(t.everySeconds);
    case 'once':
      return `once at ${formatWhen(t.at)}`;
    case 'webhook':
      return 'Webhook';
    case 'event':
      return `On ${t.source} events`;
  }
}

export const TRIGGER_LABEL: Record<Trigger['type'], string> = {
  cron: 'Cron',
  interval: 'Interval',
  once: 'Once',
  webhook: 'Webhook',
  event: 'Event',
};

/** A date and time in the viewer's zone, or in `timeZone` when given (a cron schedule's own zone). */
export function formatWhen(iso: string, timeZone?: string): string {
  const base: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  };
  const d = new Date(iso);
  try {
    return d.toLocaleString('en-GB', timeZone ? { ...base, timeZone } : base);
  } catch {
    return d.toLocaleString('en-GB', base);
  }
}

export const OVERLAP_LABEL: Record<Schedule['policies']['overlap'], string> = {
  skip: 'Skip it while the last run is still going',
  allow: 'Start another run anyway',
  queue: 'Wait for the last run to finish',
  cancel_previous: 'Stop the last run and start a new one',
};

export const MISSED_LABEL: Record<Schedule['policies']['missedFire'], string> = {
  catch_up: 'Run once when the server is back',
  drop: 'Skip what was missed',
};

/** The browser's own time zone, which a new cron schedule starts with. */
export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// ---- Where a schedule runs, and what happens when that computer is away (ADR-0035) ------------------------------

export type OfflinePolicy = NonNullable<Schedule['offline']>['policy'];
/** The wait when a schedule names none; the same four hours the server uses. */
export const DEFAULT_WAIT_HOURS = 4;

/** What a person is told next to "Run on" when they pick their own computer. */
export const RUN_ON_EXPLANATION =
  'Your laptop must be on and connected; it may sleep only if you allow keep-awake.';

export const OFFLINE_LABEL: Record<OfflinePolicy, string> = {
  wait: 'Wait for it to come back',
  skip: 'Skip that run',
  hosted: 'Run it in the cloud instead',
};

export function offlineHelp(policy: OfflinePolicy, hours: number): string {
  switch (policy) {
    case 'wait':
      return `The run is held and starts when the computer is back. If it is still away after ${hoursText(hours)}, that run is skipped and you are told.`;
    case 'skip':
      return 'That run is skipped and you are told. The next one runs as usual.';
    case 'hosted':
      return 'Only if your organisation allows cloud runs and your agents use an API key, never a personal subscription login. Otherwise Krama waits for the computer.';
  }
}

export const hoursText = (h: number): string => (h === 1 ? '1 hour' : `${h} hours`);

/** Hours as the form holds them to the minutes the API takes; `undefined` for anything that is not 1 minute to a week. */
export function waitMinutes(hours: string): number | undefined {
  const n = Number(hours);
  const m = Math.round(n * 60);
  return Number.isFinite(n) && m >= 1 && m <= 10080 ? m : undefined;
}

/** "Your computer", or the name of the machine when it is known. */
export function describeTarget(t: Schedule['target'], machine?: string): string {
  if (!t) return 'Wherever Krama places it';
  if (t.type === 'hosted') return 'A cloud sandbox';
  return machine ? `Your computer �${machine}�` : 'Your computer';
}

export function describeOffline(o: Schedule['offline']): string {
  const policy = o?.policy ?? 'wait';
  if (policy === 'wait')
    return `Wait up to ${hoursText((o?.waitMinutes ?? DEFAULT_WAIT_HOURS * 60) / 60)}`;
  return OFFLINE_LABEL[policy];
}

/** The sentence for a fire that is held, for the schedule's page. */
export function waitingText(w: ScheduleWaiting, when: (iso: string) => string): string {
  return `${w.message} It is skipped if the computer is not back by ${when(w.until)}.`;
}

/** For administrators: what each setting does exactly. */
export function offlineDetails(s: Pick<Schedule, 'target' | 'offline'>): [string, string][] {
  const rows: [string, string][] = [];
  if (s.target?.type === 'runner') rows.push(['Target runner', s.target.runnerId]);
  if (s.target?.type === 'hosted') rows.push(['Target', 'hosted sandbox']);
  const o = s.offline;
  rows.push(['Offline policy', o?.policy ?? 'wait (default)']);
  rows.push(['Wait', `${o?.waitMinutes ?? DEFAULT_WAIT_HOURS * 60} minutes after the fire time`]);
  return rows;
}
