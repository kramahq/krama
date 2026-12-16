import type { OrgId, Run } from '@kramahq/contract';
import type { Engine, Job, Ports } from '@kramahq/engine';
import type { OrchestratorRunner } from '@kramahq/orchestrator-mcp';

/** Whether runs that were being driven when the process died are restarted by the server or left for a person. */
export type RecoveryMode = 'auto' | 'manual';

/** After this many automatic recoveries with no progress in between, the next crash leaves the run for a person. */
export const MAX_AUTO_RECOVERIES = 3;

/** Job kind of the per-run recovery counter. Never due, so the timer loop never takes it; it only has to be stored. */
export const RECOVERY_KIND = 'run.recovery';
const NEVER = '9999-12-31T00:00:00.000Z';

export interface RecoveryResult {
  /** Runs that were driven when the process died and are now `interrupted`. */
  interrupted: string[];
  /** Runs handed back to an orchestrator (`auto` only). */
  resumed: string[];
  /** Runs left for a person because they kept crashing without making progress. */
  held: string[];
}

interface Counter {
  /** Automatic recoveries since the run last made progress. */
  count: number;
  /** The run's progress when the last recovery began. */
  mark: number;
}

/**
 * What a run has got done, as one number that only grows: steps finished, plus phases that have an outcome or are
 * completed. A step or phase finishing is the cheapest sign the orchestrator is getting somewhere between two crashes.
 */
async function progressOf(ports: Ports, run: Run): Promise<number> {
  const steps = await ports.store.steps.listByRun(run.id);
  const done = steps.filter((s) => s.status === 'completed').length;
  const phases = (run.phases ?? []).filter((p) => p.outcome || p.status === 'completed').length;
  return done + phases;
}

const counterJobs = (ports: Ports, runId: string) =>
  ports.store.jobs!.list({
    owner: `run:${runId}`,
    kind: RECOVERY_KIND,
    status: ['pending'],
  });

async function readCounter(ports: Ports, runId: string): Promise<Counter | undefined> {
  const { items } = await counterJobs(ports, runId);
  const p = items[0]?.payload;
  return p && typeof p['count'] === 'number' && typeof p['mark'] === 'number'
    ? { count: p['count'], mark: p['mark'] }
    : undefined;
}

async function writeCounter(ports: Ports, runId: string, c: Counter): Promise<void> {
  const jobs = ports.store.jobs!;
  for (const old of (await counterJobs(ports, runId)).items) await jobs.cancel(old.id);
  const draft: Pick<Job, 'kind' | 'dueAt' | 'payload'> & { owner: string; dedupeKey: string } = {
    kind: RECOVERY_KIND,
    dueAt: NEVER,
    payload: { ...c },
    owner: `run:${runId}`,
    dedupeKey: `recovery:${runId}`,
  };
  await jobs.enqueue(draft);
}

async function allRunning(ports: Ports): Promise<Run[]> {
  const out: Run[] = [];
  let cursor: string | undefined;
  do {
    const page = await ports.store.runs.list({
      status: ['running'],
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const { value } of page.items) out.push(value.run);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

/**
 * Start-up recovery. Call it when the store and the agent runtime are up (the runtime has stopped the agent processes the
 * last server left behind) and before the timer loop starts, so a job that is already due finds every run watched.
 *
 * 1. Runs that were `running` have no orchestrator now. In `auto` mode, one that has crashed three times in a row with no
 *    step or phase finished in between is held (`blocked`, with the reason) instead of being restarted a fourth time.
 * 2. The rest, and runs still `planning`, are marked `interrupted` by the engine.
 * 3. Their in-flight steps are settled (`failOrphaned`): the agents they were waiting on are gone, and nothing is sent again.
 * 4. `auto`: the runner restarts each interrupted orchestrator with the brief that says it is a new process. Either way the
 *    runner watches the runs that are asleep, so a wake-up reaches them.
 *
 * It recovers one organisation's runs, in that organisation; the server calls it once for each organisation it holds.
 *
 * Runs `awaiting_decision`, `paused` and `blocked` are left as they are; so are runs `waiting`, which keep their wake-up.
 */
export async function recoverRuns(o: {
  /** The organisation whose runs are recovered: its engine and ports are the ones given here. */
  orgId: OrgId;
  engine: Engine;
  ports: Ports;
  runner: OrchestratorRunner;
  mode: RecoveryMode;
  /**
   * Several servers: which runs this one takes over. A run another server drives is left alone; the ones it takes are
   * recovered as after a crash. Without it every run is this server's (a single server).
   */
  mine?: (runId: string) => Promise<boolean>;
  /** Several servers: gives a run back (in `manual` mode, an interrupted run has no orchestrator to hold it). */
  release?: (runId: string) => Promise<void>;
  onError?: ((e: unknown, where: string) => void) | undefined;
}): Promise<RecoveryResult> {
  const { engine, ports, runner, mode } = o;
  const report = (e: unknown, where: string) => o.onError?.(e, where);
  const held: string[] = [];

  if (mode === 'auto' && ports.store.jobs) {
    for (const run of await allRunning(ports)) {
      if (o.mine && !(await o.mine(run.id))) continue;
      try {
        const mark = await progressOf(ports, run);
        const last = await readCounter(ports, run.id);
        const before = last && mark <= last.mark ? last.count : 0;
        if (before >= MAX_AUTO_RECOVERIES) {
          await engine.runs.block(
            run.id,
            `The server stopped ${before + 1} times in a row with this run active and no step or phase finished in between, so it was not restarted again. Resume it when you are ready.`,
          );
          held.push(run.id);
        } else {
          await writeCounter(ports, run.id, { count: before + 1, mark });
        }
      } catch (e) {
        report(e, 'recover');
      }
    }
  }

  // The engine takes a page of runs at a time; ask again until none is left.
  const interrupted: string[] = [];
  for (;;) {
    const ids = await engine.runs.markInterrupted(o.mine);
    if (ids.length === 0) break;
    interrupted.push(...ids);
  }
  for (const id of [...interrupted, ...held])
    await engine.steps.failOrphaned(id).catch((e: unknown) => report(e, 'recover'));

  // Interrupted runs wait for a person in `manual` mode; the sleeping ones are watched in both.
  const resumed = await runner
    .recoverAll({
      interrupted: mode === 'auto',
      orgId: o.orgId,
      ...(o.mine ? { mine: o.mine } : {}),
    })
    .catch((e: unknown) => (report(e, 'recover'), [] as string[]));
  // What was taken to be recovered but is not resumed (`manual`, or held for a person) has no orchestrator to keep it.
  if (o.release)
    for (const id of [...interrupted, ...held])
      if (!resumed.includes(id)) await o.release(id).catch((e: unknown) => report(e, 'recover'));
  return { interrupted, resumed, held };
}
