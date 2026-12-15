import type { FireTimes, TimeTrigger } from '../ports/index.js';

type CronTrigger = Extract<TimeTrigger, { type: 'cron' }>;

/**
 * Fire times for tests. `once` and `interval` follow the real rules exactly; cron is whatever `cron` says, because
 * calendar maths is not the engine's business (set it per test, or leave it out to refuse cron triggers).
 */
export class FakeFireTimes implements FireTimes {
  constructor(public cron?: (trigger: CronTrigger, after: Date) => Date | undefined) {}

  next(trigger: TimeTrigger, after: Date, anchor?: Date): Date | undefined {
    switch (trigger.type) {
      case 'once': {
        const at = new Date(trigger.at);
        return at.getTime() > after.getTime() ? at : undefined;
      }
      case 'interval': {
        const step = trigger.everySeconds * 1000;
        if (!anchor) return new Date(after.getTime() + step);
        if (after.getTime() < anchor.getTime()) return new Date(anchor.getTime());
        const k = Math.floor((after.getTime() - anchor.getTime()) / step) + 1;
        return new Date(anchor.getTime() + k * step);
      }
      case 'cron':
        return this.cron?.(trigger, after);
    }
  }

  validate(trigger: TimeTrigger): string | undefined {
    switch (trigger.type) {
      case 'once':
        return Number.isNaN(new Date(trigger.at).getTime())
          ? `"${trigger.at}" is not a time`
          : undefined;
      case 'interval':
        return Number.isFinite(trigger.everySeconds) && trigger.everySeconds > 0
          ? undefined
          : 'The interval must be a positive number of seconds';
      case 'cron':
        return this.cron ? undefined : 'Cron triggers are not available in this fake';
    }
  }
}
