import type { EventEnvelope, Run, RunHibernation } from '@kramahq/contract';
import type { DomainEvent } from '../domain/events.js';
import {
  HIBERNATABLE_STATUSES,
  decideHibernation,
  normalizeHibernation,
  recoveryStep,
  transitionHibernation,
  type HibernationFacts,
  type HibernationPolicy,
  type HibernationState,
  type HibernationVerdict,
} from '../domain/hibernation.js';
import { isTerminalRun } from '../domain/run-machine.js';
import { COUNTER, effectiveLimits } from '../domain/quotas.js';
import {
  SnapshotError,
  VersionConflictError,
  type CarriedAgent,
  type Job,
  type ResumeNote,
  type RunRecord,
  type RunSandbox,
  type RunSandboxes,
  type Store,
  type StoredSnapshot,
} from '../ports/index.js';
import { SYSTEM, audit, nowIso, publish, retryLater, runEvent, type Ctx } from './context.js';

/** The job that looks at a waiting run once it has waited long enough. Safe to repeat. */
export const HIBERNATE_JOB = 'run.hibernate';

const OPEN_STEPS = ['queued', 'working', 'waiting_on_runner', 'input_required'];
const NON_TERMINAL: Run['status'][] = [
  'planning',
  'running',
  'paused',
  'awaiting_decision',
  'waiting',
  'blocked',
  'interrupted',
];

/**
 * Who works on one run's hibernation, one piece of work at a time. Everything the service does to a run (looking at it,
 * saving it, putting it back, throwing its snapshot away) goes through `run`, so this is the one place that decides
 * where and in what order that work happens. The default keeps a queue per run in this process. A deployment with
 * several servers gives one that runs the work on the server that owns the run, or refuses it elsewhere (by rejecting).
 */
export interface HibernationQueue {
  /** Runs `work` for the run after whatever was asked for it before, and resolves with its result. */
  run<T>(runId: string, work: () => Promise<T>): Promise<T>;
  /** Resolves when nothing is queued or running. */
  idle(): Promise<void>;
}

/**
 * Thrown by a queue that works only on the server that holds the run's lease, when another live server holds it. Whoever
 * asked leaves the work to that server (it sees the same events and jobs), or has it done there.
 */
export class RunDrivenElsewhereError extends Error {
  override name = 'RunDrivenElsewhereError';
  constructor(readonly runId: string) {
    super(`Run ${runId} is driven by another server, which does its hibernation work`);
  }
}

/** A queue per run, in this process: right for one server. */
export class LocalHibernationQueue implements HibernationQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const before = this.tails.get(runId) ?? Promise.resolve();
    const next = before.catch(() => undefined).then(work);
    const tail = next.catch(() => undefined);
    this.tails.set(runId, tail);
    void tail.then(() => {
      if (this.tails.get(runId) === tail) this.tails.delete(runId);
    });
    return next;
  }

  async idle(): Promise<void> {
    while (this.tails.size) await Promise.allSettled([...this.tails.values()]);
  }
}

export interface HibernationOptions {
  /** Who works on a run, one piece at a time. Default: a queue per run in this process. */
  queue?: HibernationQueue;
  /** The organisation's policy, read each time it is needed. */
  policy?: () => Partial<HibernationPolicy> | undefined;
  /** Waits between attempts to put a run back. Tests pass one that does not wait. */
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait before each further attempt to put a run back, in order. Default 5 s, then 20 s. */
  restoreBackoffMs?: readonly number[];
  onError?: (e: unknown, where: string) => void;
}

type Bookkeeping = NonNullable<RunRecord['hibernation']>;

/**
 * Hibernates runs that wait and puts them back when they carry on (ADR-0035). The rule is `decideHibernation`; this is
 * the part that reads the facts, keeps the record and asks the sandbox port to do the work.
 *
 * A run moves `hibernating` → `hibernated` → `restoring` → back to normal. Each move is one transaction on the run, made
 * before or after the work it stands for, never in the middle, and each piece of work can be asked again: so a server
 * that stops anywhere finds a record that says what to do next (`recoveryStep`). One run is worked on by one caller at a
 * time (a queue per run), and the optimistic version of the run record refuses a second writer on another replica.
 *
 * Nothing is ever sent to an agent here, and no agent is stopped while something of the run is in flight, so the rule of
 * ADR-0030 holds across a hibernation: a message that left is not sent again, and one that may have left is not lost by
 * stopping the agent that may be working on it.
 */
export class HibernationService {
  private readonly queue: HibernationQueue;
  /** Runs somebody wants awake now, counted: saving one is given up while it can be. */
  private readonly wanted = new Map<string, number>();
  private readonly background = new Set<Promise<unknown>>();
  private off: (() => void) | undefined;

  constructor(
    private readonly c: Ctx,
    private readonly o: HibernationOptions = {},
  ) {
    this.queue = o.queue ?? new LocalHibernationQueue();
  }

  get policy(): HibernationPolicy {
    return normalizeHibernation(this.o.policy?.());
  }

  private get sandboxes(): RunSandboxes | undefined {
    return this.c.p.sandboxes;
  }

  // ---- watching ---------------------------------------------------------------------------------------------------

  /**
   * Starts watching the organisation's runs: one that begins to wait gets a job for when it has waited long enough, and
   * one that ends has what was saved of it thrown away. Returns the function that stops it.
   */
  start(): () => void {
    if (this.off) return this.off;
    const stop = this.c.p.events.subscribe((e) => this.onEvent(e));
    this.off = () => {
      stop();
      this.off = undefined;
    };
    return this.off;
  }

  stop(): void {
    this.off?.();
  }

  /** Resolves when everything started in answer to an event has finished (tests). */
  async settled(): Promise<void> {
    while (this.background.size) await Promise.allSettled([...this.background]);
    await this.queue.idle();
  }

  private track(work: Promise<unknown>, where: string): void {
    const p = work.catch((e: unknown) => this.o.onError?.(e, where));
    this.background.add(p);
    void p.finally(() => this.background.delete(p));
  }

  private onEvent(e: EventEnvelope): void {
    const runId = e.runId;
    if (!runId || !this.sandboxes) return;
    if (e.type === 'run.completed' || e.type === 'run.failed' || e.type === 'run.stopped') {
      this.track(this.forget(runId), 'hibernation-discard');
      return;
    }
    const status = (e.data as { status?: Run['status'] } | undefined)?.status;
    const waits =
      e.type === 'decision.requested' ||
      e.type === 'run.waiting' ||
      (e.type === 'run.updated' && status !== undefined && HIBERNATABLE_STATUSES.includes(status));
    if (waits) this.track(this.arm(runId), 'hibernation-arm');
  }

  /** Puts down the job that looks at a waiting run once it has waited `afterMs`. Quiet for a run that does not wait. */
  async arm(runId: string): Promise<void> {
    const policy = this.policy;
    if (!this.sandboxes || !policy.enabled || !this.c.p.store.jobs) return;
    const run = (await this.c.p.store.runs.get(runId))?.value.run;
    if (!run || run.hibernation || !HIBERNATABLE_STATUSES.includes(run.status)) return;
    await this.enqueue(runId, Date.parse(run.updatedAt) + policy.afterMs);
  }

  private async enqueue(runId: string, at: number): Promise<void> {
    const dueAt = new Date(at).toISOString();
    await this.c.p.store.jobs?.enqueue({
      kind: HIBERNATE_JOB,
      dueAt,
      payload: { runId },
      owner: `run:${runId}`,
      dedupeKey: `hibernate:${runId}:${dueAt}`,
    });
  }

  /** Job handler for `run.hibernate`. Safe to repeat: it looks at the run as it is now. */
  async handleJob(job: Job): Promise<void> {
    const runId = job.payload['runId'];
    if (typeof runId !== 'string') throw new Error(`${HIBERNATE_JOB} job has no runId`);
    const verdict = await this.consider(runId);
    if (verdict.action === 'wait') await this.enqueue(runId, verdict.at);
    // Saved but the sandbox could not be let go: asked again soon.
    const left = (await this.c.p.store.runs.get(runId))?.value.run.hibernation;
    if (left?.state === 'hibernating')
      throw retryLater(
        'The run is saved; its sandbox is still to be released',
        new Date(this.c.p.clock.now().getTime() + 60_000),
      );
  }

  // ---- the decision -----------------------------------------------------------------------------------------------

  /** The facts `decideHibernation` rules on, read now. */
  async facts(
    runId: string,
  ): Promise<{ facts: HibernationFacts; sandbox?: RunSandbox } | undefined> {
    const rec = (await this.c.p.store.runs.get(runId))?.value;
    if (!rec) return undefined;
    const run = rec.run;
    const sandbox = await this.sandboxes?.of(runId);
    const steps = await this.c.p.store.steps.listByRun(runId);
    const alive = new Set(sandbox?.agents.map((a) => a.id) ?? []);
    const waitingSince = Date.parse(run.updatedAt);
    const last = rec.hibernation?.lastAttempt;
    const facts: HibernationFacts = {
      now: this.c.p.clock.now().getTime(),
      run: {
        status: run.status,
        waitingSince,
        ...(run.wake ? { wakeAt: Date.parse(run.wake.at) } : {}),
        ...(run.hibernation ? { hibernation: run.hibernation.state } : {}),
        consentPending: run.consent !== undefined,
      },
      ...(sandbox
        ? {
            sandbox: {
              releasable: sandbox.releasable,
              connected: sandbox.connected,
              snapshots: sandbox.snapshots,
            },
          }
        : {}),
      turnInFlight: this.c.p.executor?.turnInFlight?.(runId) ?? false,
      steps: steps.map((s) => ({
        status: s.status,
        ...(s.a2a.delivery ? { delivery: s.a2a.delivery } : {}),
        agentAlive: alive.has(s.agent.id),
        // A wrapper keeps its tasks in memory, so an open task does not survive its process: never, for now.
        snapshotable: false,
      })),
      agents: (sandbox?.agents ?? []).map((a) => ({ id: a.id, restorable: a.restorable })),
      // An attempt given up counts only for the wait it was made in.
      ...(last && Date.parse(last.at) >= waitingSince
        ? { lastAttempt: { at: Date.parse(last.at), failures: last.failures } }
        : {}),
    };
    return { facts, ...(sandbox ? { sandbox } : {}) };
  }

  /**
   * Looks at a run and hibernates it when the rule says so. Returns what the rule said. A run found part-way (a step
   * failed, or a server stopped) is carried on first.
   */
  consider(runId: string): Promise<HibernationVerdict> {
    return this.serial(runId, async () => {
      const cur = (await this.c.p.store.runs.get(runId))?.value.run;
      if (cur?.hibernation?.state === 'hibernating') await this.carryOn(runId);
      const read = await this.facts(runId);
      if (!read || !this.sandboxes) return { action: 'keep', reason: 'no_sandbox' };
      const verdict = decideHibernation(read.facts, this.policy);
      if (verdict.action === 'hibernate' && read.sandbox)
        return (await this.hibernate(runId, verdict, read.sandbox))
          ? verdict
          : {
              action: 'wait',
              reason: 'retry_later',
              at: read.facts.now + this.policy.retryAfterMs,
            };
      return verdict;
    });
  }

  // ---- hibernating ------------------------------------------------------------------------------------------------

  /** Saves the run and lets its sandbox go. `false` when it was given up (the run carries on as it was). */
  private async hibernate(
    runId: string,
    verdict: Extract<HibernationVerdict, { action: 'hibernate' }>,
    sandbox: RunSandbox,
  ): Promise<boolean> {
    const sandboxes = this.sandboxes!;
    const sessions = new Map(verdict.agents.map((a) => [a.id, a.session]));
    const snapshotId = this.c.p.ids.next('snap');
    // 1. On record before anything is touched. The run must still be waiting, untouched since the facts were read.
    const begun = await this.write(runId, 'run.hibernating', (rec) => {
      const run = rec.run;
      if (run.hibernation || !HIBERNATABLE_STATUSES.includes(run.status)) return false;
      transitionHibernation('active', 'begin');
      run.hibernation = {
        state: 'hibernating',
        since: nowIso(this.c),
        waitingSince: run.updatedAt,
        mode: verdict.mode,
        agents: sandbox.agents.map((a) => ({
          id: a.id,
          role: a.role,
          backend: a.backend,
          session: sessions.get(a.id) ?? 'restart',
        })),
        sandbox: { runnerId: sandbox.runnerId, provisioner: sandbox.provisioner },
      };
      rec.hibernation = { ...(rec.hibernation ?? {}), phase: 'begun', snapshotId };
      return { audit: 'run.hibernate', detail: { mode: verdict.mode, runnerId: sandbox.runnerId } };
    });
    if (!begun) return false;

    try {
      // 2. From here no turn can start (the gate sees the record). One that slipped in before it, or somebody waiting
      //    for the run, ends the attempt while nothing was touched.
      if (this.wanted.has(runId)) throw new GiveUp('the run carried on');
      if (this.c.p.executor?.turnInFlight?.(runId)) throw new GiveUp('turn_in_flight');
      const open = (await this.c.p.store.steps.listByRun(runId)).some((s) =>
        OPEN_STEPS.includes(s.status),
      );
      if (open) throw new GiveUp('step_in_flight');

      // 3. The agents are stopped, and what each carries over is on record before a byte is saved.
      const conversation = this.c.p.executor?.conversation?.(runId);
      const contexts = await this.contextsOf(runId);
      const stopped = new Set(await sandboxes.quiesce(runId));
      const carried: CarriedAgent[] = sandbox.agents
        .filter((a) => stopped.has(a.id))
        .map((a) => {
          const spoken = contexts.get(a.id) ?? [];
          const contextId = conversation?.agentId === a.id ? conversation.contextId : spoken.at(-1);
          return {
            id: a.id,
            definitionId: a.definitionId,
            role: a.role,
            backend: a.backend,
            session: sessions.get(a.id) ?? 'restart',
            ...(contextId ? { contextId } : {}),
            ...(spoken.length ? { contexts: spoken.slice(-50) } : {}),
          };
        });
      await this.mine(runId, snapshotId, (rec) => {
        rec.hibernation = { ...(rec.hibernation ?? {}), phase: 'quiesced', carried };
      });

      // 4. Saved, checked and in the organisation's storage; then on record, and counted against its storage. A snapshot
      //    that would not fit in what is left of the organisation's storage is not taken: the run stays as it is.
      const room = await this.storageRoom();
      if (room !== undefined && room <= 0) throw new GiveUp('storage_full');
      const snapshot = await sandboxes.snapshot(runId, {
        snapshotId,
        sessions: carried.filter((a) => a.session === 'resume').map((a) => a.id),
        maxBytes: Math.min(this.policy.maxSnapshotBytes, room ?? Number.POSITIVE_INFINITY),
      });
      await this.mine(runId, snapshotId, (rec) => {
        const view = describe(snapshot);
        rec.run.hibernation!.snapshot = view;
        rec.hibernation = {
          ...(rec.hibernation ?? {}),
          phase: 'captured',
          storedBytes: view.bytes,
        };
        return { storage: view.bytes };
      });
    } catch (e) {
      if (!(e instanceof Superseded)) {
        // Giving way to a turn is not a failure: it is tried again later, and does not count towards giving up.
        await this.abort(
          runId,
          e instanceof Error ? e.message : String(e),
          snapshotId,
          !(e instanceof GiveUp),
        );
        if (!(e instanceof GiveUp) && !(e instanceof SnapshotError))
          this.o.onError?.(e, 'hibernate');
      }
      return false;
    }
    // 5. The sandbox goes. A failure here leaves a saved run whose sandbox is let go at the next try.
    try {
      await this.finish(runId, snapshotId);
    } catch (e) {
      this.o.onError?.(e, 'hibernate-release');
    }
    return true;
  }

  /**
   * A write of the attempt that began with `snapshotId`. When the record is no longer that attempt's (somebody else
   * gave it up or carried it on), nothing is written and the attempt ends there, before it touches anything more.
   */
  private async mine(
    runId: string,
    snapshotId: string,
    change: (rec: RunRecord) => void | { storage?: number },
  ): Promise<void> {
    const wrote = await this.write(runId, undefined, (rec) => {
      if (
        rec.run.hibernation?.state !== 'hibernating' ||
        rec.hibernation?.snapshotId !== snapshotId
      )
        return false;
      return { ...(change(rec) ?? {}) };
    });
    if (!wrote) throw new Superseded();
  }

  /**
   * What is left of the organisation's storage, in bytes, for a snapshot: `undefined` when it has no limit. Snapshots
   * are counted with everything else the organisation stores while they are kept.
   */
  private async storageRoom(): Promise<number | undefined> {
    const store = this.c.p.store;
    const overrides = (await store.quotas.get())?.overrides ?? {};
    const { storageBytes } = effectiveLimits(
      this.c.p.orgId,
      this.c.policy.quotas?.defaults,
      overrides,
    );
    if (storageBytes === null) return undefined;
    return Math.max(0, storageBytes - (await store.counters.get(COUNTER.storage)));
  }

  /** The contexts each agent of the run was spoken to in, oldest first, from its steps. */
  private async contextsOf(runId: string): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (const s of await this.c.p.store.steps.listByRun(runId)) {
      const id = s.a2a.contextId;
      if (!id) continue;
      const seen = (out.get(s.agent.id) ?? []).filter((x) => x !== id);
      out.set(s.agent.id, [...seen, id]);
    }
    return out;
  }

  /**
   * Lets the sandbox of a saved run go and records `hibernated`. The record is read first: the sandbox goes only when
   * it says everything is saved (and, for an attempt, that it is still that attempt).
   */
  private async finish(runId: string, snapshotId?: string): Promise<void> {
    const rec = (await this.c.p.store.runs.get(runId))?.value;
    if (
      rec?.run.hibernation?.state !== 'hibernating' ||
      !rec.run.hibernation.snapshot ||
      rec.hibernation?.phase !== 'captured' ||
      (snapshotId !== undefined && rec.hibernation.snapshotId !== snapshotId)
    )
      return;
    await this.sandboxes!.release(runId, 'hibernated');
    await this.write(runId, 'run.hibernated', (rec) => {
      const h = rec.run.hibernation;
      if (h?.state !== 'hibernating' || !h.snapshot) return false;
      h.state = transitionHibernation(h.state, 'release') as RunHibernation['state'];
      h.since = nowIso(this.c);
      const book: Bookkeeping = { ...(rec.hibernation ?? {}) };
      delete book.phase;
      delete book.lastAttempt;
      rec.hibernation = book;
      return {
        audit: 'run.hibernated',
        detail: { snapshotId: h.snapshot.id, bytes: h.snapshot.bytes, files: h.snapshot.files },
      };
    });
  }

  /**
   * Gives up saving a run: the record goes, what was written is thrown away, and the attempt is noted (so the next is
   * not made at once) and, when it `failed`, counted.
   */
  private async abort(
    runId: string,
    reason: string,
    snapshotId?: string,
    failed = true,
  ): Promise<void> {
    const at = nowIso(this.c);
    const gone = await this.write(runId, 'run.updated', (rec) => {
      const h = rec.run.hibernation;
      if (h?.state !== 'hibernating') return false;
      if (snapshotId !== undefined && rec.hibernation?.snapshotId !== snapshotId) return false;
      transitionHibernation(h.state, 'abort');
      delete rec.run.hibernation;
      const book: Bookkeeping = { ...(rec.hibernation ?? {}) };
      const stored = book.storedBytes ?? 0;
      delete book.phase;
      delete book.snapshotId;
      delete book.storedBytes;
      // Attempts are counted within one wait: what was given up before the run last carried on is forgotten.
      const before =
        book.lastAttempt && Date.parse(book.lastAttempt.at) >= Date.parse(rec.run.updatedAt)
          ? book.lastAttempt.failures
          : 0;
      book.lastAttempt = { at, reason, failures: before + (failed ? 1 : 0) };
      rec.hibernation = book;
      return {
        audit: 'run.hibernate_abandoned',
        detail: { reason },
        data: { hibernation: null },
        ...(stored ? { storage: -stored } : {}),
      };
    });
    // What it wrote to storage goes with it; what another attempt wrote is that attempt's.
    if (gone)
      await this.sandboxes?.discard(runId).catch((e: unknown) => this.o.onError?.(e, 'discard'));
  }

  /** A run found `hibernating` with nobody working on it: carried on from what is on record, or given up. */
  private async carryOn(runId: string): Promise<void> {
    const rec = (await this.c.p.store.runs.get(runId))?.value;
    const h = rec?.run.hibernation;
    if (!rec || h?.state !== 'hibernating') return;
    const stored = h.snapshot
      ? await this.sandboxes!.holds(runId, undescribe(h.snapshot)).catch(() => false)
      : false;
    const step = recoveryStep({
      state: h.state,
      ...(rec.hibernation?.phase ? { phase: rec.hibernation.phase } : {}),
      stored,
      runOver: isTerminalRun(rec.run.status),
      waiting: HIBERNATABLE_STATUSES.includes(rec.run.status),
    });
    if (step === 'finish') await this.finish(runId);
    else if (step === 'discard') await this.forgetNow(runId);
    else await this.abort(runId, 'It was cut short before everything was saved');
  }

  // ---- waking -----------------------------------------------------------------------------------------------------

  /**
   * The gate before anything of a run is started: returns once the run has its sandbox and its files. A run that was
   * never hibernated costs one read. A run being saved is waited for (or the saving is given up, while it can be); a
   * hibernated one is put back. Rejects when the run cannot be put back now; the record stays, so it is tried again.
   */
  async ensureAwake(runId: string): Promise<void> {
    if (!(await this.c.p.store.runs.get(runId))?.value.run.hibernation) return;
    // A hibernated run on a server that makes no sandboxes (its provisioner was taken away) is not started without its
    // files: it says so, and is put back once the server can.
    if (!this.sandboxes)
      throw new SnapshotError(
        'unavailable',
        'The run was paused to save resources and this server has no sandboxes to bring it back in.',
      );
    this.wanted.set(runId, (this.wanted.get(runId) ?? 0) + 1);
    try {
      await this.serial(runId, () => this.wake(runId));
    } finally {
      const n = (this.wanted.get(runId) ?? 1) - 1;
      if (n > 0) this.wanted.set(runId, n);
      else this.wanted.delete(runId);
    }
  }

  private async wake(runId: string): Promise<void> {
    for (let pass = 0; pass < 3; pass++) {
      const rec = (await this.c.p.store.runs.get(runId))?.value;
      const h = rec?.run.hibernation;
      if (!rec || !h) return;
      if (isTerminalRun(rec.run.status)) return this.forgetNow(runId);
      if (h.state === 'hibernating') await this.carryOn(runId);
      else return this.restore(runId);
    }
  }

  /** Puts a hibernated run back: a sandbox, then its files, then the record. Tried a few times before it gives up. */
  private async restore(runId: string): Promise<void> {
    const sandboxes = this.sandboxes!;
    const waits = this.o.restoreBackoffMs ?? [5_000, 20_000];
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 0; ; attempt++) {
      let snapshot: StoredSnapshot | undefined;
      const going = await this.write(runId, attempt === 0 ? 'run.restoring' : undefined, (rec) => {
        const h = rec.run.hibernation;
        if (!h || h.state === 'hibernating' || !h.snapshot) return false;
        const first = h.state === 'hibernated';
        h.state = transitionHibernation(h.state, 'restore') as RunHibernation['state'];
        if (first) h.since = nowIso(this.c);
        h.attempts = (h.attempts ?? 0) + 1;
        snapshot = undescribe(h.snapshot);
        return first ? { audit: 'run.restore', detail: { snapshotId: h.snapshot.id } } : {};
      });
      if (!going || !snapshot) return;
      try {
        await sandboxes.acquire(runId);
        await sandboxes.restore(runId, snapshot);
        break;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await this.write(runId, 'run.updated', (rec) => {
          if (rec.run.hibernation?.state !== 'restoring') return false;
          rec.run.hibernation.error = message.slice(0, 500);
          return { data: { hibernation: rec.run.hibernation } };
        });
        const again = !(e instanceof SnapshotError && e.code !== 'unavailable');
        if (!again || attempt >= waits.length)
          throw new SnapshotError(
            e instanceof SnapshotError ? e.code : 'unavailable',
            `The run was paused to save resources and could not be brought back: ${message}`,
          );
        await sleep(waits[attempt]!);
      }
    }
    await this.write(runId, 'run.restored', (rec) => {
      const h = rec.run.hibernation;
      if (h?.state !== 'restoring') return false;
      transitionHibernation(h.state, 'restored');
      const at = nowIso(this.c);
      const awayMs = Math.max(0, Date.parse(at) - Date.parse(h.since));
      const book: Bookkeeping = { ...(rec.hibernation ?? {}) };
      const stored = book.storedBytes ?? 0;
      delete book.lastAttempt;
      delete book.snapshotId;
      delete book.storedBytes;
      book.resumed = {
        at,
        awayMs,
        restarted: h.agents
          .filter((a) => a.session === 'restart')
          .map((a) => ({ id: a.id, role: a.role })),
      };
      rec.hibernation = book;
      delete rec.run.hibernation;
      return {
        audit: 'run.restored',
        detail: { snapshotId: h.snapshot?.id, mode: h.mode, attempts: h.attempts },
        data: { hibernation: null, mode: h.mode },
        ...(stored ? { storage: -stored } : {}),
      };
    });
    // The files are in the sandbox and the record says so: the copy in storage has done its work.
    await sandboxes.discard(runId).catch((e: unknown) => this.o.onError?.(e, 'discard'));
  }

  /** A run ended: what was saved of it goes, and so does the record. */
  private forget(runId: string): Promise<void> {
    return this.serial(runId, () => this.forgetNow(runId));
  }

  private async forgetNow(runId: string): Promise<void> {
    await this.write(runId, undefined, (rec) => {
      if (!rec.run.hibernation && !rec.hibernation) return false;
      if (rec.run.hibernation) transitionHibernation(rec.run.hibernation.state, 'discard');
      const stored = rec.hibernation?.storedBytes ?? 0;
      delete rec.run.hibernation;
      delete rec.hibernation;
      return stored ? { storage: -stored } : {};
    });
    await this.sandboxes?.discard(runId);
  }

  // ---- after a restart --------------------------------------------------------------------------------------------

  /**
   * Start-up: what a stopped server left part-way is settled. A run found `hibernating` is finished when everything was
   * saved and given up otherwise; a run that ended has its snapshot thrown away, and so has a snapshot no run names; and
   * every run that waits gets its job again. A `hibernated` or `restoring` run is left as it is: it is put back when it
   * carries on (`ensureAwake`).
   */
  async recover(): Promise<{
    finished: string[];
    abandoned: string[];
    discarded: string[];
    armed: number;
  }> {
    const out = {
      finished: [] as string[],
      abandoned: [] as string[],
      discarded: [] as string[],
      armed: 0,
    };
    const sandboxes = this.sandboxes;
    if (!sandboxes) return out;
    for (const status of NON_TERMINAL) {
      let cursor: string | undefined;
      do {
        const page = await this.c.p.store.runs.list({
          status: [status],
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        for (const { value } of page.items) {
          const id = value.run.id;
          if (value.run.hibernation?.state === 'hibernating') {
            // A run another server drives is its business: it settles it when it starts, or takes the run over.
            const ran = await this.serial(id, () => this.carryOn(id)).then(
              () => true,
              (e: unknown) => {
                if (e instanceof RunDrivenElsewhereError) return false;
                throw e;
              },
            );
            if (ran) {
              const after = (await this.c.p.store.runs.get(id))?.value.run.hibernation?.state;
              (after === 'hibernated' ? out.finished : out.abandoned).push(id);
            }
          }
          if (HIBERNATABLE_STATUSES.includes(status)) {
            await this.arm(id);
            out.armed++;
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    // Storage is read last: whatever it holds that no open, hibernated run names is thrown away.
    for (const runId of await sandboxes.stored()) {
      const rec = (await this.c.p.store.runs.get(runId))?.value;
      if (rec && !isTerminalRun(rec.run.status) && rec.run.hibernation) continue;
      const gone = await this.forget(runId).then(
        () => true,
        (e: unknown) => {
          if (e instanceof RunDrivenElsewhereError) return false;
          throw e;
        },
      );
      if (gone) out.discarded.push(runId);
    }
    return out;
  }

  // ---- what a put-back run's agents are told ----------------------------------------------------------------------------

  /**
   * The instance id an agent about to be started for the run takes over: that of the agent with the same definition and
   * role that was stopped for a snapshot. Each is taken once. `undefined`: start it under a new id.
   */
  async claimInstance(
    runId: string,
    agent: { definitionId: string; role: string },
  ): Promise<string | undefined> {
    const cur = (await this.c.p.store.runs.get(runId))?.value.hibernation?.carried;
    if (!cur?.some((a) => !a.claimed)) return undefined;
    let id: string | undefined;
    await this.write(runId, undefined, (rec) => {
      const found = rec.hibernation?.carried?.find(
        (a) => !a.claimed && a.definitionId === agent.definitionId && a.role === agent.role,
      );
      if (!found) return false;
      found.claimed = true;
      id = found.id;
      return {};
    });
    return id;
  }

  /** What an agent started in the place of a stopped one carries over: whether its conversation continues, and in which context. */
  async sessionOf(runId: string, agentId: string): Promise<CarriedAgent | undefined> {
    return (await this.c.p.store.runs.get(runId))?.value.hibernation?.carried?.find(
      (a) => a.id === agentId && a.claimed,
    );
  }

  /**
   * What an agent is told when it is spoken to in a conversation it no longer has: it was started afresh after a
   * hibernation (its backend cannot continue in a new process) and `contextId` is one it was spoken to in before.
   * `undefined` when the conversation is still its own. The caller then starts a new conversation with these words
   * first, instead of naming a context the agent would silently not find.
   */
  async sessionLost(
    runId: string,
    agentId: string,
    contextId: string,
  ): Promise<string | undefined> {
    const carried = (await this.c.p.store.runs.get(runId))?.value.hibernation?.carried?.find(
      (a) => a.id === agentId,
    );
    if (carried?.session !== 'restart' || !carried.contexts?.includes(contextId)) return undefined;
    const done = (await this.c.p.store.steps.listByRun(runId)).filter(
      (s) => s.agent.id === agentId && s.a2a.contextId === contextId && s.status === 'completed',
    );
    return [
      'You were started afresh while this run was paused to save resources, so you do not remember the earlier conversation this message continues. The files in your workspace are as you left them.',
      done.length > 0
        ? `What you finished in that conversation:\n${done
            .slice(-10)
            .map((s) => `- ${s.summary}`)
            .join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /** What to tell the orchestrator of a run that was put back. Given once. */
  async takeResumeNote(runId: string): Promise<ResumeNote | undefined> {
    if (!(await this.c.p.store.runs.get(runId))?.value.hibernation?.resumed) return undefined;
    let note: ResumeNote | undefined;
    await this.write(runId, undefined, (rec) => {
      const b = rec.hibernation;
      if (!b?.resumed) return false;
      note = b.resumed;
      delete b.resumed;
      return {};
    });
    return note;
  }

  // ---- helpers ----------------------------------------------------------------------------------------------------

  /** One caller at a time for one run (`HibernationQueue`). */
  private serial<T>(runId: string, work: () => Promise<T>): Promise<T> {
    return this.queue.run(runId, work);
  }

  /**
   * One change to the run's hibernation, in one transaction, with the event and the audit entry that go with it. The
   * run's `updatedAt` is left alone: it says when the run began to wait, and the run itself did not change. `false`
   * from `change` writes nothing. A run that somebody else wrote in between is read again and the change tried again.
   */
  private async write(
    runId: string,
    event: DomainEvent['type'] | undefined,
    change: (
      rec: RunRecord,
      tx: Store,
    ) =>
      | false
      | {
          audit?: string;
          detail?: Record<string, unknown>;
          data?: Record<string, unknown>;
          /** Bytes to add to (or take from) the organisation's storage, in the same transaction. */
          storage?: number;
        },
  ): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      try {
        const out = await this.c.p.store.transaction(async (tx) => {
          const cur = await tx.runs.get(runId);
          if (!cur) return undefined;
          const rec: RunRecord = structuredClone(cur.value);
          const done = change(rec, tx);
          if (done === false) return undefined;
          await tx.runs.put(rec, cur.version);
          if (done.storage) await tx.counters.add(COUNTER.storage, done.storage);
          if (done.audit)
            await audit(this.c, tx, SYSTEM, done.audit, { type: 'run', id: runId }, done.detail);
          return { run: rec.run, data: done.data };
        });
        if (!out) return false;
        if (event)
          await publish(
            this.c,
            [runEvent(out.run, event, out.data ?? { hibernation: out.run.hibernation ?? null })],
            SYSTEM,
          );
        return true;
      } catch (e) {
        if (!(e instanceof VersionConflictError) || attempt >= 4) throw e;
      }
    }
  }
}

/** The attempt is ended on purpose, before anything was lost. */
class GiveUp extends Error {
  override name = 'GiveUp';
}

/** The record is no longer this attempt's: somebody else gave it up or carried it on. Nothing more is touched. */
class Superseded extends Error {
  override name = 'Superseded';
}

const describe = (s: StoredSnapshot): NonNullable<RunHibernation['snapshot']> => ({
  id: s.id,
  takenAt: s.takenAt,
  bytes: s.parts.reduce((n, p) => n + p.bytes, 0),
  files: s.parts.reduce((n, p) => n + p.files, 0),
  location: s.location,
  encrypted: s.encrypted,
  parts: s.parts.map((p) => ({ ...p })),
});

const undescribe = (s: NonNullable<RunHibernation['snapshot']>): StoredSnapshot => ({
  id: s.id,
  takenAt: s.takenAt,
  location: s.location,
  encrypted: s.encrypted,
  parts: s.parts.map((p) => ({ ...p })),
});

export type { HibernationState };
