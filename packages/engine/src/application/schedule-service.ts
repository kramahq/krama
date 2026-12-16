import type {
  ActorRef,
  CreateRun,
  Run,
  RunStatus,
  Schedule,
  ScheduleWaiting,
} from '@kramahq/contract';
import { DomainError } from '../domain/errors.js';
import type { DomainEvent } from '../domain/events.js';
import { isTerminalRun } from '../domain/run-machine.js';
import { decideOffline, type OfflineDecision } from '../domain/schedule-target.js';
import {
  VersionConflictError,
  type FireTimes,
  type Job,
  type Page,
  type ScheduleQuery,
  type Store,
  type TimeTrigger,
  type Versioned,
} from '../ports/index.js';
import { SYSTEM, audit, needJobs, nowIso, publish, type Ctx } from './context.js';
import type { RunService } from './run-service.js';

/** What a person (or an agent, as a proposal) gives to create a schedule. */
export type ScheduleDraft = Pick<
  Schedule,
  'name' | 'pack' | 'trigger' | 'input' | 'policies' | 'budget'
> &
  Partial<Pick<Schedule, 'description' | 'projectId' | 'target' | 'offline'>> & {
    /** Created as `proposed`: it waits for a person to confirm it and never fires before that. */
    proposed?: boolean;
  };

/** The fields of a schedule that can be changed. */
export type SchedulePatch = Partial<
  Pick<
    Schedule,
    | 'name'
    | 'description'
    | 'pack'
    | 'projectId'
    | 'trigger'
    | 'input'
    | 'policies'
    | 'budget'
    | 'target'
    | 'offline'
  >
>;

export interface FireOptions {
  /**
   * The time this fire is for (default: now). It is part of the idempotency key, so whoever repeats a delivery (a webhook
   * retry, a job handled twice) must pass the same time to get the same run.
   */
  at?: Date;
  /** What the trigger carried; the run sees it as `params.trigger`. */
  payload?: Record<string, unknown>;
  /** A person asked for it ("fire now"): a paused schedule fires anyway. A proposed one never does. */
  manual?: boolean;
}

export type FireResult =
  | { outcome: 'started'; run: Run }
  /** This fire time already started a run; nothing new was created. */
  | { outcome: 'duplicate'; run: Run }
  | { outcome: 'skipped'; reason: SkipReason }
  /**
   * The machine the schedule targets cannot take the run now. The fire is held and looked at again every half minute until
   * `until`, when it is skipped. Nothing was started.
   */
  | { outcome: 'waiting'; until: string; reason: ScheduleWaiting['reason']; message: string }
  /** The schedule is not active, so nothing happened and nothing was written. */
  | { outcome: 'ignored'; status: Schedule['status'] }
  /** The run could not be started; the schedule is now in `error`. */
  | { outcome: 'failed'; error: string };

export type SkipReason =
  'overlap' | 'missed' | 'offline' | 'not_accepting' | 'unknown_runner' | 'wait_expired';

const OPEN_STATUSES: RunStatus[] = [
  'queued',
  'planning',
  'running',
  'paused',
  'awaiting_decision',
  'waiting',
  'blocked',
  'interrupted',
];
const FIRE_JOB = 'schedule.fire';
/** A fire held for its machine is looked at again by this job. */
export const RETRY_JOB = 'schedule.fire.retry';
const RETRY_EVERY_MS = 30_000;
/** A job handled later than this after its time counts as missed. */
const MISSED_AFTER_MS = 60_000;
const MAX_PREVIEW = 50;

const isTime = (t: Schedule['trigger']): t is TimeTrigger =>
  t.type === 'cron' || t.type === 'interval' || t.type === 'once';

const ev = (type: DomainEvent['type'], id: string, data: Record<string, unknown>): DomainEvent => ({
  type,
  subject: { type: 'schedule', id },
  data,
});

function needSchedules(store: Store): NonNullable<Store['schedules']> {
  needJobs(store);
  if (!store.schedules) throw new DomainError('triggers_unavailable', 'Triggers are not available');
  return store.schedules;
}

/** Schedules: what starts a run without a person. Time triggers are timer jobs; webhook and event ones call `fire`. */
export class ScheduleService {
  constructor(
    private readonly c: Ctx,
    private readonly runs: RunService,
    /** Starts the orchestrator of a run a trigger created (the server's runner). */
    private readonly startRun?: (run: Run) => Promise<void>,
  ) {}

  async create(input: ScheduleDraft, actor: ActorRef): Promise<Versioned<Schedule>> {
    const { c } = this;
    needSchedules(c.p.store);
    const { proposed, ...def } = input;
    const saved = await c.p.store.transaction(async (tx) => {
      const now = c.p.clock.now();
      const s: Schedule = {
        ...def,
        id: c.p.ids.next('sch'),
        status: proposed === true ? 'proposed' : 'active',
        owner: actor,
        createdAt: now.toISOString(),
        links: {},
      };
      await this.check(tx, s, now);
      // A proposed schedule has no next time: it does not fire, and the time is worked out when it is confirmed.
      if (s.status === 'active') await this.arm(tx, s, now);
      const out = await needSchedules(tx).put(s);
      await audit(
        c,
        tx,
        actor,
        'schedule.created',
        { type: 'schedule', id: s.id },
        { status: s.status, trigger: s.trigger.type },
      );
      return out;
    });
    return saved;
  }

  async get(id: string): Promise<Versioned<Schedule>> {
    return this.load(this.c.p.store, id);
  }

  async list(query: ScheduleQuery = {}): Promise<Page<Versioned<Schedule>>> {
    return needSchedules(this.c.p.store).list(query);
  }

  /** Changes a schedule. A new trigger replaces the timer; `expectedVersion` makes it conditional (412 otherwise). */
  patch(
    id: string,
    changes: SchedulePatch,
    actor: ActorRef,
    expectedVersion?: number,
  ): Promise<Versioned<Schedule>> {
    return this.change(
      id,
      actor,
      async (s, tx) => {
        const now = this.c.p.clock.now();
        Object.assign(
          s,
          Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)),
        );
        await this.check(tx, s, now);
        if (changes.trigger) {
          await needJobs(tx).cancelByOwner(`schedule:${id}`);
          // The held fire's timer went with the others.
          delete s.waiting;
          await this.arm(tx, s, now);
        }
        await audit(
          this.c,
          tx,
          actor,
          'schedule.updated',
          { type: 'schedule', id },
          {
            changed: Object.keys(changes).filter(
              (k) => changes[k as keyof SchedulePatch] !== undefined,
            ),
          },
        );
        return [];
      },
      expectedVersion,
    );
  }

  pause(id: string, actor: ActorRef): Promise<Versioned<Schedule>> {
    return this.change(id, actor, async (s, tx) => {
      if (s.status === 'paused') return null;
      if (s.status === 'proposed') throw proposedError(id);
      s.status = 'paused';
      delete s.nextFireAt;
      delete s.waiting;
      await needJobs(tx).cancelByOwner(`schedule:${id}`);
      await audit(this.c, tx, actor, 'schedule.paused', { type: 'schedule', id });
      return [ev('schedule.paused', id, { reason: 'paused by a person' })];
    });
  }

  /** Back to `active` from `paused`, `error` or `budget_exhausted`; the next time is worked out from now. */
  resume(id: string, actor: ActorRef): Promise<Versioned<Schedule>> {
    return this.change(id, actor, async (s, tx) => {
      if (s.status === 'active') return null;
      if (s.status === 'proposed') throw proposedError(id);
      return this.start(s, tx, actor, 'schedule.resumed');
    });
  }

  /** A person confirmed a proposed schedule: it is `active` from now on. */
  activate(id: string, actor: ActorRef): Promise<Versioned<Schedule>> {
    return this.change(id, actor, async (s, tx) => {
      if (s.status === 'active') return null;
      if (s.status !== 'proposed')
        throw new DomainError('invalid_transition', `Schedule ${id} is ${s.status}, not proposed`, {
          from: s.status,
        });
      return this.start(s, tx, actor, 'schedule.activated');
    });
  }

  /** Deletes a schedule and its timers. Runs it already started carry on. */
  async delete(id: string, actor: ActorRef): Promise<void> {
    const { c } = this;
    needSchedules(c.p.store);
    await c.p.store.transaction(async (tx) => {
      await this.load(tx, id);
      await needJobs(tx).cancelByOwner(`schedule:${id}`);
      // Through the transaction's own store: the outer one waits for this transaction on the embedded database.
      await needSchedules(tx).delete(id);
      await audit(c, tx, actor, 'schedule.deleted', { type: 'schedule', id });
    });
  }

  /** The next `count` (at most 50) times a trigger would fire from now, as ISO times. */
  preview(trigger: TimeTrigger, count: number): string[] {
    const times = this.times();
    const bad = times.validate(trigger);
    if (bad) throw invalidTrigger(bad);
    const now = this.c.p.clock.now();
    const out: string[] = [];
    let after = now;
    for (let i = 0; i < Math.min(Math.max(Math.floor(count), 0), MAX_PREVIEW); i++) {
      const at = times.next(trigger, after, now);
      if (!at) break;
      out.push(at.toISOString());
      after = at;
    }
    return out;
  }

  /**
   * Starts a run for the schedule now. The one entry for "fire now", webhook and event adapters, and the timer job. It
   * returns what happened and throws only for an unknown schedule or a store failure; a run that cannot start puts the
   * schedule in `error` and is reported as `failed`.
   *
   * Overlap: `skip` starts nothing while a run of this schedule is not finished; `allow` starts one anyway. Only these two
   * exist in this version (`queue` and `cancel_previous` are refused when a schedule is created or changed).
   */
  async fire(id: string, opts: FireOptions, actor: ActorRef): Promise<FireResult> {
    const { c } = this;
    const cur = await this.get(id);
    const s = cur.value;
    const manual = opts.manual === true;
    if (s.status === 'proposed' || (s.status !== 'active' && !manual))
      return { outcome: 'ignored', status: s.status };

    const fireAt = (opts.at ?? c.p.clock.now()).toISOString();
    const key = `sch:${id}:${fireAt}`;

    // The same fire time again (a job handled twice, a webhook retried) is the run it already started, and checked first so
    // that run does not count as an overlap with itself.
    const prior = await c.p.store.runs.findByIdempotencyKey(key);
    if (prior) {
      // If the run was made but the process stopped before the schedule noted it, note it now.
      const last = s.lastRun;
      if (!last || last.at < prior.value.run.createdAt)
        await this.recordFired(id, prior.value.run, fireAt, manual, actor);
      return { outcome: 'duplicate', run: prior.value.run };
    }

    if (s.policies.overlap !== 'allow') {
      const open = await this.openRun(s);
      if (open) {
        await this.recordSkipped(id, fireAt, 'overlap', actor, { runId: open.id });
        return { outcome: 'skipped', reason: 'overlap' };
      }
    }

    // A schedule that targets a person's machine fires with nobody there: the machine must be on, and accept it.
    const decision = await this.placeFire(s, new Date(fireAt));
    if (decision.action === 'wait') {
      await this.hold(s, fireAt, decision, actor);
      return {
        outcome: 'waiting',
        until: decision.until.toISOString(),
        reason: decision.reason,
        message: decision.message,
      };
    }
    if (decision.action === 'skip') {
      await this.recordSkipped(id, fireAt, decision.reason, actor, { message: decision.message });
      return { outcome: 'skipped', reason: decision.reason };
    }
    const target = decision.target;

    const text = typeof s.input.text === 'string' ? s.input.text : undefined;
    const cmd: CreateRun = {
      packId: s.pack.id,
      title: s.name,
      input: { ...(text ? { text } : {}), params: { ...s.input } },
      ...(s.projectId ? { projectId: s.projectId } : {}),
      budget: { max: s.budget.perRun.amount },
    };
    let run: Run;
    try {
      run = await this.runs.create(cmd, actor, {
        idempotencyKey: key,
        trigger: {
          type: manual || isTime(s.trigger) ? 'schedule' : s.trigger.type,
          scheduleId: s.id,
        },
        ...(s.pack.pin === 'sha' && s.pack.sha ? { packSha: s.pack.sha } : {}),
        ...(target ? { target } : {}),
        triggerData: opts.payload ?? {},
      });
    } catch (e) {
      // A rule of the platform said no (pack gone, input does not fit): that will not get better by retrying.
      if (!(e instanceof DomainError)) throw e;
      await this.recordFailed(id, e.message, fireAt, actor);
      return { outcome: 'failed', error: e.message };
    }
    await this.recordFired(
      id,
      run,
      fireAt,
      manual,
      actor,
      decision.action === 'hosted' ? decision : undefined,
    );
    // A run that waits for a slot is started by the queue when one opens.
    if (this.startRun && run.status === 'planning') {
      try {
        await this.startRun(run);
      } catch (e) {
        const why = e instanceof Error ? e.message : 'unknown error';
        // A run that is still planning cannot be blocked, only failed; a person can start it again from a copy.
        await this.runs
          .fail(run.id, `Could not start the orchestrator: ${why}`, SYSTEM)
          .catch(() => undefined);
      }
    }
    return { outcome: 'started', run };
  }

  /**
   * Job handler for `schedule.fire`. Fires for the time the job names, then works out the next time from now, so any times
   * missed while the server was down collapse into this one fire (`catch_up`); with `drop` a job handled more than a
   * minute late starts nothing. Safe to repeat: the fire is idempotent per time, and the next job is deduplicated per time.
   */
  async handleFireJob(job: Job): Promise<void> {
    const { scheduleId, fireAt } = job.payload;
    if (typeof scheduleId !== 'string' || typeof fireAt !== 'string')
      throw new Error('schedule.fire job has no scheduleId or fireAt');
    const at = new Date(fireAt);
    if (Number.isNaN(at.getTime()))
      throw new Error(`schedule.fire job has a bad fireAt: ${fireAt}`);
    try {
      const cur = await this.get(scheduleId);
      const s = cur.value;
      if (s.status !== 'active') return;
      const actor: ActorRef = { type: 'schedule', id: s.id, name: s.name };
      const lateMs = this.c.p.clock.now().getTime() - at.getTime();
      if (s.policies.missedFire === 'drop' && lateMs > MISSED_AFTER_MS)
        await this.recordSkipped(scheduleId, at.toISOString(), 'missed', actor, { lateMs });
      else await this.fire(scheduleId, { at }, actor);
      await this.advance(scheduleId);
    } catch (e) {
      // Deleted while the job was waiting: nothing left to do.
      if (e instanceof DomainError && e.code === 'not_found') return;
      throw e;
    }
  }

  /**
   * Job handler for `schedule.fire.retry`: a fire that was held for its machine is looked at again. It starts, is held
   * again, or is skipped when its wait is over; a schedule that was paused, deleted or has no held fire any more does nothing.
   */
  async handleRetryJob(job: Job): Promise<void> {
    const { scheduleId, fireAt } = job.payload;
    if (typeof scheduleId !== 'string' || typeof fireAt !== 'string')
      throw new Error('schedule.fire.retry job has no scheduleId or fireAt');
    try {
      const s = (await this.get(scheduleId)).value;
      if (s.status !== 'active' || s.waiting?.fireAt !== fireAt) return;
      const actor: ActorRef = { type: 'schedule', id: s.id, name: s.name };
      await this.fire(scheduleId, { at: new Date(fireAt) }, actor);
    } catch (e) {
      if (e instanceof DomainError && e.code === 'not_found') return;
      throw e;
    }
  }

  // ---- internals -----------------------------------------------------------

  /** What to do with a fire given where its machine is now. */
  private async placeFire(s: Schedule, fireAt: Date): Promise<OfflineDecision> {
    const status =
      s.target?.type === 'runner' ? this.c.p.runners?.get(s.target.runnerId) : undefined;
    let hosted;
    if (s.offline?.policy === 'hosted') {
      const pack = await this.c.p.packs.get(
        s.pack.id,
        s.pack.pin === 'sha' ? s.pack.sha : undefined,
      );
      hosted = pack
        ? ((await this.c.p.hostedFallback?.(pack, this.c.p.orgId)) ?? {
            ok: false as const,
            message: 'this installation has no hosted runs.',
          })
        : { ok: false as const, message: 'the pack is not available.' };
    }
    return decideOffline({
      target: s.target,
      offline: s.offline,
      runner: status ? { state: status.state, unattended: status.unattended } : undefined,
      fireAt,
      now: this.c.p.clock.now(),
      hosted,
    });
  }

  /** Notes that a fire is held and sets up the next look. The first time is announced; later looks are quiet. */
  private async hold(
    s: Schedule,
    fireAt: string,
    d: Extract<OfflineDecision, { action: 'wait' }>,
    actor: ActorRef,
  ): Promise<void> {
    const { c } = this;
    const first = s.waiting?.fireAt !== fireAt;
    const now = c.p.clock.now();
    // A newer fire came due while an older one was held: the older one is given up, with a note on the record.
    if (first && s.waiting)
      await this.recordSkipped(s.id, s.waiting.fireAt, 'missed', actor, {
        message:
          'A newer run of this schedule came due while this one was waiting for its computer.',
      });
    await c.p.store.transaction(async (tx) => {
      await needJobs(tx).enqueue({
        kind: RETRY_JOB,
        dueAt: new Date(Math.min(now.getTime() + RETRY_EVERY_MS, d.until.getTime())).toISOString(),
        payload: { scheduleId: s.id, fireAt },
        owner: `schedule:${s.id}`,
        dedupeKey: `sch:retry:${s.id}:${fireAt}:${Math.floor(now.getTime() / RETRY_EVERY_MS)}`,
      });
    });
    if (!first) return;
    await this.change(s.id, actor, async (cur, tx) => {
      cur.waiting = {
        fireAt,
        since: now.toISOString(),
        until: d.until.toISOString(),
        reason: d.reason,
        message: d.message,
      };
      await audit(
        c,
        tx,
        actor,
        'schedule.waiting',
        { type: 'schedule', id: s.id },
        { fireAt, until: cur.waiting.until, reason: d.reason },
      );
      return [
        ev('schedule.waiting', s.id, {
          name: cur.name,
          fireAt,
          until: cur.waiting.until,
          reason: d.reason,
          message: d.message,
        }),
      ];
    });
  }

  private times(): FireTimes {
    const t = this.c.p.fireTimes;
    if (!t) throw new DomainError('triggers_unavailable', 'Triggers are not available');
    return t;
  }

  private async load(store: Store, id: string): Promise<Versioned<Schedule>> {
    const cur = await needSchedules(store).get(id);
    if (!cur) throw new DomainError('not_found', `Schedule ${id} not found`, { id });
    return cur;
  }

  /** Loads, changes, saves with the version that was read, then publishes. `null` from `fn` means nothing changed. */
  private async change(
    id: string,
    actor: ActorRef,
    fn: (s: Schedule, tx: Store) => Promise<DomainEvent[] | null>,
    expectedVersion?: number,
  ): Promise<Versioned<Schedule>> {
    const { c } = this;
    needSchedules(c.p.store);
    const out = await c.p.store.transaction(async (tx) => {
      const cur = await this.load(tx, id);
      if (expectedVersion !== undefined && cur.version !== expectedVersion)
        throw new VersionConflictError(id, expectedVersion, cur.version);
      const s = structuredClone(cur.value);
      const events = await fn(s, tx);
      if (events === null) return { saved: cur, events: [] as DomainEvent[] };
      return { saved: await needSchedules(tx).put(s, cur.version), events };
    });
    await publish(c, out.events, actor);
    return out.saved;
  }

  /** What a schedule must satisfy to be stored, whatever its status. */
  private async check(tx: Store, s: Schedule, now: Date): Promise<void> {
    // `queue` and `cancel_previous` are not built yet; refusing them here means nobody relies on them.
    if (s.policies.overlap !== 'skip' && s.policies.overlap !== 'allow')
      throw new DomainError(
        'invalid_option',
        `Overlap "${s.policies.overlap}" is not supported yet; use "skip" or "allow"`,
        { errors: [{ field: 'policies.overlap', message: 'only skip and allow are supported' }] },
      );
    if (s.pack.pin === 'sha' && !s.pack.sha)
      throw new DomainError('invalid_option', 'A pack pinned to a commit needs its sha', {
        errors: [{ field: 'pack.sha', message: 'required when pin is "sha"' }],
      });
    const pack = await this.c.p.packs.get(s.pack.id, s.pack.pin === 'sha' ? s.pack.sha : undefined);
    if (!pack)
      throw new DomainError('not_found', `Pack ${s.pack.id} not found`, { packId: s.pack.id });
    if (s.projectId && !(await tx.projects.get(s.projectId)))
      throw new DomainError('not_found', `Project ${s.projectId} not found`, {
        projectId: s.projectId,
      });
    if (isTime(s.trigger)) {
      const times = this.times();
      const bad = times.validate(s.trigger);
      if (bad) throw invalidTrigger(bad);
      if (!times.next(s.trigger, now, anchorOf(s)))
        throw invalidTrigger('The trigger has no time in the future');
    }
  }

  /** Sets `nextFireAt` and enqueues the job for it. Inactive schedules and event triggers have neither. */
  private async arm(tx: Store, s: Schedule, after: Date): Promise<void> {
    delete s.nextFireAt;
    if (s.status !== 'active' || !isTime(s.trigger)) return;
    const at = this.times().next(s.trigger, after, anchorOf(s));
    if (!at) return;
    s.nextFireAt = at.toISOString();
    await needJobs(tx).enqueue({
      kind: FIRE_JOB,
      dueAt: s.nextFireAt,
      payload: { scheduleId: s.id, fireAt: s.nextFireAt },
      owner: `schedule:${s.id}`,
      // One key per fire time, not per schedule: the job being handled is still not final while the next one is added.
      dedupeKey: `sch:${s.id}:${s.nextFireAt}`,
    });
  }

  /** `paused`/`error`/`proposed` → `active`. */
  private async start(
    s: Schedule,
    tx: Store,
    actor: ActorRef,
    action: string,
  ): Promise<DomainEvent[]> {
    const now = this.c.p.clock.now();
    s.status = 'active';
    await this.check(tx, s, now);
    await needJobs(tx).cancelByOwner(`schedule:${s.id}`);
    await this.arm(tx, s, now);
    await audit(this.c, tx, actor, action, { type: 'schedule', id: s.id });
    return [];
  }

  /** After a fire: the next job, or for a `once` schedule the end. */
  private async advance(id: string): Promise<void> {
    await this.change(id, SYSTEM, async (s, tx) => {
      if (s.status !== 'active') return null;
      if (s.trigger.type === 'once') {
        s.status = 'paused';
        delete s.nextFireAt;
        await audit(
          this.c,
          tx,
          SYSTEM,
          'schedule.paused',
          { type: 'schedule', id },
          { reason: 'ran once' },
        );
        return [ev('schedule.paused', id, { reason: 'ran once' })];
      }
      // From now, not from the time that was due: times missed while the server was down are not fired one by one.
      await this.arm(tx, s, this.c.p.clock.now());
      return [];
    });
  }

  /** A run of this schedule that has not finished, if any. */
  private async openRun(s: Schedule): Promise<Run | undefined> {
    let cursor: string | undefined;
    do {
      const page = await this.c.p.store.runs.list({
        status: OPEN_STATUSES,
        packId: s.pack.id,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      for (const { value } of page.items)
        if (value.run.trigger.scheduleId === s.id && !isTerminalRun(value.run.status))
          return value.run;
      cursor = page.nextCursor;
    } while (cursor);
    return undefined;
  }

  private async recordFired(
    id: string,
    run: Run,
    fireAt: string,
    manual: boolean,
    actor: ActorRef,
    fellBack?: Extract<OfflineDecision, { action: 'hosted' }>,
  ): Promise<void> {
    await this.change(id, actor, async (s, tx) => {
      s.lastRun = { runId: run.id, status: run.status, at: nowIso(this.c) };
      if (s.waiting?.fireAt === fireAt) delete s.waiting;
      await audit(
        this.c,
        tx,
        actor,
        'schedule.fired',
        { type: 'schedule', id },
        { runId: run.id, fireAt, manual },
      );
      return [
        { ...ev('schedule.fired', id, { runId: run.id, fireAt, manual }), runId: run.id },
        ...(fellBack
          ? [
              {
                ...ev('schedule.hosted_fallback', id, {
                  name: s.name,
                  runId: run.id,
                  fireAt,
                  reason: fellBack.reason,
                  message: fellBack.message,
                }),
                runId: run.id,
              },
            ]
          : []),
      ];
    });
  }

  private async recordSkipped(
    id: string,
    fireAt: string,
    reason: SkipReason,
    actor: ActorRef,
    extra: Record<string, unknown>,
  ): Promise<void> {
    const { c } = this;
    await c.p.store.transaction(async (tx) => {
      // A held fire that is skipped is no longer held.
      const cur = await needSchedules(tx).get(id);
      if (cur?.value.waiting?.fireAt === fireAt) {
        const next = structuredClone(cur.value);
        delete next.waiting;
        await needSchedules(tx).put(next, cur.version);
      }
      await audit(
        c,
        tx,
        actor,
        'schedule.skipped',
        { type: 'schedule', id },
        { fireAt, reason, ...extra },
      );
    });
    const name = (await needSchedules(c.p.store).get(id))?.value.name;
    await publish(
      c,
      [ev('schedule.skipped', id, { ...(name ? { name } : {}), fireAt, reason, ...extra })],
      actor,
    );
  }

  private async recordFailed(
    id: string,
    error: string,
    fireAt: string,
    actor: ActorRef,
  ): Promise<void> {
    await this.change(id, actor, async (s, tx) => {
      // Only an active schedule is put in `error`; a manual fire of a paused one just reports.
      if (s.status === 'active') {
        s.status = 'error';
        delete s.nextFireAt;
        delete s.waiting;
        await needJobs(tx).cancelByOwner(`schedule:${id}`);
      }
      await audit(
        this.c,
        tx,
        actor,
        'schedule.failed',
        { type: 'schedule', id },
        { error, fireAt },
      );
      return [ev('schedule.failed', id, { error, fireAt })];
    });
  }
}

/** An interval counts from when the schedule was created, so changing the server clock or restarting cannot shift it. */
const anchorOf = (s: Schedule): Date | undefined =>
  s.createdAt ? new Date(s.createdAt) : undefined;

const invalidTrigger = (message: string): DomainError =>
  new DomainError('invalid_option', message, { errors: [{ field: 'trigger', message }] });

const proposedError = (id: string): DomainError =>
  new DomainError('invalid_transition', `Schedule ${id} is proposed; activate it or delete it`, {
    from: 'proposed',
  });
