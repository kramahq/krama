import type { Pack } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { authorReviewerPack, ok, priya, setup } from './helpers.js';

const agentsOnly = (): Pack => {
  const pack: Pack = structuredClone(authorReviewerPack());
  delete pack.methodology;
  delete pack.roster;
  return {
    ...pack,
    orchestrator: 'lead',
    agents: { lead: { definition: 'orchestrator/default' } },
  };
};

const finished = async (mode: 'review' | 'autopilot') => {
  const h = setup(agentsOnly());
  const created = await h.engine.runs.create(
    { packId: 'pack_demo', input: { text: 'do it' }, mode, budget: { max: 5 } },
    priya,
  );
  const runId = created.id;
  await h.engine.runs.plan(runId);
  await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
  if (mode === 'review') await approve(h, runId);
  return { h, runId };
};
const pending = async (h: ReturnType<typeof setup>, runId: string) =>
  (await h.p.store.decisions.list({ runId, status: ['pending'] })).items.map((i) => i.value);
const approve = async (h: ReturnType<typeof setup>, runId: string) => {
  const [d] = await pending(h, runId);
  await h.engine.decisions.resolve(d!.decision.id, { optionId: 'approve' }, priya);
};
const runOf = async (h: ReturnType<typeof setup>, id: string) =>
  (await h.p.store.runs.get(id))!.value.run;

describe('a follow-up on a completed run', () => {
  it('reopens the run with a phase for what was asked', async () => {
    const { h, runId } = await finished('autopilot');
    const run = await h.engine.runs.followUp(runId, 'make the title bigger', priya);
    expect(run.status).toBe('running');
    expect(run.endedAt).toBeUndefined();
    expect(run.currentPhaseIds).toEqual(['follow-up-1']);
    expect(run.phases?.map((p) => [p.id, p.status])).toEqual([
      ['run', 'completed'],
      ['follow-up-1', 'active'],
    ]);
    expect(run.followUps).toMatchObject([
      { text: 'make the title bigger', phaseId: 'follow-up-1', by: { id: priya.id } },
    ]);
  });

  it('completes again when that phase is done, and can be asked again', async () => {
    const { h, runId } = await finished('autopilot');
    await h.engine.runs.followUp(runId, 'one', priya);
    expect((await h.engine.runs.recordPhaseOutcome(runId, 'follow-up-1', ok)).status).toBe(
      'completed',
    );
    const again = await h.engine.runs.followUp(runId, 'two', priya);
    expect(again.followUps?.map((f) => f.phaseId)).toEqual(['follow-up-1', 'follow-up-2']);
  });

  it('asks for a final approval again in review mode', async () => {
    const { h, runId } = await finished('review');
    expect((await runOf(h, runId)).status).toBe('completed');
    await h.engine.runs.followUp(runId, 'shorter', priya);
    const waiting = await h.engine.runs.recordPhaseOutcome(runId, 'follow-up-1', ok);
    expect(waiting.status).toBe('awaiting_decision');
    await approve(h, runId);
    expect((await runOf(h, runId)).status).toBe('completed');
  });

  it('is refused while the run is still going', async () => {
    const { h, runId } = await finished('autopilot');
    await h.engine.runs.followUp(runId, 'one', priya);
    await expect(h.engine.runs.followUp(runId, 'two', priya)).rejects.toThrow(
      /only a completed run/,
    );
  });

  it('is refused when the budget is used up', async () => {
    const { h, runId } = await finished('autopilot');
    const cur = (await h.p.store.runs.get(runId))!;
    const rec = structuredClone(cur.value);
    rec.run.budget.spent = { amount: 5, currency: 'USD' };
    await h.p.store.runs.put(rec, cur.version);
    await expect(h.engine.runs.followUp(runId, 'one', priya)).rejects.toThrow(/whole budget/);
  });
});
