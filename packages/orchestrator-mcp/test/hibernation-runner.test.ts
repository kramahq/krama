import { SnapshotError } from '@kramahq/engine';
import { FakeRunSandboxes } from '@kramahq/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { hibernationMessage } from '../src/index.js';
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

const live: System[] = [];
afterEach(async () => {
  await Promise.allSettled(live.splice(0).map((s) => s.stop()));
});

const MIN = 60_000;
const FILES = { 'shared/notes.md': 'draft one' };
const orchestratorSends = (s: System) =>
  s.p.gateway.sent.filter((x) => x.agent.role === 'orchestrator');

/**
 * A run whose orchestrator asked a person a question and ended its turn, in a sandbox with files in it. `restorable`
 * says whether the orchestrator's backend continues a conversation in a new process.
 */
async function asked(o: { restorable?: boolean; nonResumable?: 'keep' | 'restart' } = {}) {
  const s = await system(undefined, {
    hibernation: { afterMs: MIN, ...(o.nonResumable ? { nonResumable: o.nonResumable } : {}) },
  });
  live.push(s);
  const boxes = new FakeRunSandboxes(s.p.agents);
  s.p.sandboxes = boxes;
  // What the server's agent runtime does: an agent started for a hibernated run takes the id of the one it replaces.
  const spawn = s.p.agents.spawn.bind(s.p.agents);
  s.p.agents.spawn = async (spec) => {
    const runId = spec.assignment?.runId;
    const carried =
      runId && !spec.instanceId
        ? await s.engine.hibernation.claimInstance(runId, {
            definitionId: spec.definition.id,
            role: spec.definition.role,
          })
        : undefined;
    return spawn(carried ? { ...spec, instanceId: carried } : spec);
  };
  const runId = await newRun(s);
  s.p.gateway.queue(
    'orchestrator',
    playOrchestrator(s, async (c) => {
      // A turn is in flight while the orchestrator works: the run is not hibernated under it.
      expect(s.runner.turnInFlight(runId)).toBe(true);
      const res = await call(c, 'request_decision', {
        kind: 'input',
        title: 'Which title?',
        question: 'Pick one',
        options: [
          {
            id: 'answer',
            label: 'Answer',
            effect: 'answer',
            input: { required: true, label: 'Title', kind: 'text' },
          },
        ],
      });
      expect(res.ok).toBe(true);
    }),
  );
  await s.runner.start(runId);
  await until(async () => (await statusOf(s, runId)) === 'awaiting_decision');
  await until(() => !s.runner.turnInFlight(runId));
  const orchestrator = s.p.agents.list().find((a) => a.role === 'orchestrator')!;
  boxes.give(runId, {
    agents: [
      {
        id: orchestrator.id,
        role: 'orchestrator',
        definitionId: orchestrator.definitionId,
        restorable: o.restorable ?? true,
      },
    ],
    files: FILES,
  });
  const hibernate = async () => {
    s.p.clock.advance(2 * MIN);
    return s.engine.hibernation.consider(runId);
  };
  const answer = async () => {
    const { items } = await s.p.store.decisions.list({ runId, status: ['pending'] });
    await s.engine.decisions.resolve(
      items[0]!.value.decision.id,
      { optionId: 'answer', input: 'The first one' },
      user,
    );
  };
  const hibernation = async () => (await s.p.store.runs.get(runId))!.value.run.hibernation;
  return { s, boxes, runId, orchestrator, hibernate, answer, hibernation };
}

describe('the orchestrator of a hibernated run', () => {
  it('is back in its sandbox, under its own id and in the same conversation, before it hears the answer', async () => {
    const { s, boxes, runId, orchestrator, hibernate, answer, hibernation } = await asked();
    expect((await hibernate()).action).toBe('hibernate');
    expect((await hibernation())?.state).toBe('hibernated');
    expect(s.p.agents.ref(orchestrator.id)).toBeUndefined();
    expect(s.runner.conversation(runId)).toEqual({
      agentId: orchestrator.id,
      contextId: 'orch_ctx',
    });

    let seen: { files?: Record<string, string>; hibernated?: boolean } = {};
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(
        s,
        async () => {
          seen = {
            files: boxes.filesOf(runId),
            hibernated: (await hibernation()) !== undefined,
          };
        },
        { state: 'input_required', text: 'Handing over' },
      ),
    );
    await answer();
    await until(() => orchestratorSends(s).length === 2);
    await until(() => seen.files !== undefined);

    // The files were back, and the record said so, when the message reached the agent.
    expect(seen).toEqual({ files: FILES, hibernated: false });
    const [first, second] = orchestratorSends(s);
    // The same agent instance, the same context: its conversation carries on, and nothing sent before is sent again.
    expect(second!.agent.id).toBe(first!.agent.id);
    expect(second!.contextId).toBe('orch_ctx');
    expect(second!.text).toContain('paused to save resources');
    expect(second!.text).toContain('A person answered your question "Which title?": The first one');
    expect(second!.text).not.toContain('The run was interrupted');
    expect(orchestratorSends(s)).toHaveLength(2);
    expect(s.errors).toEqual([]);
  });

  it('is told it starts afresh when its backend cannot resume and the organisation chose restart', async () => {
    const { s, orchestrator, hibernate, answer } = await asked({
      restorable: false,
      nonResumable: 'restart',
    });
    expect(await hibernate()).toMatchObject({ action: 'hibernate', mode: 'restart' });
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(s, async () => {}, { state: 'input_required', text: 'Handing over' }),
    );
    await answer();
    await until(() => orchestratorSends(s).length === 2);
    const second = orchestratorSends(s)[1]!;
    // Its own id (its files are its own), a new conversation, and the words that say it remembers nothing.
    expect(second.agent.id).toBe(orchestrator.id);
    expect(second.contextId).toBeUndefined();
    expect(second.text).toContain('The run was interrupted and has been resumed');
    expect(second.text).toContain('paused to save resources');
    expect(second.text).toContain('The first one');
    expect(s.errors).toEqual([]);
  });

  it('keeps its sandbox by default when its backend cannot resume', async () => {
    const { boxes, hibernate } = await asked({ restorable: false });
    expect(await hibernate()).toEqual({ action: 'keep', reason: 'backend_not_resumable' });
    expect(boxes.calls).toEqual([]);
  });

  it('blocks the run with the reason when it cannot be brought back, and carries on when a person resumes it', async () => {
    const { s, boxes, runId, hibernate, answer, hibernation } = await asked();
    await hibernate();
    boxes.fail('restore', new SnapshotError('failed', 'A part is missing from storage'));
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(s, async () => {}, { state: 'input_required', text: 'Handing over' }),
    );
    await answer();
    await until(async () => (await statusOf(s, runId)) === 'blocked');
    const run = (await s.p.store.runs.get(runId))!.value.run;
    expect(run.statusReason).toContain('paused to save resources and could not be brought back');
    expect(run.statusReason).toContain('A part is missing from storage');
    // Nothing was sent to an agent that has no workspace.
    expect(orchestratorSends(s)).toHaveLength(1);
    expect((await hibernation())?.state).toBe('restoring');

    await s.runner.resume(runId, user);
    await until(() => orchestratorSends(s).length === 2);
    expect(await hibernation()).toBeUndefined();
    expect(boxes.filesOf(runId)).toEqual(FILES);
  });
});

describe('what the orchestrator is told', () => {
  it('says how long, that the files are as they were, and which agents remember nothing', () => {
    const text = hibernationMessage(
      {
        awayMs: 3 * 60 * MIN,
        restarted: [
          { id: 'agt_1', role: 'orchestrator' },
          { id: 'agt_2', role: 'reviewer' },
        ],
      },
      'agt_1',
    );
    expect(text).toContain('for 3 hours');
    expect(text).toContain('The files in the workspace are as they were');
    expect(text).toContain('remember nothing of earlier conversations: reviewer.');
    expect(text).not.toContain('orchestrator');
    expect(hibernationMessage({ awayMs: 45 * MIN, restarted: [] })).toContain('for 45 minutes');
    expect(hibernationMessage({ awayMs: 45 * MIN, restarted: [] })).not.toContain('afresh');
  });
});
