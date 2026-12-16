import type { Run, RunRunner } from '@kramahq/contract';
import { DomainError } from '../domain/errors.js';
import type { DomainEvent } from '../domain/events.js';
import { awayChoices, awayOptions, isRunnerUp } from '../domain/runner-presence.js';
import { SYSTEM, publish, type Ctx } from './context.js';
import type { RunnerStatus, RunnerWatch } from '../ports/index.js';
import type { RunService } from './run-service.js';

/** Thrown inside a delegation when its runner stayed away past the grace period. The step is parked, not failed. */
export class RunnerAwayError extends Error {
  override name = 'RunnerAwayError';
  constructor(readonly runnerId: string) {
    super(`Runner ${runnerId} was away for longer than the grace period`);
  }
}

export interface AwayGuardOptions {
  watch: RunnerWatch;
  runnerId: string;
  /** The runner went away. Called in order with `back`, one at a time. */
  away: (s: RunnerStatus) => Promise<void> | void;
  /** The runner is back (`connected` after a resume, or `reset` on a new session). */
  back: (s: RunnerStatus) => Promise<void> | void;
  onError?: (e: unknown, where: string) => void;
}

/**
 * Watches the runner of one delegation for its length. While the runner is away the step shows `waiting_on_runner`; when it
 * is back the step carries on; when the grace period runs out `expiry` settles, and the delegation stops waiting. Its callbacks
 * run one at a time in the order things happened.
 */
export class AwayGuard {
  private off: (() => void) | undefined;
  private cancelTimer: (() => void) | undefined;
  private chain: Promise<void> = Promise.resolve();
  private away = false;
  private waiters: ((r: 'back' | 'expired') => void)[] = [];
  private resolveExpiry!: () => void;
  /** Settles when the grace period is over (never otherwise). */
  readonly expiry: Promise<void>;
  expired = false;

  constructor(private readonly o: AwayGuardOptions) {
    this.expiry = new Promise<void>((r) => (this.resolveExpiry = r));
  }

  get runnerId(): string {
    return this.o.runnerId;
  }

  start(): this {
    this.off = this.o.watch.subscribe((s) => {
      if (s.runnerId === this.o.runnerId) this.apply(s);
    });
    const cur = this.o.watch.get(this.o.runnerId);
    if (cur?.state === 'disconnected') this.apply(cur);
    return this;
  }

  /** Stops watching and waits for the callbacks that were already started. */
  async stop(): Promise<void> {
    this.off?.();
    this.cancelTimer?.();
    this.release('back');
    await this.chain;
  }

  isAway(): boolean {
    return this.away;
  }

  /** Resolves when the runner is back (at once if it is not away), or `expired` when the grace period ends first. */
  waitBack(): Promise<'back' | 'expired'> {
    if (this.expired) return Promise.resolve('expired');
    if (!this.away) return Promise.resolve('back');
    return new Promise((r) => this.waiters.push(r));
  }

  private release(r: 'back' | 'expired'): void {
    for (const w of this.waiters.splice(0)) w(r);
  }

  private run(fn: () => Promise<void> | void, where: string): void {
    this.chain = this.chain.then(fn).catch((e: unknown) => this.o.onError?.(e, where));
  }

  private apply(s: RunnerStatus): void {
    if (s.state === 'disconnected') {
      if (this.away) return;
      this.away = true;
      this.run(() => this.o.away(s), 'runner away');
      const left = (s.graceEndsAt ?? this.o.watch.now() + s.graceMs) - this.o.watch.now();
      this.cancelTimer = this.o.watch.after(left, () => {
        if (!this.away) return;
        this.expired = true;
        this.resolveExpiry();
        this.release('expired');
      });
      return;
    }
    if (!this.away) return;
    this.away = false;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.run(() => this.o.back(s), 'runner back');
    this.release('back');
  }
}

const EXPIRED: unique symbol = Symbol('expired');

/**
 * Passes events through, and throws `RunnerAwayError` when the guard's grace period ends while the source is still silent.
 * The source is left to end by itself; nothing is sent to the agent, and its task is not canceled.
 */
export async function* watched<T>(
  src: AsyncIterable<T>,
  guard: AwayGuard | undefined,
  runnerId: string,
): AsyncGenerator<T> {
  if (!guard) {
    yield* src;
    return;
  }
  const it = src[Symbol.asyncIterator]();
  const gone = guard.expiry.then(() => EXPIRED);
  for (;;) {
    const pending = it.next();
    pending.catch(() => undefined);
    const r = await Promise.race([pending, gone]);
    if (typeof r === 'symbol') {
      void Promise.resolve(it.return?.(undefined)).catch(() => undefined);
      throw new RunnerAwayError(runnerId);
    }
    if (r.done) return;
    yield r.value;
  }
}

const minutes = (ms: number): string => {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m >= 120 && m % 60 === 0 ? `${m / 60} hours` : m === 1 ? '1 minute' : `${m} minutes`;
};

/** The sentence a run records when it is paused for an absent runner. */
export const awayReason = (graceMs: number, runnerId: string): string =>
  `Runner ${runnerId} was away for more than ${minutes(graceMs)}. Resume the run when it is back.`;

/**
 * What the engine does about runners coming and going, for one organisation (ADR-0035): it tells the event log, keeps
 * each affected run's `runner` record up to date, and once a runner has been away past its grace period it pauses the runs on
 * it, with the reason, and tells the owner through the notifier. Runs are never failed because a runner was quiet.
 */
export class RunnerAwayService {
  private readonly timers = new Map<string, () => void>();
  private off: (() => void) | undefined;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly c: Ctx,
    private readonly runs: RunService,
    /** Settles the steps still waiting on a runner (no message is ever sent again). */
    private readonly settleSteps: (runId: string) => Promise<unknown>,
    private readonly onError?: (e: unknown, where: string) => void,
  ) {}

  private get watch(): RunnerWatch | undefined {
    return this.c.p.runners;
  }

  /** Starts listening to the runners of this organisation. Returns how to stop. */
  start(): () => void {
    const watch = this.watch;
    if (!watch || this.off) return () => undefined;
    // A run of this organisation that ends is no runner's any more: its lease is released (every organisation has its own engine).
    const offEvents = this.c.p.events.subscribe((e) => {
      if (
        e.runId &&
        (e.type === 'run.completed' || e.type === 'run.failed' || e.type === 'run.stopped')
      )
        watch.runEnded?.(e.runId);
    });
    const offWatch = watch.subscribe((s, prev) => {
      if (s.orgId !== this.c.p.orgId) return;
      this.chain = this.chain
        .then(() => this.onChange(s, prev))
        .catch((e: unknown) => this.onError?.(e, 'runner change'));
    });
    this.off = () => {
      offEvents();
      offWatch();
    };
    return () => this.stop();
  }

  stop(): void {
    this.off?.();
    this.off = undefined;
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
  }

  /** Resolves when the changes reported so far have been applied (for tests and shutdown). */
  settled(): Promise<void> {
    return this.chain;
  }

  /** What a run knows of its runner right now. */
  describe(s: RunnerStatus, runId: string, pause?: RunRunner['pause']): RunRunner {
    const lease = this.watch?.leaseOf?.(s.runnerId, runId);
    return {
      id: s.runnerId,
      ...(s.kind ? { kind: s.kind } : {}),
      state: s.state,
      since: new Date(s.since).toISOString(),
      lastSeen: new Date(s.lastSeen).toISOString(),
      ...(s.session ? { session: s.session } : {}),
      ...(lease ? { lease } : {}),
      graceMs: s.graceMs,
      ...(s.graceEndsAt !== undefined
        ? { graceEndsAt: new Date(s.graceEndsAt).toISOString() }
        : {}),
      ...(s.unattended ? { unattended: true } : {}),
      ...(pause ? { pause } : {}),
    };
  }

  /** Runs of this organisation that have agents on the runner, or carry its record. */
  async runsOn(runnerId: string): Promise<Run[]> {
    const ids = new Set<string>();
    for (const a of this.c.p.agents?.list() ?? [])
      if (a.runnerId === runnerId && a.assignment?.runId && a.status !== 'stopped')
        ids.add(a.assignment.runId);
    const out = new Map<string, Run>();
    for (const id of ids) {
      const r = (await this.c.p.store.runs.get(id))?.value.run;
      if (r) out.set(id, r);
    }
    for (const status of ['paused', 'running', 'awaiting_decision'] as const) {
      const { items } = await this.c.p.store.runs.list({ status: [status], limit: 100 });
      for (const { value } of items)
        if (value.run.runner?.id === runnerId) out.set(value.run.id, value.run);
    }
    return [...out.values()].filter((r) => !['completed', 'failed', 'stopped'].includes(r.status));
  }

  private async onChange(s: RunnerStatus, prev: RunnerStatus['state'] | undefined): Promise<void> {
    const at = new Date(s.since).toISOString();
    const evt: DomainEvent = {
      type: `runner.${s.state}`,
      subject: { type: 'runner', id: s.runnerId },
      data: {
        runnerId: s.runnerId,
        state: s.state,
        ...(prev ? { previous: prev } : {}),
        since: at,
        graceMs: s.graceMs,
        ...(s.graceEndsAt !== undefined
          ? { graceEndsAt: new Date(s.graceEndsAt).toISOString() }
          : {}),
        ...(s.unattended ? { unattended: true } : {}),
      },
    };
    await publish(this.c, [evt], SYSTEM);

    this.timers.get(s.runnerId)?.();
    this.timers.delete(s.runnerId);
    const runs = await this.runsOn(s.runnerId);

    if (s.state === 'disconnected') {
      for (const run of runs) {
        const keep = run.runner?.pause;
        await this.runs.noteRunner(run.id, this.describe(s, run.id, keep));
      }
      const left = (s.graceEndsAt ?? s.since + s.graceMs) - (this.watch?.now() ?? Date.now());
      this.timers.set(
        s.runnerId,
        this.watch!.after(left, () => {
          this.chain = this.chain
            .then(() => this.expire(s.runnerId))
            .catch((e: unknown) => this.onError?.(e, 'runner grace'));
        }),
      );
      return;
    }

    const policy = this.watch!.policy(s.orgId);
    for (const run of runs) {
      const pause = run.runner?.pause;
      if (!pause) {
        await this.runs.noteRunner(run.id, undefined);
        continue;
      }
      if (policy.autoResume && run.status === 'paused') {
        try {
          await this.runs.resume(run.id, SYSTEM);
          continue;
        } catch (e) {
          this.onError?.(e, 'auto resume');
        }
      }
      await this.runs.noteRunner(
        run.id,
        this.describe(s, run.id, { ...pause, options: this.options(s) }),
      );
    }
  }

  private options(s: RunnerStatus): ('resume' | 'move')[] {
    return awayChoices(awayOptions(this.watch!.policy(s.orgId), s.state));
  }

  /** The grace period ended: runs still waiting for the runner are paused, with the reason. */
  private async expire(runnerId: string): Promise<void> {
    const s = this.watch?.get(runnerId);
    if (!s || s.state !== 'disconnected') return;
    for (const run of await this.runsOn(runnerId)) await this.pauseRun(run.id, s);
  }

  /**
   * Pauses a run that was waiting for a runner past the grace period. Safe to repeat and to race with a delegation
   * that reached the same conclusion: a run that is not running stays as it is.
   */
  async pauseRun(runId: string, s: RunnerStatus): Promise<Run | undefined> {
    const now = new Date(this.watch?.now() ?? Date.now()).toISOString();
    return this.runs.pauseForRunner(
      runId,
      this.describe(s, runId, { at: now, options: this.options(s) }),
      awayReason(s.graceMs, s.runnerId),
    );
  }

  /**
   * Before a run paused for a runner is resumed: the runner must be back, and the steps that waited for it are settled
   * from what their agents hold (a finished task is taken over; nothing is sent again).
   */
  async beforeResume(run: Run): Promise<void> {
    const away = run.runner;
    if (!away?.pause) return;
    const s = this.watch?.get(away.id);
    if (s && !isRunnerUp(s.state))
      throw new DomainError(
        'runner_unavailable',
        `Runner ${away.id} is not connected yet. Resume the run when it is back.`,
        { runnerId: away.id },
      );
    await this.settleSteps(run.id);
  }
}
