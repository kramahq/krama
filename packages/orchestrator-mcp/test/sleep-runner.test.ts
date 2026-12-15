import { afterEach, describe, expect, it } from 'vitest';
import {
  call,
  newRun,
  playOrchestrator,
  statusOf,
  system,
  until,
  user,
  type System,
} from './runner-rig.js';
import { connect } from './rig.js';

const live: System[] = [];
const make = async (shared?: Parameters<typeof system>[0], sleepGraceMs?: number) => {
  const s = await system(shared, {}, undefined, false, undefined, undefined, {
    ...(sleepGraceMs ? { sleepGraceMs } : {}),
  });
  live.push(s);
  return s;
};
afterEach(async () => {
  await Promise.allSettled(live.splice(0).map((s) => s.stop()));
});

const HOUR = 3_600_000;
const orchestratorSends = (s: System) =>
  s.p.gateway.sent.filter((x) => x.agent.role === 'orchestrator');
const quiet = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const done = { state: 'input_required', text: 'Handing over' } as const;

/** The orchestrator's first turn: it puts the run to sleep and ends its turn. */
const goToSleep = (s: System, after = '1h', note = 'Check the deployment, then publish') =>
  playOrchestrator(s, async (c) => {
    expect((await call(c, 'sleep_until', { after, note })).ok).toBe(true);
  });

describe('a run that sleeps', () => {
  it('ends the turn, asks the model nothing while asleep, and on waking sends the note and the time slept', async () => {
    const s = await make();
    const runId = await newRun(s);
    s.p.gateway.queue(
      'orchestrator',
      goToSleep(s),
      playOrchestrator(
        s,
        async (_c, m) => {
          expect(m.text).toContain('as planned');
          expect(m.text).toContain('after 1 h');
          expect(m.text).toContain('Check the deployment, then publish');
        },
        done,
      ),
    );
    await s.runner.start(runId);
    await until(async () => (await statusOf(s, runId)) === 'waiting');
    await quiet();
    // One turn so far, no nudge to continue, and the agents are kept.
    expect(orchestratorSends(s)).toHaveLength(1);
    expect(await statusOf(s, runId)).toBe('waiting');
    expect(s.p.agents.spawned).toHaveLength(1);

    s.p.clock.advance(HOUR);
    await s.engine.runs.wake(runId);
    await until(() => orchestratorSends(s).length === 2);
    expect(orchestratorSends(s)[1]!.text).toContain('waking after 1 h as planned');
    await until(async () => (await statusOf(s, runId)) === 'awaiting_decision');
    expect(s.errors).toEqual([]);
  });

  it('a person resuming it early sends the early-wake wording and the time actually slept', async () => {
    const s = await make();
    const runId = await newRun(s);
    s.p.gateway.queue(
      'orchestrator',
      goToSleep(s, '6h'),
      playOrchestrator(s, async () => {}, done),
    );
    await s.runner.start(runId);
    await until(async () => (await statusOf(s, runId)) === 'waiting');

    s.p.clock.advance(20 * 60_000);
    await s.runner.resume(runId, user);
    await until(() => orchestratorSends(s).length === 2);
    const text = orchestratorSends(s)[1]!.text;
    expect(text).toContain('A person resumed the run early');
    expect(text).toContain('after 20 min');
    expect(text).toContain('Check the deployment, then publish');
    expect(text).not.toContain('as planned');
    expect(s.errors).toEqual([]);
  });

  it('ends the turn of a model that keeps going after it was told to stop', async () => {
    const s = await make(undefined, 60);
    const runId = await newRun(s);
    let aborted = false;
    s.p.gateway.queue('orchestrator', async function* (message) {
      yield { kind: 'state', state: 'working', taskId: 'o1', contextId: 'orch_ctx' } as const;
      const c = await connect(s.url, [...s.p.agents.spawned][0]!.env!.KRAMA_MCP_TOKEN!);
      await call(c, 'sleep_until', { after: '1h', note: 'n' });
      await c.close();
      // On a slow machine the grace time can pass before this line: an abort that already happened counts.
      await new Promise<void>((resolve) => {
        const done = (): void => {
          aborted = true;
          resolve();
        };
        if (message.signal?.aborted) done();
        else message.signal?.addEventListener('abort', done);
      });
    });
    await s.runner.start(runId);
    await until(() => aborted);
    await quiet();
    expect(await statusOf(s, runId)).toBe('waiting');
    expect(orchestratorSends(s)).toHaveLength(1); // not nudged, not blocked
  });

  it('a stopped run ends the runner cleanly', async () => {
    const s = await make();
    const runId = await newRun(s);
    s.p.gateway.queue('orchestrator', goToSleep(s));
    await s.runner.start(runId);
    await until(async () => (await statusOf(s, runId)) === 'waiting');

    await s.engine.runs.stop(runId, user, 'not needed');
    await s.runner.stop(runId);
    await s.runner.idle(runId);
    expect(await statusOf(s, runId)).toBe('stopped');
    await quiet(100);
    expect(orchestratorSends(s)).toHaveLength(1);
    expect(s.errors).toEqual([]);
  });

  it('a failed run ends the runner cleanly', async () => {
    const s = await make();
    const runId = await newRun(s);
    s.p.gateway.queue('orchestrator', goToSleep(s));
    await s.runner.start(runId);
    await until(async () => (await statusOf(s, runId)) === 'waiting');

    await s.engine.runs.fail(runId, 'gave up', user);
    await Promise.race([
      s.runner.idle(runId),
      quiet(3000).then(() => Promise.reject(new Error('still driving'))),
    ]);
    expect(await statusOf(s, runId)).toBe('failed');
    expect(orchestratorSends(s)).toHaveLength(1);
    expect(s.errors).toEqual([]);
  });
});

describe('a server restart while a run sleeps', () => {
  it('starts no turn until the run wakes, then tells the new orchestrator it was resumed, with its note', async () => {
    const s1 = await make();
    const runId = await newRun(s1);
    s1.p.gateway.queue('orchestrator', goToSleep(s1, '2h', 'Verify the release is live'));
    await s1.runner.start(runId);
    await until(async () => (await statusOf(s1, runId)) === 'waiting');

    // The process dies: only the store and events survive. An asleep run is not interrupted.
    await s1.runner.shutdown();
    await s1.mcp.close();
    const s2 = await make(s1.p);
    expect(await s2.engine.runs.markInterrupted()).toEqual([]);
    expect(await s2.runner.recoverAll()).toEqual([]);
    await quiet();
    expect(await statusOf(s2, runId)).toBe('waiting');
    expect(orchestratorSends(s2)).toHaveLength(1); // still only the first life's turn: nothing was sent

    s2.p.gateway.queue(
      'orchestrator',
      playOrchestrator(
        s2,
        async (_c, m) => {
          expect(m.text).toContain('was interrupted and has been resumed');
          expect(m.text).toContain('Verify the release is live');
          expect(m.text).toContain('as planned');
        },
        done,
      ),
    );
    s2.p.clock.advance(2 * HOUR);
    await s2.engine.runs.wake(runId);
    await until(() => orchestratorSends(s2).length === 2);
    await until(async () => (await statusOf(s2, runId)) === 'awaiting_decision');
    expect(s2.errors).toEqual([]);
  });

  it('a person resuming it early through the runner after the restart is told the same', async () => {
    const s1 = await make();
    const runId = await newRun(s1);
    s1.p.gateway.queue('orchestrator', goToSleep(s1, '2h', 'Verify the release is live'));
    await s1.runner.start(runId);
    await until(async () => (await statusOf(s1, runId)) === 'waiting');
    await s1.runner.shutdown();
    await s1.mcp.close();

    const s2 = await make(s1.p);
    s2.p.gateway.queue(
      'orchestrator',
      playOrchestrator(
        s2,
        async (_c, m) => {
          expect(m.text).toContain('A person resumed the run early');
          expect(m.text).toContain('Verify the release is live');
          expect(m.text).toContain('has been resumed');
        },
        done,
      ),
    );
    await s2.runner.resume(runId, user);
    await until(() => orchestratorSends(s2).length === 2);
    expect(s2.errors).toEqual([]);
  });
});

describe('a schedule an agent proposed', () => {
  const propose = async (s: System, runId: string) => {
    let decisionId = '';
    let scheduleId = '';
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(s, async (c) => {
        const res = await call(c, 'schedule_create', {
          name: 'Daily digest',
          when: 'every 24h',
          task: 'Write the digest',
        });
        expect(res.ok).toBe(true);
        decisionId = res.data.decisionId;
        scheduleId = res.data.scheduleId;
      }),
    );
    await s.runner.start(runId);
    await until(() => Boolean(decisionId));
    await until(async () => (await statusOf(s, runId)) === 'awaiting_decision');
    return { decisionId, scheduleId };
  };

  it('becomes active when a person confirms, and the orchestrator is told', async () => {
    const s = await make();
    const runId = await newRun(s);
    const { decisionId, scheduleId } = await propose(s, runId);
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(s, async () => {}, done),
    );

    await s.engine.decisions.resolve(decisionId, { optionId: 'confirm' }, user);
    await until(() => orchestratorSends(s).length === 2);
    const sch = (await s.p.store.schedules!.get(scheduleId))!.value;
    expect(sch.status).toBe('active');
    expect(sch.nextFireAt).toBeDefined();
    expect(orchestratorSends(s)[1]!.text).toContain('confirmed schedule "Daily digest"');
    expect(orchestratorSends(s)[1]!.text).toContain(sch.nextFireAt!);
    expect(s.errors).toEqual([]);
  });

  it('is removed when a person declines, and the orchestrator is told', async () => {
    const s = await make();
    const runId = await newRun(s);
    const { decisionId, scheduleId } = await propose(s, runId);
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(s, async () => {}, done),
    );

    await s.engine.decisions.resolve(decisionId, { optionId: 'decline' }, user);
    await until(() => orchestratorSends(s).length === 2);
    expect(await s.p.store.schedules!.get(scheduleId)).toBeUndefined();
    expect(orchestratorSends(s)[1]!.text).toContain('declined');
    expect(s.errors).toEqual([]);
  });

  it('is settled even when no drive is watching the run (after a restart)', async () => {
    const s1 = await make();
    const runId = await newRun(s1);
    const { decisionId, scheduleId } = await propose(s1, runId);
    await s1.runner.shutdown();
    await s1.mcp.close();

    const s2 = await make(s1.p);
    await s2.engine.decisions.resolve(decisionId, { optionId: 'confirm' }, user);
    expect((await s2.p.store.schedules!.get(scheduleId))!.value.status).toBe('active');
  });
});
