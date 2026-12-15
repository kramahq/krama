import type { RunnerClock } from '../application/runner-registry.js';
import type { FakeClock } from './fakes.js';

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * A clock for runner grace periods that moves only when told to. Timers run in order of their due time, with every pending
 * promise continuation run in between, so code with `await` behaves as it would in real time. Pass a `FakeClock` to keep the
 * engine's own clock in step.
 */
export class ManualRunnerClock implements RunnerClock {
  private time: number;
  private seq = 0;
  private timers: Timer[] = [];

  constructor(
    start = Date.parse('2026-10-03T09:00:00.000Z'),
    private readonly engineClock?: FakeClock,
  ) {
    this.time = start;
  }

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const timer: Timer = { id: ++this.seq, at: this.time + Math.max(0, ms), fn };
    this.timers.push(timer);
    return timer.id;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((t) => t.id !== handle);
  }

  /** Timers not yet run. */
  get pending(): number {
    return this.timers.length;
  }

  /** Lets every promise continuation that is already queued run. */
  flush(): Promise<void> {
    return settle();
  }

  /** Moves time forward by `ms`, running each timer that becomes due, in order, with continuations in between. */
  async advance(ms: number): Promise<void> {
    const until = this.time + ms;
    await settle();
    for (;;) {
      let next: Timer | undefined;
      for (const t of this.timers)
        if (t.at <= until && (!next || t.at < next.at || (t.at === next.at && t.id < next.id)))
          next = t;
      if (!next) break;
      this.timers = this.timers.filter((t) => t !== next);
      this.engineClock?.advance(Math.max(0, next.at - this.time));
      this.time = Math.max(this.time, next.at);
      next.fn();
      await settle();
    }
    this.engineClock?.advance(Math.max(0, until - this.time));
    this.time = until;
    await settle();
  }
}
