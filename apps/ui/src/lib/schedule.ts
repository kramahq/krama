import type { Schedule } from '@kramahq/contract';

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
