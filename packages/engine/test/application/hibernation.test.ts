import type { Run } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import {
  HIBERNATE_JOB,
  SLOT_STATUSES,
  SnapshotError,
  createEngine,
  type AgentRef,
  type Engine,
  type GatewayEvent,
  type HibernationPolicy,
} from '../../src/index.js';
import { FakeRunSandboxes } from '../../src/testing/index.js';
import { priya, setup, types, type Harness } from './helpers.js';
import { HOUR, MIN, pending } from './trigger-helpers.js';

const author: AgentRef = {
  id: 'agt_author',
  url: 'http://agt_author.agents.krama.invalid',
  role: 'author',
  backend: 'a2a',
};
const ORCH = 'agt_orch';
const working: GatewayEvent = { kind: 'state', state: 'working', taskId: 't1', contextId: 'c1' };
const done: GatewayEvent = { kind: 'state', state: 'completed', taskId: 't1', contextId: 'c1' };
const answer = (text: string): GatewayEvent => ({
  kind: 'artifact',
  name: 'response',
  mediaType: 'text/plain',
  bytes: new TextEncoder().encode(text),
});
const FILES = { 'shared/notes.md': 'draft one', 'shared/src/app.ts': 'export {}' };

const engineOn = (h: Harness, policy: Partial<HibernationPolicy> = {}): Engine =>
  createEngine(
    h.p,
    { hibernation: { afterMs: 30 * MIN, ...policy } },
    {
      delivery: { sleep: async () => undefined },
      hibernation: { sleep: async () => undefined },
    },
  );

/** The timer loop of an engine, once: the jobs that are due, each handed to its handler. */
async function tickOn(h: Harness, e: Engine) {
  const jobs = await h.p.store.jobs.claimDue(h.p.clock.now(), 50, 60_000);
  for (const job of jobs) {
    await e.jobHandlers()[job.kind]!(job);
    await h.p.store.jobs.complete(job.id);
  }
  return jobs;
}

/**
 * A hosted run that did one step and now waits for a person: an orchestrator and an author in a sandbox with files in
 * it. `restorable` says whether the author's backend continues a conversation in a new process.
 */
async function waiting(
  o: { policy?: Partial<HibernationPolicy>; restorable?: boolean; start?: boolean } = {},
) {
  const h = setup();
  const boxes = new FakeRunSandboxes(h.p.agents);
  h.p.sandboxes = boxes;
  const engine = engineOn(h, o.policy);
  if (o.start !== false) engine.hibernation.start();
  const run = await engine.runs.create(
    { packId: 'pack_demo', input: { text: 'x' }, budget: { max: 10 } },
    priya,
  );
  await engine.runs.plan(run.id);
  h.p.agents.place(author, 'rnr_h_1', run.id);
  h.p.agents.place({ id: ORCH, role: 'orchestrator', backend: 'a2a' }, 'rnr_h_1', run.id);
  h.p.gateway.queue('author', [working, answer('draft one'), done]);
  await engine.steps.delegate({
    runId: run.id,
    phaseId: 'draft',
    agent: author,
    text: 'write the draft',
    key: 'draft-1',
  });
  boxes.give(run.id, {
    agents: [
      { id: ORCH, role: 'orchestrator', definitionId: 'orchestrator' },
      { id: author.id, role: 'author', definitionId: 'author', restorable: o.restorable ?? true },
    ],
    files: FILES,
  });
  h.p.executor.conversations.set(run.id, { agentId: ORCH, contextId: 'ctx_orch' });
  const decision = await engine.decisions.request({
    decision: {
      id: h.p.ids.next('dec'),
      kind: 'input',
      runId: run.id,
      title: 'Which title?',
      question: 'Pick one',
      createdAt: h.p.clock.now().toISOString(),
      links: {},
      options: [{ id: 'answer', label: 'Answer', style: 'primary' }],
    } as never,
  });
  await engine.hibernation.settled();
  const runNow = async (): Promise<Run> => (await h.p.store.runs.get(run.id))!.value.run;
  const book = async () => (await h.p.store.runs.get(run.id))!.value.hibernation;
  const hibernate = async () => {
    h.p.clock.advance(31 * MIN);
    await tickOn(h, engine);
  };
  const answerIt = (e: Engine = engine) =>
    e.decisions.resolve(decision.id, { optionId: 'answer', input: 'The first' }, priya);
  const jobs = () => pending(h, `run:${run.id}`, HIBERNATE_JOB);
  return { h, boxes, engine, run, decision, runNow, book, hibernate, answerIt, jobs };
}

/** Waits until the sandboxes were asked for `op` (the engine is then inside that step). */
async function reached(boxes: FakeRunSandboxes, op: string): Promise<void> {
  for (let i = 0; i < 500 && !boxes.calls.some((c) => c.startsWith(op)); i++)
    await new Promise((r) => setTimeout(r, 1));
  expect(boxes.calls.some((c) => c.startsWith(op))).toBe(true);
  await new Promise((r) => setTimeout(r, 2));
}

describe('a run that waits long enough is hibernated', () => {
  it('gets a job for when it has waited the threshold, and is left alone until then', async () => {
    const { h, boxes, engine, runNow, jobs } = await waiting();
    expect((await runNow()).status).toBe('awaiting_decision');
    const due = await jobs();
    expect(due).toHaveLength(1);
    expect(Date.parse(due[0]!.dueAt) - Date.parse((await runNow()).updatedAt)).toBe(30 * MIN);

    h.p.clock.advance(29 * MIN);
    expect(await tickOn(h, engine)).toHaveLength(0);
    expect((await runNow()).hibernation).toBeUndefined();
    expect(boxes.calls).toEqual([]);
  });

  it('saves the run, lets the sandbox go, and keeps the run waiting as it was', async () => {
    const { h, boxes, run, runNow, book, hibernate } = await waiting();
    const before = await runNow();
    await hibernate();

    const after = await runNow();
    expect(after.status).toBe('awaiting_decision');
    expect(after.pendingDecisions).toBe(before.pendingDecisions);
    // The run itself did not change: when it began to wait is still what its record says.
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.hibernation).toMatchObject({
      state: 'hibernated',
      waitingSince: before.updatedAt,
      mode: 'resume',
      agents: [
        { id: ORCH, role: 'orchestrator', session: 'resume' },
        { id: author.id, role: 'author', session: 'resume' },
      ],
      sandbox: { runnerId: 'rnr_h_1', provisioner: 'docker' },
      snapshot: { files: 2, encrypted: false, location: `memory://snapshots/${run.id}` },
    });
    expect((await book())?.phase).toBeUndefined();
    // Stopped, saved, released: in that order, each once.
    expect(boxes.calls).toEqual([`quiesce:${run.id}`, `snapshot:${run.id}`, `release:${run.id}`]);
    expect(boxes.live.has(run.id)).toBe(false);
    expect(h.p.agents.ref(author.id)).toBeUndefined();
    expect(await types(h.p, run.id)).toEqual(
      expect.arrayContaining(['run.hibernating', 'run.hibernated']),
    );
    const audit = (await h.p.store.audit.list()).items.map((a) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['run.hibernate', 'run.hibernated']));
  });

  it('gives back its sandbox and keeps its place among the open runs of the organisation', async () => {
    const { h, hibernate } = await waiting();
    const open = await h.p.store.runs.count(SLOT_STATUSES);
    await hibernate();
    expect(await h.p.store.runs.count(SLOT_STATUSES)).toBe(open);
  });

  it('does nothing where no sandboxes are made, or the organisation turned it off', async () => {
    const off = await waiting({ policy: { enabled: false } });
    expect(await off.jobs()).toHaveLength(0);
    expect(await off.engine.hibernation.consider(off.run.id)).toEqual({
      action: 'keep',
      reason: 'disabled',
    });

    const h = setup();
    const engine = engineOn(h);
    engine.hibernation.start();
    const run = await engine.runs.create({ packId: 'pack_demo', input: { text: 'x' } }, priya);
    await engine.runs.plan(run.id);
    await engine.runs.pause(run.id, priya);
    await engine.hibernation.settled();
    expect(await pending(h, `run:${run.id}`, HIBERNATE_JOB)).toHaveLength(0);
    await engine.hibernation.ensureAwake(run.id);
  });

  it('a sleeping run is hibernated too, and its sleep is still measured from when it began', async () => {
    const h = setup();
    const boxes = new FakeRunSandboxes(h.p.agents);
    h.p.sandboxes = boxes;
    const engine = engineOn(h);
    engine.hibernation.start();
    const run = await engine.runs.create({ packId: 'pack_demo', input: { text: 'x' } }, priya);
    await engine.runs.plan(run.id);
    boxes.give(run.id, { files: FILES });
    const until = new Date(h.p.clock.now().getTime() + 6 * HOUR).toISOString();
    await engine.runs.sleep(run.id, { until, note: 'check the build' }, priya);
    await engine.hibernation.settled();

    h.p.clock.advance(31 * MIN);
    await tickOn(h, engine);
    expect((await h.p.store.runs.get(run.id))!.value.run).toMatchObject({
      status: 'waiting',
      hibernation: { state: 'hibernated' },
    });

    h.p.clock.set(until);
    await tickOn(h, engine);
    const woken = (await h.p.events.read({ topics: [`run:${run.id}`] })).find(
      (e) => e.type === 'run.woken',
    )!;
    expect(woken.data).toMatchObject({ sleptMs: 6 * HOUR, note: 'check the build' });
    await engine.hibernation.ensureAwake(run.id);
    expect(boxes.filesOf(run.id)).toEqual(FILES);
  });
});

describe('nothing of a run is in flight when it is hibernated', () => {
  it('waits while the orchestrator is in a turn, and stops no agent', async () => {
    const { h, boxes, engine, run, runNow } = await waiting();
    h.p.executor.turns.add(run.id);
    h.p.clock.advance(31 * MIN);
    expect(await engine.hibernation.consider(run.id)).toMatchObject({
      action: 'wait',
      reason: 'turn_in_flight',
    });
    expect(boxes.calls).toEqual([]);
    expect((await runNow()).hibernation).toBeUndefined();
    expect(h.p.agents.ref(author.id)).toBeDefined();
  });

  it('gives way to a turn that starts in the same moment, before anything was touched', async () => {
    const { h, boxes, engine, run, runNow, book } = await waiting();
    // No turn when the facts are read; one by the time the record is written.
    let asked = 0;
    h.p.executor.turnInFlight = () => ++asked > 1;
    h.p.clock.advance(31 * MIN);
    expect(await engine.hibernation.consider(run.id)).toMatchObject({
      action: 'wait',
      reason: 'retry_later',
    });
    expect(boxes.calls.filter((c) => !c.startsWith('discard'))).toEqual([]);
    expect((await runNow()).hibernation).toBeUndefined();
    expect(h.p.agents.ref(author.id)).toBeDefined();
    // Giving way is noted, so the next look is later, and is not counted as a failure.
    expect((await book())?.lastAttempt).toMatchObject({ reason: 'turn_in_flight', failures: 0 });
    expect(await types(h.p, run.id)).toContain('run.hibernating');
  });

  it('waits while a step is open', async () => {
    const { h, boxes, engine, run } = await waiting();
    const steps = await h.p.store.steps.listByRun(run.id);
    const cur = await h.p.store.steps.get(steps[0]!.id);
    await h.p.store.steps.put({ ...steps[0]!, status: 'input_required' }, cur?.version);
    h.p.clock.advance(31 * MIN);
    expect(await engine.hibernation.consider(run.id)).toMatchObject({
      action: 'wait',
      reason: 'step_in_flight',
    });
    expect(boxes.calls).toEqual([]);
  });
});

describe('never resend (ADR-0030) across a hibernation', () => {
  const redo = (engine: Engine, runId: string) =>
    engine.steps.delegate({
      runId,
      phaseId: 'draft',
      agent: author,
      text: 'write the draft',
      key: 'draft-1',
    });
  const makeUncertain = async (h: Harness, runId: string) => {
    const [step] = await h.p.store.steps.listByRun(runId);
    const cur = await h.p.store.steps.get(step!.id);
    await h.p.store.steps.put(
      { ...step!, status: 'failed', a2a: { ...step!.a2a, delivery: 'uncertain' } },
      cur?.version,
    );
  };

  it('sends nothing while a run is saved and put back, and a step done before is not done again', async () => {
    const { h, boxes, engine, run, hibernate, answerIt } = await waiting();
    const sent = h.p.gateway.sent.length;
    expect(sent).toBe(1);
    await hibernate();
    await answerIt();
    await engine.hibernation.ensureAwake(run.id);
    expect(h.p.gateway.sent).toHaveLength(sent);
    expect(h.p.gateway.canceled).toEqual([]);

    // The orchestrator asks for the same step again once it is back: the answer on record is given, nothing is sent.
    h.p.agents.place(author, boxes.live.get(run.id)!.runnerId, run.id);
    expect(await redo(engine, run.id)).toMatchObject({
      cached: true,
      status: 'completed',
      answer: 'draft one',
    });
    expect(h.p.gateway.sent).toHaveLength(sent);
  });

  it('does not stop an agent that may be working on a message whose delivery is unknown', async () => {
    const { h, boxes, engine, run, runNow } = await waiting();
    await makeUncertain(h, run.id);
    h.p.clock.advance(31 * MIN);
    expect(await engine.hibernation.consider(run.id)).toMatchObject({
      action: 'wait',
      reason: 'uncertain_step',
    });
    expect(boxes.calls).toEqual([]);
    expect(h.p.agents.ref(author.id)).toBeDefined();
    expect((await runNow()).hibernation).toBeUndefined();
  });

  it('an uncertain step stays uncertain after a hibernation: reported again, never sent again', async () => {
    const { h, boxes, engine, run, answerIt } = await waiting();
    await makeUncertain(h, run.id);
    // Its agent has since stopped, so nothing can be lost by letting the sandbox go.
    const box = boxes.live.get(run.id)!;
    box.agents = box.agents.filter((a) => a.id !== author.id);
    h.p.clock.advance(31 * MIN);
    expect((await engine.hibernation.consider(run.id)).action).toBe('hibernate');
    await answerIt();
    await engine.hibernation.ensureAwake(run.id);

    const sent = h.p.gateway.sent.length;
    expect(await redo(engine, run.id)).toMatchObject({ uncertain: true, cached: true });
    expect(h.p.gateway.sent).toHaveLength(sent);
  });
});

describe('the run is put back when it carries on', () => {
  it('restores the files into a new sandbox when the person answers, and throws the snapshot away', async () => {
    const { h, boxes, engine, run, runNow, hibernate, answerIt } = await waiting();
    await hibernate();
    expect(boxes.storage.has(run.id)).toBe(true);
    await answerIt();
    // The answer moved the run on; its sandbox comes back at the gate, before anything of it is started.
    expect((await runNow()).status).toBe('running');
    expect((await runNow()).hibernation?.state).toBe('hibernated');
    await engine.hibernation.ensureAwake(run.id);

    expect((await runNow()).hibernation).toBeUndefined();
    expect(boxes.filesOf(run.id)).toEqual(FILES);
    expect(boxes.live.get(run.id)!.runnerId).not.toBe('rnr_h_1');
    expect(boxes.storage.has(run.id)).toBe(false);
    expect(boxes.calls.slice(3)).toEqual([
      `acquire:${run.id}`,
      `restore:${run.id}`,
      `discard:${run.id}`,
    ]);
    expect(await types(h.p, run.id)).toEqual(
      expect.arrayContaining(['run.restoring', 'run.restored']),
    );
  });

  it('is not started without its files on a server that no longer makes sandboxes', async () => {
    const { h, engine, run, runNow, hibernate, answerIt } = await waiting();
    await hibernate();
    await answerIt();
    delete h.p.sandboxes;
    await expect(engine.hibernation.ensureAwake(run.id)).rejects.toThrow(
      /paused to save resources and this server has no sandboxes/,
    );
    expect((await runNow()).hibernation?.state).toBe('hibernated');
  });

  it('costs one read for a run that was never hibernated', async () => {
    const { boxes, engine, run } = await waiting();
    await engine.hibernation.ensureAwake(run.id);
    expect(boxes.calls).toEqual([]);
  });

  it('puts a run back once, however many ask at the same time, and asking again is nothing', async () => {
    const { boxes, engine, run, hibernate, answerIt } = await waiting();
    await hibernate();
    await answerIt();
    await Promise.all([1, 2, 3].map(() => engine.hibernation.ensureAwake(run.id)));
    await engine.hibernation.ensureAwake(run.id);
    expect(boxes.calls.filter((c) => c.startsWith('restore'))).toHaveLength(1);
    expect(boxes.calls.filter((c) => c.startsWith('acquire'))).toHaveLength(1);
  });

  it('gives each agent its instance id back, and says whose conversation continues', async () => {
    const { engine, run, hibernate, answerIt } = await waiting();
    await hibernate();
    await answerIt();
    await engine.hibernation.ensureAwake(run.id);
    const hib = engine.hibernation;
    const anAuthor = { definitionId: 'author', role: 'author' };
    expect(await hib.claimInstance(run.id, anAuthor)).toBe(author.id);
    // Each is taken once: a second agent of the same kind starts under a new id.
    expect(await hib.claimInstance(run.id, anAuthor)).toBeUndefined();
    expect(
      await hib.claimInstance(run.id, { definitionId: 'orchestrator', role: 'orchestrator' }),
    ).toBe(ORCH);
    // The orchestrator's context came from the executor, the author's from its last step.
    expect(await hib.sessionOf(run.id, ORCH)).toMatchObject({
      session: 'resume',
      contextId: 'ctx_orch',
    });
    expect(await hib.sessionOf(run.id, author.id)).toMatchObject({
      session: 'resume',
      contextId: 'c1',
    });
    expect(await hib.takeResumeNote(run.id)).toMatchObject({ restarted: [] });
    expect(await hib.takeResumeNote(run.id)).toBeUndefined();
  });

  it('tries again when no sandbox can be had for a moment', async () => {
    const { boxes, engine, run, runNow, hibernate, answerIt } = await waiting();
    await hibernate();
    await answerIt();
    boxes.fail('acquire', new SnapshotError('unavailable', 'The cluster is full'));
    await engine.hibernation.ensureAwake(run.id);
    expect((await runNow()).hibernation).toBeUndefined();
    expect(boxes.filesOf(run.id)).toEqual(FILES);
    expect(boxes.calls.filter((c) => c.startsWith('acquire'))).toHaveLength(2);
  });

  it('gives up after three tries, keeps the snapshot and says why, and is put back at the next ask', async () => {
    const { boxes, engine, run, runNow, hibernate, answerIt } = await waiting();
    await hibernate();
    await answerIt();
    for (let i = 0; i < 3; i++)
      boxes.fail('acquire', new SnapshotError('unavailable', 'The cluster is full'));
    await expect(engine.hibernation.ensureAwake(run.id)).rejects.toThrow(
      /paused to save resources and could not be brought back: The cluster is full/,
    );
    expect((await runNow()).hibernation).toMatchObject({
      state: 'restoring',
      attempts: 3,
      error: 'The cluster is full',
    });
    expect(boxes.storage.has(run.id)).toBe(true);

    await engine.hibernation.ensureAwake(run.id);
    expect((await runNow()).hibernation).toBeUndefined();
    expect(boxes.filesOf(run.id)).toEqual(FILES);
  });

  it('never starts a run with an empty workspace when its snapshot is no good', async () => {
    const { boxes, engine, run, runNow, hibernate, answerIt } = await waiting();
    await hibernate();
    await answerIt();
    boxes.fail('restore', new SnapshotError('failed', 'A part does not match its hash'));
    await expect(engine.hibernation.ensureAwake(run.id)).rejects.toMatchObject({ code: 'failed' });
    expect((await runNow()).hibernation).toMatchObject({ state: 'restoring' });
    expect(boxes.calls.filter((c) => c.startsWith('restore'))).toHaveLength(1);
  });

  it('throws the snapshot away when the run is stopped while it is hibernated', async () => {
    const { boxes, engine, run, runNow, book, hibernate } = await waiting();
    await hibernate();
    await engine.runs.stop(run.id, priya);
    await engine.hibernation.settled();
    expect((await runNow()).status).toBe('stopped');
    expect((await runNow()).hibernation).toBeUndefined();
    expect(await book()).toBeUndefined();
    expect(boxes.storage.has(run.id)).toBe(false);
    expect(boxes.calls.filter((c) => c.startsWith('acquire'))).toEqual([]);
  });
});

describe('a backend that cannot resume in a new process', () => {
  it('keeps its sandbox by default', async () => {
    const { h, boxes, engine, run, runNow } = await waiting({ restorable: false });
    h.p.clock.advance(31 * MIN);
    expect(await engine.hibernation.consider(run.id)).toEqual({
      action: 'keep',
      reason: 'backend_not_resumable',
    });
    expect(boxes.calls).toEqual([]);
    expect((await runNow()).hibernation).toBeUndefined();
  });

  it('is hibernated when the organisation chose restart, and its agent is told it starts afresh', async () => {
    const { engine, run, runNow, hibernate, answerIt } = await waiting({
      restorable: false,
      policy: { nonResumable: 'restart' },
    });
    await hibernate();
    expect((await runNow()).hibernation).toMatchObject({
      state: 'hibernated',
      mode: 'restart',
      agents: [
        { id: ORCH, session: 'resume' },
        { id: author.id, session: 'restart' },
      ],
    });
    await answerIt();
    await engine.hibernation.ensureAwake(run.id);
    const hib = engine.hibernation;
    // It comes back under its own id (its files are its own), and is known to remember nothing.
    expect(await hib.claimInstance(run.id, { definitionId: 'author', role: 'author' })).toBe(
      author.id,
    );
    expect(await hib.sessionOf(run.id, author.id)).toMatchObject({ session: 'restart' });
    expect(await hib.takeResumeNote(run.id)).toMatchObject({
      restarted: [{ id: author.id, role: 'author' }],
    });
  });

  it('a restarted agent is not spoken to in a conversation it no longer has: a new one starts, with what it finished', async () => {
    const { h, boxes, engine, run, hibernate, answerIt } = await waiting({
      restorable: false,
      policy: { nonResumable: 'restart' },
    });
    await hibernate();
    await answerIt();
    await engine.hibernation.ensureAwake(run.id);
    h.p.agents.place(author, boxes.live.get(run.id)!.runnerId, run.id);
    h.p.gateway.queue('author', [working, answer('draft two'), done]);
    // The orchestrator carries on the conversation it had with the author before the run was hibernated.
    const r = await engine.steps.delegate({
      runId: run.id,
      phaseId: 'draft',
      agent: author,
      text: 'now shorten it',
      contextId: 'c1',
    });
    const sent = h.p.gateway.sent.at(-1)!;
    expect(sent.contextId).toBeUndefined();
    expect(sent.text).toContain(
      'You were started afresh while this run was paused to save resources',
    );
    expect(sent.text).toContain('- write the draft');
    expect(sent.text.endsWith('now shorten it')).toBe(true);
    expect(r.step.a2a.resumed).toBe(false);
    // A conversation that began after it came back is its own.
    h.p.gateway.queue('author', [working, answer('draft three'), done]);
    await engine.steps.delegate({
      runId: run.id,
      phaseId: 'draft',
      agent: author,
      text: 'and again',
      contextId: 'c_new',
    });
    expect(h.p.gateway.sent.at(-1)).toMatchObject({ contextId: 'c_new', text: 'and again' });
  });

  it('an agent whose backend resumes keeps its conversation: the context is sent as it was', async () => {
    const { h, boxes, engine, run, hibernate, answerIt } = await waiting();
    await hibernate();
    await answerIt();
    await engine.hibernation.ensureAwake(run.id);
    h.p.agents.place(author, boxes.live.get(run.id)!.runnerId, run.id);
    h.p.gateway.queue('author', [working, answer('draft two'), done]);
    await engine.steps.delegate({
      runId: run.id,
      phaseId: 'draft',
      agent: author,
      text: 'now shorten it',
      contextId: 'c1',
    });
    expect(h.p.gateway.sent.at(-1)).toMatchObject({ contextId: 'c1', text: 'now shorten it' });
  });

  it('an organisation may choose differently from the deployment', () => {
    const h = setup();
    const mine = { [h.p.orgId]: { nonResumable: 'restart' as const } };
    expect(
      createEngine(h.p, { hibernation: { afterMs: 10 * MIN, orgs: mine } }).hibernation.policy,
    ).toMatchObject({ afterMs: 10 * MIN, nonResumable: 'restart' });
    const other = { org_other: { enabled: false } };
    expect(createEngine(h.p, { hibernation: { orgs: other } }).hibernation.policy).toMatchObject({
      enabled: true,
      nonResumable: 'keep',
    });
  });
});

describe('an attempt that fails leaves the run as it was', () => {
  it('gives up when the snapshot cannot be taken, throws away what was written, and tries again later', async () => {
    const { h, boxes, engine, run, runNow, book, jobs } = await waiting();
    boxes.fail('snapshot', new SnapshotError('unavailable', 'The runner did not answer'));
    h.p.clock.advance(31 * MIN);
    await tickOn(h, engine);
    expect((await runNow()).hibernation).toBeUndefined();
    expect((await runNow()).status).toBe('awaiting_decision');
    expect(boxes.live.has(run.id)).toBe(true);
    expect(boxes.storage.has(run.id)).toBe(false);
    expect(await book()).toMatchObject({
      lastAttempt: { reason: 'The runner did not answer', failures: 1 },
    });
    // The agents that were stopped for it come back under their ids when the run carries on.
    expect((await book())?.carried?.map((a) => a.id)).toEqual([ORCH, author.id]);

    // The next try is a job, one retry period later.
    const next = await jobs();
    expect(next.map((j) => Date.parse(j.dueAt))).toContain(h.p.clock.now().getTime() + 30 * MIN);
    h.p.clock.advance(31 * MIN);
    await tickOn(h, engine);
    expect((await runNow()).hibernation?.state).toBe('hibernated');
  });

  it('keeps the sandbox of a run that is too large to save', async () => {
    const { h, boxes, engine, run, runNow, book } = await waiting({
      policy: { maxSnapshotBytes: 8 },
    });
    h.p.clock.advance(31 * MIN);
    await engine.hibernation.consider(run.id);
    expect((await runNow()).hibernation).toBeUndefined();
    expect(boxes.live.has(run.id)).toBe(true);
    expect((await book())?.lastAttempt?.reason).toMatch(/larger than the limit/);
  });

  it('stops trying after three attempts in one wait', async () => {
    const { h, boxes, engine, run } = await waiting();
    for (let i = 0; i < 3; i++) {
      boxes.fail('snapshot');
      h.p.clock.advance(31 * MIN);
      await engine.hibernation.consider(run.id);
    }
    h.p.clock.advance(31 * MIN);
    expect(await engine.hibernation.consider(run.id)).toEqual({
      action: 'keep',
      reason: 'attempts_exhausted',
    });
    expect(boxes.calls.filter((c) => c.startsWith('snapshot'))).toHaveLength(3);
  });
});

describe('an attempt that somebody else ended touches nothing more', () => {
  it('does not let the sandbox go when its record was given up while it was saving', async () => {
    const w = await waiting();
    const carryOn = w.boxes.holdAfter('snapshot');
    w.h.p.clock.advance(31 * MIN);
    const attempt = w.engine.hibernation.consider(w.run.id);
    await reached(w.boxes, 'snapshot');
    // Another server over the same store gives the attempt up, as it would for a run it finds part-way.
    const cur = (await w.h.p.store.runs.get(w.run.id))!;
    const rec = structuredClone(cur.value);
    delete rec.run.hibernation;
    delete rec.hibernation;
    await w.h.p.store.runs.put(rec, cur.version);
    // The first attempt comes back to a record that is no longer its own.
    carryOn();
    expect(await attempt).toMatchObject({ action: 'wait' });
    expect(w.boxes.calls.filter((c) => c.startsWith('release'))).toEqual([]);
    expect(w.boxes.live.has(w.run.id)).toBe(true);
    expect((await w.runNow()).hibernation).toBeUndefined();
  });
});

describe('the work on a run goes through one queue', () => {
  it('a queue that refuses a run (another server owns it) leaves the run untouched', async () => {
    const w = await waiting();
    const asked: string[] = [];
    const elsewhere = createEngine(
      w.h.p,
      { hibernation: { afterMs: 30 * MIN } },
      {
        hibernation: {
          queue: {
            run: async (runId) => {
              asked.push(runId);
              throw new Error('This run is driven by another server');
            },
            idle: async () => undefined,
          },
        },
      },
    );
    w.h.p.clock.advance(31 * MIN);
    await expect(elsewhere.hibernation.consider(w.run.id)).rejects.toThrow(/another server/);
    expect(asked).toEqual([w.run.id]);
    expect(w.boxes.calls).toEqual([]);
    expect((await w.runNow()).hibernation).toBeUndefined();
    // The server that owns it carries on as usual.
    expect((await w.engine.hibernation.consider(w.run.id)).action).toBe('hibernate');
  });
});

describe('a server that stops in the middle', () => {
  /** The first server stops inside `op`; a second one starts over the same store, with every sandbox gone. */
  async function stoppedIn(
    op: 'quiesce' | 'snapshot' | 'release',
    when: 'before' | 'after' = 'before',
  ) {
    const w = await waiting();
    w.boxes.hang(op, when);
    w.h.p.clock.advance(31 * MIN);
    void w.engine.hibernation.consider(w.run.id);
    await reached(w.boxes, op);
    w.engine.hibernation.stop();
    w.boxes.loseAll();
    return { ...w, second: engineOn(w.h) };
  }

  it('before its agents were stopped: the run carries on as it was', async () => {
    const { second, run, runNow, book, boxes } = await stoppedIn('quiesce');
    expect((await runNow()).hibernation?.state).toBe('hibernating');
    expect((await book())?.phase).toBe('begun');
    expect(await second.hibernation.recover()).toMatchObject({ abandoned: [run.id], finished: [] });
    expect((await runNow()).hibernation).toBeUndefined();
    expect((await runNow()).status).toBe('awaiting_decision');
    expect(boxes.storage.has(run.id)).toBe(false);
  });

  it('while it was being saved: what was written is not trusted and goes', async () => {
    const w = await waiting();
    w.boxes.hang('snapshot', 'after');
    w.h.p.clock.advance(31 * MIN);
    void w.engine.hibernation.consider(w.run.id);
    await reached(w.boxes, 'snapshot');
    expect((await w.book())?.phase).toBe('quiesced');
    expect(w.boxes.storage.has(w.run.id)).toBe(true);
    // The sandboxes go with the server; what it wrote to storage stays.
    w.boxes.loseAll();
    await engineOn(w.h).hibernation.recover();
    expect((await w.runNow()).hibernation).toBeUndefined();
    expect(w.boxes.storage.has(w.run.id)).toBe(false);
  });

  it('after everything was saved: it is recorded as hibernated, and put back whole', async () => {
    const { second, run, runNow, book, boxes, answerIt } = await stoppedIn('release');
    expect((await book())?.phase).toBe('captured');
    expect(await second.hibernation.recover()).toMatchObject({ finished: [run.id], abandoned: [] });
    expect((await runNow()).hibernation?.state).toBe('hibernated');
    await answerIt(second);
    await second.hibernation.ensureAwake(run.id);
    expect(boxes.filesOf(run.id)).toEqual(FILES);
    expect((await runNow()).hibernation).toBeUndefined();
  });

  it('recovering twice changes nothing more', async () => {
    const { second, runNow } = await stoppedIn('release');
    await second.hibernation.recover();
    const once = await runNow();
    expect(await second.hibernation.recover()).toMatchObject({ finished: [], abandoned: [] });
    expect(await runNow()).toEqual(once);
  });

  for (const op of ['acquire', 'restore'] as const)
    it(`while it was put back (${op}): the restore is started again and ends the same`, async () => {
      const w = await waiting();
      await w.hibernate();
      await w.answerIt();
      w.boxes.hang(op, op === 'restore' ? 'after' : 'before');
      void w.engine.hibernation.ensureAwake(w.run.id).catch(() => undefined);
      await reached(w.boxes, op);
      expect((await w.runNow()).hibernation?.state).toBe('restoring');
      w.boxes.loseAll();
      const second = engineOn(w.h);
      await second.hibernation.recover();
      // Left for the moment the run is started again, which is the gate.
      expect((await w.runNow()).hibernation?.state).toBe('restoring');
      expect(w.boxes.storage.has(w.run.id)).toBe(true);
      await second.hibernation.ensureAwake(w.run.id);
      expect((await w.runNow()).hibernation).toBeUndefined();
      expect(w.boxes.filesOf(w.run.id)).toEqual(FILES);
    });

  it('after it was put back, before the snapshot was thrown away: the leftover is removed at start', async () => {
    const w = await waiting();
    await w.hibernate();
    await w.answerIt();
    w.boxes.hang('discard');
    void w.engine.hibernation.ensureAwake(w.run.id);
    await reached(w.boxes, 'discard');
    expect((await w.runNow()).hibernation).toBeUndefined();
    expect(w.boxes.storage.has(w.run.id)).toBe(true);
    w.boxes.unhang();
    expect(await engineOn(w.h).hibernation.recover()).toMatchObject({ discarded: [w.run.id] });
    expect(w.boxes.storage.has(w.run.id)).toBe(false);
    expect(w.boxes.filesOf(w.run.id)).toEqual(FILES);
  });

  it('a hibernated run whose answer comes after a restart is put back when it is next started', async () => {
    const w = await waiting();
    await w.hibernate();
    w.engine.hibernation.stop();
    w.boxes.loseAll();
    const second = engineOn(w.h);
    await second.hibernation.recover();
    expect((await w.runNow()).hibernation?.state).toBe('hibernated');
    await w.answerIt(second);
    await second.hibernation.ensureAwake(w.run.id);
    expect(w.boxes.filesOf(w.run.id)).toEqual(FILES);
  });

  it('gives every waiting run its job again', async () => {
    const w = await waiting({ start: false });
    expect(await w.jobs()).toHaveLength(0);
    expect((await w.engine.hibernation.recover()).armed).toBe(1);
    expect(await w.jobs()).toHaveLength(1);
  });
});

describe('a snapshot counts against the organisation’s storage while it is kept (#124)', () => {
  const STORAGE = 'storage.bytes';

  it('is counted when it is stored and uncounted when the run is put back', async () => {
    const { h, run, runNow, book, hibernate, answerIt, engine } = await waiting();
    await h.p.store.quotas.put({ storageBytes: 10_000_000 }, h.p.clock.now().toISOString());
    const before = await h.p.store.counters.get(STORAGE);
    await hibernate();
    const kept = (await runNow()).hibernation?.snapshot?.bytes ?? 0;
    expect(kept).toBeGreaterThan(0);
    expect((await book())?.storedBytes).toBe(kept);
    expect(await h.p.store.counters.get(STORAGE)).toBe(before + kept);
    expect((await engine.quotas.usage(0)).storageCovers).toContain('snapshots');

    await answerIt();
    await engine.hibernation.ensureAwake(run.id);
    expect((await runNow()).hibernation).toBeUndefined();
    expect((await book())?.storedBytes).toBeUndefined();
    expect(await h.p.store.counters.get(STORAGE)).toBe(before);
  });

  it('is not taken when the organisation’s storage is full: the run stays as it is', async () => {
    const { h, boxes, runNow, book, hibernate } = await waiting();
    await h.p.store.quotas.put({ storageBytes: 1 }, h.p.clock.now().toISOString());
    await h.p.store.counters.add(STORAGE, 1);
    await hibernate();
    expect((await runNow()).hibernation).toBeUndefined();
    expect(boxes.calls.some((c) => c.startsWith('snapshot:'))).toBe(false);
    expect((await book())?.lastAttempt).toMatchObject({ reason: 'storage_full', failures: 0 });
    expect(await h.p.store.counters.get(STORAGE)).toBe(1);
  });
});
