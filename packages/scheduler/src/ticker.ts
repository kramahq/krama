import type { Job } from '@kramahq/engine';
import { RetryLater, type JobHandler, type Ticker, type TickerOptions } from './types.js';

const MAX_ERROR_LENGTH = 500;

function defaultBackoff(attempt: number): number {
  return Math.min(30_000 * 2 ** Math.max(attempt - 1, 0), 3_600_000);
}

function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > MAX_ERROR_LENGTH ? text.slice(0, MAX_ERROR_LENGTH) : text;
}

export function createTicker(options: TickerOptions): Ticker {
  const { jobs, clock, handlers } = options;
  const intervalMs = options.intervalMs ?? 5000;
  const batch = options.batch ?? 20;
  const leaseMs = options.leaseMs ?? 60_000;
  const maxAttempts = options.maxAttempts ?? 5;
  const backoffMs = options.backoffMs ?? defaultBackoff;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let inFlight: Promise<number> | undefined;

  // A failing report must never stop the other jobs in the look.
  function report(job: Job, error: unknown, givenUp: boolean): void {
    try {
      options.onError?.(job, error, givenUp);
    } catch {
      // onError must not throw; if it does, ignore it.
    }
  }

  async function handle(job: Job): Promise<void> {
    const handler: JobHandler | undefined = Object.hasOwn(handlers, job.kind)
      ? handlers[job.kind]
      : undefined;
    if (!handler) {
      const error = new Error(`No handler for job kind "${job.kind}"`);
      await jobs.fail(job.id, describe(error));
      report(job, error, true);
      return;
    }
    try {
      await handler(job);
    } catch (error) {
      if (error instanceof RetryLater) {
        // Not ready yet: this is not a failure, so attempts never give the job up.
        await jobs.fail(job.id, describe(error), error.at.toISOString());
        return;
      }
      const givenUp = job.attempts >= maxAttempts;
      if (givenUp) {
        await jobs.fail(job.id, describe(error));
      } else {
        const retryAt = new Date(clock.now().getTime() + backoffMs(job.attempts));
        await jobs.fail(job.id, describe(error), retryAt.toISOString());
      }
      report(job, error, givenUp);
      return;
    }
    await jobs.complete(job.id);
  }

  async function look(): Promise<number> {
    const due = await jobs.claimDue(clock.now(), batch, leaseMs);
    let handled = 0;
    for (const job of due) {
      // Earlier jobs in this look may have outlasted this claim; another server may hold the job by now.
      if (job.leaseUntil && job.leaseUntil <= clock.now().toISOString()) continue;
      await handle(job);
      handled++;
    }
    return handled;
  }

  function tick(): Promise<number> {
    const current = look();
    inFlight = current;
    const clear = () => {
      if (inFlight === current) inFlight = undefined;
    };
    current.then(clear, clear);
    return current;
  }

  function schedule(): void {
    if (!running) return;
    timer = setTimeout(() => {
      timer = undefined;
      // Queue errors must not kill the loop; the next look tries again.
      tick()
        .catch((error: unknown) => {
          try {
            options.onLoopError?.(error);
          } catch {
            // Must not throw; if it does, ignore it.
          }
        })
        .finally(schedule);
    }, intervalMs);
    timer.unref();
  }

  return {
    start() {
      if (running) return;
      running = true;
      schedule();
    },
    async stop() {
      running = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (inFlight) await inFlight.catch(() => undefined);
    },
    tick,
  };
}
