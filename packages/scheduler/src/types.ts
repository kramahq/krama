import type { Schedule } from '@kramahq/contract';
import type { Clock, Job, JobQueue } from '@kramahq/engine';

/** The triggers that fire by the clock. Webhook and event triggers fire when something arrives, not by time. */
export type TimeTrigger = Extract<Schedule['trigger'], { type: 'cron' | 'interval' | 'once' }>;

/**
 * Does the work of one job kind. Resolving marks the job done. Throwing `RetryLater` puts it back for that time;
 * any other error is retried with backoff until `maxAttempts`, then the job is failed and reported.
 * A handler may be called more than once for the same job (a lease that lapsed), so it must be safe to repeat.
 */
export type JobHandler = (job: Job) => Promise<void>;

/** Thrown by a handler that is not ready yet (the thing it waits on has not happened). Does not count as a failure. */
export class RetryLater extends Error {
  constructor(
    message: string,
    readonly at: Date,
  ) {
    super(message);
    this.name = 'RetryLater';
  }
}

export interface TickerOptions {
  /** Where due jobs are claimed and settled: one queue, or every organisation's (`jobsAcrossOrgs` in the engine). */
  jobs: Pick<JobQueue, 'claimDue' | 'complete' | 'fail'>;
  clock: Clock;
  /** Handler per job kind. A due job whose kind has no handler is failed with a clear error, never dropped. */
  handlers: Record<string, JobHandler>;
  /** How often due jobs are looked for. Default 5000. */
  intervalMs?: number;
  /** Most jobs taken per look. Default 20. */
  batch?: number;
  /** How long a claim is held before another server may take the job. Default 60000. */
  leaseMs?: number;
  /** Claims after which a failing job is given up. Default 5. */
  maxAttempts?: number;
  /** Wait before the next try, by attempt number from 1. Default: 30 s doubling, at most 1 h. */
  backoffMs?: (attempt: number) => number;
  /** Told about every handler error and every job given up. Must not throw. */
  onError?: (job: Job, error: unknown, givenUp: boolean) => void;
  /** Told when a look started by the timer could not use the queue (the store is down). The loop goes on. Must not throw. */
  onLoopError?: (error: unknown) => void;
}

/** The one timer loop. It only claims due jobs and hands each to its handler. */
export interface Ticker {
  /** Starts looking for due jobs every `intervalMs`. Looks never overlap. Idempotent. */
  start(): void;
  /** Stops the timer and waits for the look in progress to finish. Idempotent. */
  stop(): Promise<void>;
  /** One look, now: claims due jobs and runs their handlers. Returns how many jobs it handled. Used by tests. */
  tick(): Promise<number>;
}
