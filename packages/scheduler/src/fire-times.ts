import { Cron } from 'croner';
import type { TimeTrigger } from './types.js';

const MAX_PREVIEW = 50;

/** A 5-field cron expression (minute to weekday), or an `@daily` style nickname. Seconds are not offered. */
function checkFieldCount(expression: string): void {
  const trimmed = expression.trim();
  if (trimmed.startsWith('@')) return;
  if (trimmed.split(/\s+/).length !== 5) {
    throw new Error(
      `Invalid cron expression "${expression}": expected 5 fields (minute hour day month weekday)`,
    );
  }
}

function cronFor(expression: string, timezone: string): Cron {
  try {
    checkFieldCount(expression);
    return new Cron(expression, { timezone });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (reason.includes(expression)) throw error instanceof Error ? error : new Error(reason);
    throw new Error(`Invalid cron expression "${expression}" (timezone "${timezone}"): ${reason}`, {
      cause: error,
    });
  }
}

function checkInterval(everySeconds: number): void {
  if (!Number.isFinite(everySeconds) || everySeconds <= 0) {
    throw new RangeError(`Interval everySeconds must be a positive number, got ${everySeconds}`);
  }
}

/**
 * The first time the trigger fires strictly after `after`, or undefined when it never fires again.
 * `anchor` keeps an interval on a fixed grid (anchor + k * everySeconds); without it the next fire is `after + everySeconds`.
 */
export function nextFireAt(trigger: TimeTrigger, after: Date, anchor?: Date): Date | undefined {
  switch (trigger.type) {
    case 'once': {
      const at = new Date(trigger.at);
      if (Number.isNaN(at.getTime())) throw new RangeError(`Invalid once time "${trigger.at}"`);
      return at.getTime() > after.getTime() ? at : undefined;
    }
    case 'interval': {
      checkInterval(trigger.everySeconds);
      const step = trigger.everySeconds * 1000;
      if (!anchor) return new Date(after.getTime() + step);
      if (after.getTime() < anchor.getTime()) return new Date(anchor.getTime());
      const k = Math.floor((after.getTime() - anchor.getTime()) / step) + 1;
      return new Date(anchor.getTime() + k * step);
    }
    case 'cron': {
      const cron = cronFor(trigger.expression, trigger.timezone);
      // A bad timezone may only show when the next run is worked out.
      try {
        return cron.nextRun(after) ?? undefined;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Invalid cron expression "${trigger.expression}" (timezone "${trigger.timezone}"): ${reason}`,
          { cause: error },
        );
      }
    }
  }
}

/** The next `count` fire times from `from` (at most 50), for showing a person what a schedule will do. */
export function previewFires(
  trigger: TimeTrigger,
  from: Date,
  count: number,
  anchor?: Date,
): Date[] {
  const wanted = Math.min(Math.max(Math.floor(count), 0), MAX_PREVIEW);
  const out: Date[] = [];
  let cursor = from;
  while (out.length < wanted) {
    const next = nextFireAt(trigger, cursor, anchor);
    if (!next) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

/** A human-readable problem with the trigger, or undefined when it is fine. Never throws. */
export function validateTrigger(trigger: TimeTrigger): string | undefined {
  try {
    nextFireAt(trigger, new Date());
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
