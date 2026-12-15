import { ManualClock, RunnerLink, memoryConnector, type MemoryPipe } from '@kramahq/runner-link';
import { createEngine } from '@kramahq/engine';
import { authorReviewerPack, createFakePorts } from '@kramahq/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerHub } from '../src/index.js';

/**
 * A runner and the hub on one manual clock: a connection is cut by hand and the grace period is measured on the same clock,
 * so a disconnect that lasts fifteen minutes takes no time at all.
 */
const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};
const ID = 'rnr_laptop';
const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

async function rig(o: { sessionTtlMs?: number; acceptsUnattended?: boolean } = {}) {
  const clock = new ManualClock(Date.parse('2026-12-16T09:00:00Z'));
  const hub = new RunnerHub({
    clock,
    link: { clock, ...(o.sessionTtlMs ? { sessionTtlMs: o.sessionTtlMs } : {}) },
  });
  const pipes: MemoryPipe[] = [];
  let offline = false;
  const dial = memoryConnector(
    (t) => hub.accept(t, { orgId: 'org_local', runnerId: ID, kind: 'client' }),
    { clock, onPipe: (p) => pipes.push(p) },
  );
  const link = new RunnerLink({
    connect: () => (offline ? Promise.reject(new Error('offline')) : dial()),
    runner: { id: ID as `rnr_${string}`, kind: 'client', version: '1.0.0' },
    capabilities: { ...capabilities, acceptsUnattended: o.acceptsUnattended ?? false },
    clock,
    random: () => 0,
    backoff: { initialMs: 10, maxMs: 200 },
  });
  links.push(link);
  const started = link.start();
  await clock.advance(1);
  await started;
  const states: string[] = [];
  hub.registry.subscribe((s) => states.push(s.state));
  return {
    clock,
    hub,
    link,
    states,
    cut: () => pipes.at(-1)!.disconnect(),
    setOffline: (v: boolean) => (offline = v),
  };
}

describe('a runner that drops and comes back', () => {
  it('is disconnected from the moment the link drops, with its grace period, and connected again when it resumes', async () => {
    const t = await rig();
    expect(t.hub.registry.get(ID)).toMatchObject({ state: 'connected', graceMs: 15 * 60_000 });

    t.setOffline(true);
    t.cut();
    await t.clock.advance(1);
    const down = t.hub.registry.get(ID)!;
    expect(down).toMatchObject({ state: 'disconnected', session: 'resumable' });
    expect(down.graceEndsAt).toBe(down.since + 15 * 60_000);

    await t.clock.advance(60_000);
    t.setOffline(false);
    await t.clock.advance(300);
    expect(t.hub.registry.get(ID)).toMatchObject({ state: 'connected', session: 'active' });
    expect(t.states).toEqual(['disconnected', 'connected']);
  });

  it('is reset when it comes back after its session was dropped', async () => {
    const t = await rig({ sessionTtlMs: 30_000 });
    t.setOffline(true);
    t.cut();
    await t.clock.advance(1);
    await t.clock.advance(31_000);
    expect(t.hub.registry.get(ID)).toMatchObject({ state: 'disconnected', session: 'ended' });
    t.setOffline(false);
    await t.clock.advance(500);
    expect(t.hub.registry.get(ID)?.state).toBe('reset');
    expect(t.states).toEqual(['disconnected', 'reset']);
  });

  it('waits longer for a runner that accepts unattended runs', async () => {
    const t = await rig({ acceptsUnattended: true });
    t.setOffline(true);
    t.cut();
    await t.clock.advance(1);
    expect(t.hub.registry.get(ID)!.graceMs).toBeGreaterThan(15 * 60_000);
  });
});

describe('leases', () => {
  const renew = (t: Awaited<ReturnType<typeof rig>>, runIds: string[]) =>
    t.link.request('lease.renew', { runIds: runIds as never }, { deadlineMs: 5_000 });
  const bind = (t: Awaited<ReturnType<typeof rig>>, runId: string, runnerId = ID) =>
    t.hub.bind({
      agentInstanceId: `agt_${runId}`,
      runnerId,
      orgId: 'org_local',
      runId,
      endpoints: [],
      digest: `sha256:${'a'.repeat(64)}`,
      secretRefs: [],
      credentials: {},
    });

  it('holds a run for the runner it was placed on, for as long as the grace period', async () => {
    const t = await rig();
    bind(t, 'run_1');
    const answer = renew(t, ['run_1']);
    await t.clock.advance(1);
    expect((await answer).leases).toEqual([{ runId: 'run_1', state: 'held', ttlMs: 15 * 60_000 }]);
    expect(t.hub.leaseOf(ID, 'run_1')).toBe('held');
  });

  it('keeps holding a run through a long absence, and says it lapsed only to the admin view', async () => {
    const t = await rig();
    bind(t, 'run_1');
    t.setOffline(true);
    t.cut();
    await t.clock.advance(20 * 60_000);
    expect(t.hub.leaseOf(ID, 'run_1')).toBe('lapsed');
    t.setOffline(false);
    await t.clock.advance(500);
    const answer = renew(t, ['run_1']);
    await t.clock.advance(1);
    expect((await answer).leases[0]).toMatchObject({ state: 'held' });
    expect(t.hub.leaseOf(ID, 'run_1')).toBe('held');
  });

  it('releases a run only when it is not this runner’s or the engine let it go', async () => {
    const t = await rig();
    bind(t, 'run_1');
    bind(t, 'run_2', 'rnr_elsewhere');
    t.hub.releaseRun('run_1');
    const answer = renew(t, ['run_1', 'run_2', 'run_unknown']);
    await t.clock.advance(1);
    expect((await answer).leases.map((l) => l.state)).toEqual(['released', 'released', 'released']);
    expect(t.hub.leaseOf(ID, 'run_1')).toBe('released');

    // Placed here again (the work moved back): the earlier release was for the earlier placement.
    t.hub.place('run_1', { runnerId: 'rnr_elsewhere', orgId: 'org_local' });
    t.hub.place('run_1', { runnerId: ID, orgId: 'org_local' });
    const again = renew(t, ['run_1']);
    await t.clock.advance(1);
    expect((await again).leases[0]).toMatchObject({ state: 'held' });
  });
});

describe('the engine, over a link that is cut', () => {
  it('shows the step as waiting while the runner is away and pauses the run past the grace period', async () => {
    const t = await rig();
    const p = createFakePorts([authorReviewerPack()]);
    p.runners = t.hub.registry;
    const engine = createEngine(p, {}, { delivery: { sleep: async () => undefined } });
    engine.away.start();
    const agent = {
      id: 'agt_1',
      url: 'http://agt_1.agents.krama.invalid',
      role: 'author',
      backend: 'a2a',
    };
    const run = await engine.runs.create(
      { packId: 'pack_demo', input: { text: 'x' }, budget: { max: 10 } },
      { type: 'user', id: 'u1', name: 'U' },
    );
    await engine.runs.plan(run.id);
    p.agents.place(agent, ID, run.id);
    p.gateway.queue('author', async function* () {
      yield { kind: 'state', state: 'working', taskId: 't1' } as const;
      await new Promise(() => undefined);
    });
    const pending = engine.steps.delegate({ runId: run.id, phaseId: 'draft', agent, text: 'go' });
    await t.clock.advance(1);

    t.setOffline(true);
    t.cut();
    await t.clock.advance(1);
    await engine.away.settled();
    const stepOf = async () => (await p.store.steps.listByRun(run.id))[0]!;
    const runOf = async () => (await p.store.runs.get(run.id))!.value.run;
    expect(await stepOf()).toMatchObject({ status: 'waiting_on_runner' });
    expect(await runOf()).toMatchObject({ status: 'running', runner: { state: 'disconnected' } });

    await t.clock.advance(15 * 60_000 + 1000);
    await engine.away.settled();
    expect(await pending).toMatchObject({ status: 'waiting_on_runner', uncertain: true });
    expect(await runOf()).toMatchObject({ status: 'paused', runner: { state: 'disconnected' } });
    expect(p.gateway.sent).toHaveLength(1);

    // The laptop wakes up. Its session was kept as long as the grace period, so it is back as a new session (`reset`).
    t.setOffline(false);
    await t.clock.advance(500);
    await engine.away.settled();
    expect(await runOf()).toMatchObject({ status: 'paused', runner: { state: 'reset' } });
    p.gateway.tasks.set('t1', { taskId: 't1', state: 'completed', artifacts: [] });
    expect((await engine.runs.resume(run.id, { type: 'user', id: 'u1', name: 'U' })).status).toBe(
      'running',
    );
    expect(await stepOf()).toMatchObject({ status: 'completed' });
  });
});
