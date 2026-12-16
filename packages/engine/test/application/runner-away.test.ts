import type { Run } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import {
  RunnerRegistry,
  type AgentRef,
  type GatewayEvent,
  type TaskSnapshot,
} from '../../src/index.js';
import { ManualRunnerClock } from '../../src/testing/index.js';
import { priya, setup, types } from './helpers.js';

const RUNNER = 'rnr_laptop';
const agent: AgentRef = {
  id: 'agt_1',
  url: 'http://agt_1.agents.krama.invalid',
  role: 'author',
  backend: 'a2a',
};
const working: GatewayEvent = { kind: 'state', state: 'working', taskId: 't1', contextId: 'c1' };
const done: GatewayEvent = { kind: 'state', state: 'completed', taskId: 't1', contextId: 'c1' };
const answer = (text: string): GatewayEvent => ({
  kind: 'artifact',
  name: 'response',
  mediaType: 'text/plain',
  bytes: new TextEncoder().encode(text),
});
const lost = (dispatched?: boolean) =>
  Object.assign(new Error('connection lost'), dispatched === undefined ? {} : { dispatched });

/** A gate a test opens by hand, to hold an agent's answer back while the runner is away. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}

async function startedWith(grace?: { graceMs?: number; autoResume?: boolean }) {
  const h = setup();
  const clock = new ManualRunnerClock(undefined, h.p.clock);
  const ended: string[] = [];
  const registry = new RunnerRegistry({
    clock,
    policy: () => grace,
    runEnded: (id) => ended.push(id),
  });
  h.p.runners = registry;
  h.p.agents.place(agent, RUNNER, undefined);
  registry.report({ runnerId: RUNNER, orgId: h.engine.orgId, signal: 'link_up' });
  const run = await h.engine.runs.create(
    { packId: 'pack_demo', input: { text: 'x' }, budget: { max: 10 } },
    priya,
  );
  await h.engine.runs.plan(run.id);
  h.p.agents.place(agent, RUNNER, run.id);
  h.engine.away.start();
  const report = (signal: 'link_up' | 'link_down' | 'session_reset') =>
    registry.report({ runnerId: RUNNER, orgId: h.engine.orgId, signal });
  const step = async () => (await h.p.store.steps.listByRun(run.id))[0];
  const runNow = async (): Promise<Run> => (await h.p.store.runs.get(run.id))!.value.run;
  /** Lets everything the engine does in answer to a runner report finish. */
  const settle = async () => {
    await clock.flush();
    await h.engine.away.settled();
    await clock.flush();
  };
  const delegate = () =>
    h.engine.steps.delegate({ runId: run.id, phaseId: 'draft', agent, text: 'do it', key: 'k1' });
  return { h, ended, clock, registry, run, report, step, runNow, settle, delegate };
}

describe('a runner that goes away is a state, not an error', () => {
  it('shows the step as waiting_on_runner and carries on when the runner is back within the grace period', async () => {
    const t = await startedWith();
    const hold = gate();
    t.h.p.gateway.queue('author', async function* () {
      yield working;
      await hold.opened;
      yield answer('finished');
      yield done;
    });
    const pending = t.delegate();
    await t.settle();
    expect((await t.step())?.status).toBe('working');

    t.report('link_down');
    await t.settle();
    const waiting = await t.step();
    expect(waiting).toMatchObject({ status: 'waiting_on_runner', runner: { id: RUNNER } });
    // The run is still running: nothing failed, and the run says why it is quiet.
    expect((await t.runNow()).status).toBe('running');
    expect((await t.runNow()).runner).toMatchObject({
      id: RUNNER,
      state: 'disconnected',
      graceMs: 900_000,
    });

    await t.clock.advance(10 * 60_000);
    expect((await t.runNow()).status).toBe('running');

    t.report('link_up');
    hold.open();
    const r = await pending;
    expect(r).toMatchObject({ status: 'completed', answer: 'finished' });
    expect((await t.step())?.runner).toBeUndefined();
    expect((await t.runNow()).runner).toBeUndefined();
    expect(t.h.p.gateway.sent).toHaveLength(1);
    const events = await types(t.h.p, t.run.id);
    expect(events).toEqual(expect.arrayContaining(['step.waiting_on_runner', 'step.runner_back']));
    expect(events).not.toContain('run.paused_runner_away');
  });

  it('reads the task back with SubscribeToTask when the runner returns on a new session, and never sends again', async () => {
    const t = await startedWith();
    t.h.p.gateway.queue('author', async function* () {
      yield working;
      throw lost(true); // the session ended with the call in flight
    });
    t.h.p.gateway.tasks.set('t1', {
      taskId: 't1',
      contextId: 'c1',
      state: 'completed',
      artifacts: [answer('written while away') as TaskSnapshot['artifacts'][number]],
    });
    t.report('link_down');
    await t.settle();
    const pending = t.delegate();
    await t.settle();
    expect((await t.step())?.status).toBe('waiting_on_runner');
    expect(t.h.p.gateway.subscribed).toEqual([]);

    t.report('session_reset');
    const r = await pending;
    expect(r.status).toBe('completed');
    expect(t.h.p.gateway.subscribed).toEqual(['t1']);
    expect(t.h.p.gateway.sent).toHaveLength(1);
  });

  it('waits to send while the runner is away, when nothing has left yet', async () => {
    const t = await startedWith();
    t.report('link_down');
    await t.settle();
    t.h.p.gateway.queue(
      'author',
      () => {
        throw Object.assign(lost(false), { code: 'unreachable' });
      },
      [working, answer('late'), done],
    );
    const pending = t.delegate();
    await t.settle();
    expect(t.h.p.gateway.sent).toHaveLength(1);
    t.report('link_up');
    const r = await pending;
    expect(r.status).toBe('completed');
    // The first attempt never left, so the second is the same message sent for the first time.
    expect(t.h.p.gateway.sent).toHaveLength(2);
    expect(new Set(t.h.p.gateway.sent.map((s) => s.messageId)).size).toBe(1);
  });
});

describe('past the grace period', () => {
  it('pauses the run with the reason, tells the owner, keeps the step, and sends nothing again', async () => {
    const t = await startedWith();
    t.h.p.gateway.queue('author', async function* () {
      yield working;
      await new Promise(() => undefined); // silent: the runner is away
    });
    const pending = t.delegate();
    await t.settle();
    t.report('link_down');
    await t.settle();
    await t.clock.advance(15 * 60_000 + 1);

    const r = await pending;
    expect(r).toMatchObject({ status: 'waiting_on_runner', uncertain: true });
    const run = await t.runNow();
    expect(run.status).toBe('paused');
    expect(run.statusReason).toMatch(/was away for more than 15 minutes/);
    expect(run.runner?.pause?.options).toEqual(['resume']);
    expect(t.h.p.notifier.sent.map((e) => e.type)).toContain('run.paused_runner_away');
    expect(await t.step()).toMatchObject({
      status: 'waiting_on_runner',
      a2a: { delivery: 'sent', taskId: 't1' },
    });
    expect(t.h.p.gateway.sent).toHaveLength(1);
    expect(t.h.p.gateway.canceled).toEqual([]);

    // A run that is paused takes no new delegation: the orchestrator cannot start more work on an absent runner.
    await expect(t.delegate()).rejects.toMatchObject({ code: 'invalid_transition' });
  });

  it('marks a message nobody confirmed as uncertain', async () => {
    const t = await startedWith();
    t.h.p.gateway.queue('author', async function* () {
      await new Promise(() => undefined); // never answers
      yield working;
    });
    const pending = t.delegate();
    await t.settle();
    t.report('link_down');
    await t.settle();
    await t.clock.advance(15 * 60_000 + 1);
    const r = await pending;
    expect(r.uncertain).toBe(true);
    expect((await t.step())?.a2a.delivery).toBe('uncertain');
    expect((await t.runNow()).status).toBe('paused');
  });

  it('pauses a run that has no call in flight, when its runner stays away', async () => {
    const t = await startedWith({ graceMs: 60_000 });
    t.report('link_down');
    await t.settle();
    expect((await t.runNow()).runner?.state).toBe('disconnected');
    await t.clock.advance(61_000);
    await t.settle();
    expect((await t.runNow()).status).toBe('paused');
  });

  it('refuses to resume until the runner is back, then settles the step from the agent and resumes', async () => {
    const t = await startedWith();
    t.h.p.gateway.queue('author', async function* () {
      yield working;
      await new Promise(() => undefined);
    });
    const pending = t.delegate();
    await t.settle();
    t.report('link_down');
    await t.settle();
    await t.clock.advance(15 * 60_000 + 1);
    await pending;

    await expect(t.h.engine.runs.resume(t.run.id, priya)).rejects.toMatchObject({
      code: 'runner_unavailable',
    });
    expect((await t.runNow()).status).toBe('paused');

    t.report('link_up');
    await t.settle();
    // Back, still paused, and the run says a person can resume now.
    expect(await t.runNow()).toMatchObject({
      status: 'paused',
      runner: { state: 'connected', pause: { options: ['resume'] } },
    });

    t.h.p.gateway.tasks.set('t1', {
      taskId: 't1',
      contextId: 'c1',
      state: 'completed',
      artifacts: [answer('done while away') as TaskSnapshot['artifacts'][number]],
    });
    const resumed = await t.h.engine.runs.resume(t.run.id, priya);
    expect(resumed.status).toBe('running');
    expect(resumed.runner).toBeUndefined();
    expect((await t.step())?.status).toBe('completed');
    expect(t.h.p.gateway.sent).toHaveLength(1);
  });

  it('resumes by itself when the organisation asks for it', async () => {
    const t = await startedWith({ graceMs: 60_000, autoResume: true });
    t.report('link_down');
    await t.settle();
    await t.clock.advance(61_000);
    await t.settle();
    expect((await t.runNow()).status).toBe('paused');
    t.report('link_up');
    await t.settle();
    expect((await t.runNow()).status).toBe('running');
  });

  it('gives a runner that takes unattended runs the longer wait', async () => {
    const h = setup();
    const clock = new ManualRunnerClock(undefined, h.p.clock);
    const registry = new RunnerRegistry({ clock });
    h.p.runners = registry;
    const s = registry.report({
      runnerId: RUNNER,
      orgId: h.engine.orgId,
      signal: 'link_down',
      unattended: true,
    });
    expect(s.graceMs).toBeGreaterThan(15 * 60_000);
  });
});

describe('what the event log says about runners', () => {
  it('records each change of a runner, for this organisation only', async () => {
    const t = await startedWith();
    t.report('link_down');
    t.report('link_up');
    t.registry.report({ runnerId: 'rnr_other', orgId: 'org_somebody_else', signal: 'link_down' });
    await t.settle();
    const log = (await t.h.p.events.read({})).filter((e) => e.type.startsWith('runner.'));
    expect(log.map((e) => e.type)).toEqual(['runner.disconnected', 'runner.connected']);
    expect(log[0]!.data).toMatchObject({
      runnerId: RUNNER,
      state: 'disconnected',
      graceMs: 900_000,
    });
  });
});

describe('leases of ended runs', () => {
  it('are released when a run of this organisation ends, whichever organisation it is', async () => {
    const t = await startedWith();
    await t.h.engine.runs.stop(t.run.id, priya);
    await t.settle();
    expect(t.ended).toEqual([t.run.id]);
  });
});

describe('an agent waiting for approval on the runner’s machine', () => {
  const consent = {
    runnerId: RUNNER,
    machine: 'Ana’s laptop',
    code: '7KQ-2PD',
    name: 'Reviewer',
    kind: 'agent' as const,
    digest: `sha256:${'a'.repeat(64)}`,
    asks: { backend: 'a2a-claude', mcpServers: [], tools: [], secrets: [] },
    since: '2026-12-16T09:00:00.000Z',
  };

  it('is recorded on the run while it waits and removed when it is answered', async () => {
    const t = await startedWith();
    await t.h.engine.runs.noteConsent(t.run.id, consent);
    expect((await t.runNow()).consent).toEqual(consent);
    await t.h.engine.runs.noteConsent(t.run.id, undefined);
    expect((await t.runNow()).consent).toBeUndefined();
  });
});
