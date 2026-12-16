import {
  ORG_LOCAL,
  QUOTA_KEYS,
  type OrgId,
  type QuotaKey,
  type QuotaLimits,
  type QuotaOverrides,
  type RunStatus,
} from '@kramahq/contract';

/**
 * Quotas per organisation (ADR-0036). Everything here is pure: the limits that apply, and what each rule says about a
 * request given the numbers. The application service reads the numbers; these functions decide.
 */

/** No limits: a local install, and a self-hosted deployment that sets none. */
export const UNLIMITED: QuotaLimits = {
  concurrentRuns: null,
  runsPerDay: null,
  sandboxMinutesPerMonth: null,
  storageBytes: null,
  runners: null,
};

/**
 * The statuses in which a run holds one of the organisation's slots: everything open. A run that is paused, asleep or
 * waiting for a person still holds it, so pausing and resuming cannot be used to get round the limit.
 */
export const SLOT_STATUSES: readonly RunStatus[] = [
  'planning',
  'running',
  'paused',
  'awaiting_decision',
  'waiting',
  'blocked',
  'interrupted',
];

/**
 * The limits that apply to an organisation: what was set for it, quota by quota, over the deployment's defaults. The
 * built-in organisation of a local install takes no default (it is unlimited unless someone sets a limit on it).
 */
export function effectiveLimits(
  orgId: OrgId,
  defaults: QuotaOverrides | undefined,
  overrides: QuotaOverrides | undefined,
): QuotaLimits {
  const out: QuotaLimits = { ...UNLIMITED };
  for (const k of QUOTA_KEYS) {
    const own = overrides?.[k];
    const base = orgId === ORG_LOCAL ? undefined : defaults?.[k];
    out[k] = own !== undefined ? own : (base ?? null);
  }
  return out;
}

/** A day (`2026-12-16`) and a month (`2026-12`) in UTC: the periods the counters are for. */
export const dayOf = (at: Date): string => at.toISOString().slice(0, 10);
export const monthOf = (at: Date): string => at.toISOString().slice(0, 7);

/** The counter keys, one place, so the service and the stores agree. */
export const COUNTER = {
  runsDay: (day: string) => `runs.day:${day}`,
  sandboxMonth: (month: string) => `sandbox.ms:${month}`,
  storage: 'storage.bytes',
  /** Per-run sandboxes started, ever (M13.6c): the pool controller reads its rate, never a day's total. */
  sandboxStarts: 'sandbox.starts',
} as const;

export type QuotaRefusal = {
  quota: QuotaKey;
  limit: number;
  used: number;
  /** One plain sentence, for the person whose request was refused. */
  message: string;
};

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

const bytes = (n: number): string => {
  if (n < 1000) return `${n} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n;
  let u = -1;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v >= 100 ? Math.round(v) : Math.round(v * 10) / 10} ${units[u]}`;
};

/** The numbers a request to start a run is judged by. */
export interface RunAdmissionInput {
  limits: QuotaLimits;
  /** Runs created today, this one not counted. */
  runsToday: number;
  /** Runs that hold a slot now. */
  openRuns: number;
  /** Runs already waiting for one. */
  queuedRuns: number;
  storageBytes: number;
  sandboxMs: number;
}

export type RunAdmission =
  | { action: 'start' }
  | { action: 'queue'; limit: number; position: number; message: string }
  | { action: 'refuse'; refusal: QuotaRefusal };

/**
 * What happens to a new run. The hard limits come first and refuse it (runs per day, storage, sandbox time). Only then
 * the concurrent limit, which never refuses: the run waits its turn, behind the runs already queued.
 */
export function admitRun(i: RunAdmissionInput): RunAdmission {
  const { limits } = i;
  if (limits.runsPerDay !== null && i.runsToday >= limits.runsPerDay)
    return refuse(
      'runsPerDay',
      limits.runsPerDay,
      i.runsToday,
      `Your organisation has reached its limit of ${plural(limits.runsPerDay, 'run', 'runs')} a day. Try again tomorrow, or ask an administrator to raise the limit.`,
    );
  const storage = storageRefusal(limits, i.storageBytes, 0);
  if (storage) return { action: 'refuse', refusal: storage };
  const sandbox = sandboxRefusal(limits, i.sandboxMs);
  if (sandbox) return { action: 'refuse', refusal: sandbox };
  if (limits.concurrentRuns !== null && (i.openRuns >= limits.concurrentRuns || i.queuedRuns > 0)) {
    // Runs already waiting go first, so a new one never jumps the queue even when a slot has just opened.
    return {
      action: 'queue',
      limit: limits.concurrentRuns,
      position: i.queuedRuns + 1,
      message: queuedMessage(limits.concurrentRuns),
    };
  }
  return { action: 'start' };
}

/** Whether this month's hosted sandbox time is used up. Placement reads it: a run that would need a sandbox is refused. */
export function sandboxRefusal(limits: QuotaLimits, sandboxMs: number): QuotaRefusal | undefined {
  if (limits.sandboxMinutesPerMonth === null) return undefined;
  const usedMin = Math.floor(sandboxMs / 60_000);
  if (usedMin < limits.sandboxMinutesPerMonth) return undefined;
  return {
    quota: 'sandboxMinutesPerMonth',
    limit: limits.sandboxMinutesPerMonth,
    used: usedMin,
    message: `Your organisation has used its ${plural(limits.sandboxMinutesPerMonth, 'minute', 'minutes')} of hosted sandbox time this month. It starts again next month, or an administrator can raise the limit.`,
  };
}

/** The sentence a queued run carries, and the interface shows. */
export const queuedMessage = (limit: number): string =>
  `Your organisation is at its limit of ${plural(limit, 'active run', 'active runs')}; this one starts when one finishes.`;

/** Whether `adding` more bytes would pass the storage limit. `adding` 0 asks whether the limit is already reached. */
export function storageRefusal(
  limits: QuotaLimits,
  used: number,
  adding: number,
): QuotaRefusal | undefined {
  const max = limits.storageBytes;
  if (max === null) return undefined;
  if (adding === 0 ? used < max : used + adding <= max) return undefined;
  return {
    quota: 'storageBytes',
    limit: max,
    used,
    message: `Your organisation has used its ${bytes(max)} of storage (${bytes(used)} in use). Delete files you no longer need, or ask an administrator to raise the limit.`,
  };
}

/** Whether one more runner may connect. `connected` does not count the one asking. */
export function runnerRefusal(limits: QuotaLimits, connected: number): QuotaRefusal | undefined {
  const max = limits.runners;
  if (max === null || connected < max) return undefined;
  return {
    quota: 'runners',
    limit: max,
    used: connected,
    message: `Your organisation is at its limit of ${plural(max, 'connected runner', 'connected runners')}. Disconnect one, or ask an administrator to raise the limit.`,
  };
}

function refuse(quota: QuotaKey, limit: number, used: number, message: string): RunAdmission {
  return { action: 'refuse', refusal: { quota, limit, used, message } };
}

/** How many queued runs may start when `open` hold slots: all of them without a limit. */
export function freeSlots(limits: QuotaLimits, open: number): number {
  return limits.concurrentRuns === null
    ? Number.POSITIVE_INFINITY
    : Math.max(0, limits.concurrentRuns - open);
}
