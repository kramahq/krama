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

// ---- A cron expression in words ---------------------------------------------------------------------------------

const DAY_NAMES = [
  'Sundays',
  'Mondays',
  'Tuesdays',
  'Wednesdays',
  'Thursdays',
  'Fridays',
  'Saturdays',
] as const;

/** A plain number in `min`..`max`, or undefined for anything else (names, ranges, steps, signs). */
function num(field: string, min: number, max: number): number | undefined {
  if (!/^\d{1,2}$/.test(field)) return undefined;
  const n = Number(field);
  return n >= min && n <= max ? n : undefined;
}

/** The N of a `*\/N` step, or undefined. */
const DAY_SHORT = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

function step(field: string, max: number): number | undefined {
  const m = /^\*\/(\d{1,2})$/.exec(field);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n >= 1 && n <= max ? n : undefined;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** "Mondays", "Mondays and Thursdays", "Mondays, Wednesdays and Fridays". */
function listDays(days: number[]): string {
  const names = days.map((d) => DAY_NAMES[d % 7]!);
  if (names.length === 1) return names[0]!;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * A five-field cron expression in plain words ("Weekdays at 09:00"), for the common shapes only. Anything it does not
 * fully understand gives undefined, so the caller falls back to the expression itself rather than saying something wrong.
 */
export function cronInWords(expression: string): string | undefined {
  const f = expression.trim().split(/\s+/);
  if (f.length !== 5) return undefined;
  const [mi, ho, dom, mon, dowRaw] = f as [string, string, string, string, string];
  if (mon !== '*') return undefined;
  // A day may be written by name (MON, mon-fri): read it as its number.
  const dow = dowRaw
    .toUpperCase()
    .replace(/SUN|MON|TUE|WED|THU|FRI|SAT/g, (d) => String(DAY_SHORT.indexOf(d)));

  // Every N minutes: */N * * * *
  const everyMin = step(mi, 59);
  if (everyMin !== undefined)
    return ho === '*' && dom === '*' && dow === '*'
      ? everyMin === 1
        ? 'Every minute'
        : `Every ${everyMin} minutes`
      : undefined;

  const minute = num(mi, 0, 59);
  if (minute === undefined) return undefined;

  if (dom === '*' && dow === '*') {
    if (ho === '*') return `Every hour at :${pad(minute)}`;
    const everyHr = step(ho, 23);
    if (everyHr !== undefined)
      return everyHr === 1
        ? `Every hour at :${pad(minute)}`
        : `Every ${everyHr} hours at :${pad(minute)}`;
  }

  const hour = num(ho, 0, 23);
  if (hour === undefined) return undefined;
  const at = `${pad(hour)}:${pad(minute)}`;

  if (dow === '*') {
    if (dom === '*') return `Every day at ${at}`;
    const day = num(dom, 1, 31);
    return day === undefined ? undefined : `On day ${day} of every month at ${at}`;
  }
  if (dom !== '*') return undefined;
  if (dow === '1-5') return `Weekdays at ${at}`;
  if (dow === '0,6' || dow === '6,0') return `Weekends at ${at}`;

  const days: number[] = [];
  for (const part of dow.split(',')) {
    const d = num(part, 0, 7);
    if (d === undefined) return undefined;
    // 0 and 7 are both Sunday; say each day once.
    if (!days.some((x) => x % 7 === d % 7)) days.push(d);
  }
  return `${listDays(days)} at ${at}`;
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
  'Your machine must be on and connected; it may sleep only if you allow keep-awake.';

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
  return machine ? `Your computer “${machine}”` : 'Your computer';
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

/** An ISO 8601 duration ("PT8H", "P1DT2H") in words ("8 hours", "1 day 2 hours"); the raw text when it is another shape. */
export function durationInWords(iso: string): string {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso);
  if (!m || iso === 'P' || iso.endsWith('T')) return iso;
  const units = ['day', 'hour', 'minute', 'second'];
  const parts = m
    .slice(1)
    .map((v, i) =>
      v && Number(v) > 0 ? `${Number(v)} ${units[i]}${Number(v) === 1 ? '' : 's'}` : '',
    )
    .filter(Boolean);
  return parts.length ? parts.join(' ') : iso;
}

// ---- Editing a schedule ------------------------------------------------------------------------------------------

/** Seconds in each unit the form offers for "every". */
export const INTERVAL_UNITS = { min: 60, hr: 3600, day: 86_400 } as const;
export type IntervalUnit = keyof typeof INTERVAL_UNITS;

/** An interval as the form shows it: the largest unit that divides it evenly, so 7200 is "2 hours", not "120 minutes". */
export function intervalParts(seconds: number): { every: string; unit: IntervalUnit } {
  for (const unit of ['day', 'hr'] as const)
    if (seconds % INTERVAL_UNITS[unit] === 0)
      return { every: String(seconds / INTERVAL_UNITS[unit]), unit };
  return { every: String(seconds / 60), unit: 'min' };
}

/** An instant as the value of a `datetime-local` box: the local wall-clock time, with no zone. */
export function localInputValue(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** JSON with the keys in order, so two objects that say the same thing compare equal whatever order they were built in. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

/** The fields of a patch that differ from what the schedule has now. A webhook's address is the server's, so it is not compared. */
export function changedFields(
  current: Schedule,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const same = (key: string, a: unknown, b: unknown) =>
    key === 'trigger' &&
    (a as Trigger | undefined)?.type === 'webhook' &&
    (b as Trigger | undefined)?.type === 'webhook'
      ? (a as { secretRef: string }).secretRef === (b as { secretRef: string }).secretRef &&
        (a as { filter?: string }).filter === (b as { filter?: string }).filter
      : stableJson(a) === stableJson(b);
  return Object.fromEntries(
    Object.entries(next).filter(
      ([k, v]) => !same(k, (current as unknown as Record<string, unknown>)[k], v),
    ),
  );
}
