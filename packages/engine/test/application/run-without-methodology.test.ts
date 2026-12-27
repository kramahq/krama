import type { Pack } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { authorReviewerPack, ok, priya, setup } from './helpers.js';

/** An agents-only pack: no methodology, so no phases, gates or loop rules of its own (D16). */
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

const start = async (mode: 'review' | 'autopilot', policy = {}) => {
  const h = setup(agentsOnly(), policy);
  const run = await h.engine.runs.create(
    { packId: 'pack_demo', input: { text: 'do it' }, mode },
    priya,
  );
  await h.engine.runs.plan(run.id);
  return { h, runId: run.id };
};
const runOf = async (h: ReturnType<typeof setup>, id: string) =>
  (await h.p.store.runs.get(id))!.value.run;
const pending = async (h: ReturnType<typeof setup>, runId: string) =>
  (await h.p.store.decisions.list({ runId, status: ['pending'] })).items.map((i) => i.value);

describe('a run without a methodology (M4.9)', () => {
  it('has one implicit phase until the orchestrator plans', async () => {
    const { h, runId } = await start('autopilot');
    const run = await runOf(h, runId);
    expect(run.phases?.map((p) => [p.id, p.status])).toEqual([['run', 'active']]);
    const done = await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    expect(done.status).toBe('completed');
  });

  it('autopilot completes with no final approval', async () => {
    const { h, runId } = await start('autopilot');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    expect(await pending(h, runId)).toHaveLength(0);
  });

  it('review mode cannot complete without a person: it raises one final approval and waits', async () => {
    const { h, runId } = await start('review');
    const waiting = await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    expect(waiting.status).toBe('awaiting_decision');
    expect(waiting.endedAt).toBeUndefined();
    const [dec] = await pending(h, runId);
    expect(dec!.decision).toMatchObject({ kind: 'approval', title: 'Final approval' });

    await h.engine.decisions.resolve(dec!.decision.id, { optionId: 'approve' }, priya);
    const done = await runOf(h, runId);
    expect(done.status).toBe('completed');
    expect(done.pendingDecisions).toBe(0);
    expect(done.endedAt).toBeDefined();
  });

  it('the final approval names the versions it is about, and approving makes them final', async () => {
    const { h, runId } = await start('review');
    const put = (name: string, text: string, supersedes?: string) =>
      h.p.artifacts.put({
        runId,
        name,
        type: 'document',
        mediaType: 'text/markdown',
        producer: { type: 'orchestrator', id: runId },
        bytes: new TextEncoder().encode(text),
        ...(supersedes ? { supersedes } : {}),
      });
    const v1 = await put('outline.md', 'one');
    const v2 = await put('outline.md', 'two', v1.id);
    const deck = await put('deck.html', '<h1>x</h1>');
    // On a real server the artifact store keeps its metadata in the store's catalogue; the fakes are two objects.
    for (const a of [v1, v2, deck]) await h.p.store.artifacts.put((await h.p.artifacts.get(a.id))!);
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    const d = (await pending(h, runId))[0]!.decision;
    expect([...(d.context?.artifacts ?? [])].sort()).toEqual([v2.id, deck.id].sort());
    await h.engine.decisions.resolve(d.id, { optionId: 'approve' }, priya);
    expect((await h.p.artifacts.get(v2.id))?.status).toBe('final');
    expect((await h.p.artifacts.get(deck.id))?.status).toBe('final');
    expect((await h.p.artifacts.get(v1.id))?.status).toBe('superseded');
  });

  it('raises the final approval without reading artifacts around its open transaction', async () => {
    const { h, runId } = await start('review');
    const { store, artifacts } = h.p;
    // On the real store everything shares one connection: a read that is not the transaction's own never returns.
    let open = 0;
    const transaction = store.transaction.bind(store);
    store.transaction = async (fn) => {
      open++;
      try {
        return await transaction(fn);
      } finally {
        open--;
      }
    };
    const listByRun = artifacts.listByRun.bind(artifacts);
    artifacts.listByRun = async (...args) => {
      if (open > 0) throw new Error('artifacts read outside the open transaction');
      return listByRun(...args);
    };
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    expect(await pending(h, runId)).toHaveLength(1);
  });

  it('rejecting the final approval stops the run and does not complete it', async () => {
    const { h, runId } = await start('review');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    const [dec] = await pending(h, runId);
    await h.engine.decisions.resolve(dec!.decision.id, { optionId: 'reject' }, priya);
    expect((await runOf(h, runId)).status).toBe('stopped');
  });

  it('a methodology pack keeps its own gates and gets no extra final approval', async () => {
    const h = setup();
    const run = await h.engine.runs.create({ packId: 'pack_demo', input: {} }, priya);
    await h.engine.runs.plan(run.id);
    await h.engine.runs.recordPhaseOutcome(run.id, 'draft', ok);
    await h.engine.runs.recordPhaseOutcome(run.id, 'review', ok);
    const titles = (await pending(h, run.id)).map((r) => r.decision.title);
    expect(titles).toEqual(['Publish approval']);
    await h.engine.decisions.resolve(
      (await pending(h, run.id))[0]!.decision.id,
      { optionId: 'approve' },
      priya,
    );
    expect((await runOf(h, run.id)).status).toBe('completed');
  });

  it('a loop_back beyond the platform cap stops the run for a person', async () => {
    const { h, runId } = await start('autopilot', { defaultMaxLoops: 1 });
    await h.engine.runs.setPlan(runId, [
      { id: 'draft', label: 'Draft' },
      { id: 'review', label: 'Review', dependsOn: ['draft'] },
    ]);
    const back = (n: number) => ({
      status: 'partial' as const,
      reason: `round ${n}`,
      gating: 'loop_back' as const,
      loopTarget: 'draft',
      feedback: 'again',
    });
    await h.engine.runs.recordPhaseOutcome(runId, 'draft', ok);
    await h.engine.runs.recordPhaseOutcome(runId, 'review', back(1)); // within the cap
    expect((await runOf(h, runId)).status).toBe('running');
    await h.engine.runs.recordPhaseOutcome(runId, 'draft', ok);
    const stopped = await h.engine.runs.recordPhaseOutcome(runId, 'review', back(2)); // beyond it
    expect(stopped.status).toBe('blocked');
    expect(stopped.statusReason).toMatch(/loop/i);
  });
});

describe('set_plan (M4.9)', () => {
  const plan = [
    { id: 'research', label: 'Research' },
    { id: 'write', label: 'Write', dependsOn: ['research'] },
  ];

  it('replaces the implicit phase and starts what is ready', async () => {
    const { h, runId } = await start('autopilot');
    const run = await h.engine.runs.setPlan(runId, plan);
    expect(run.phases?.map((p) => [p.id, p.status])).toEqual([
      ['research', 'active'],
      ['write', 'pending'],
    ]);
    expect(run.currentPhaseIds).toEqual(['research']);
  });

  it('can be revised while running, but a started phase must stay with the same dependencies', async () => {
    const { h, runId } = await start('autopilot');
    await h.engine.runs.setPlan(runId, plan);
    await h.engine.runs.setPlan(runId, [
      ...plan,
      { id: 'publish', label: 'Publish', dependsOn: ['write'] },
    ]);
    expect((await runOf(h, runId)).phases?.map((p) => p.id)).toEqual([
      'research',
      'write',
      'publish',
    ]);
    await expect(
      h.engine.runs.setPlan(runId, [{ id: 'write', label: 'Write' }]),
    ).rejects.toMatchObject({
      code: 'invalid_option',
    });
    await expect(
      h.engine.runs.setPlan(runId, [
        { id: 'research', label: 'Research', dependsOn: ['write'] },
        { id: 'write', label: 'Write', dependsOn: ['research'] },
      ]),
    ).rejects.toMatchObject({ code: 'invalid_option' });
  });

  it('refuses a plan that is not valid, naming the field', async () => {
    const { h, runId } = await start('autopilot');
    const bad = async (p: Parameters<typeof h.engine.runs.setPlan>[1]) =>
      h.engine.runs
        .setPlan(runId, p)
        .catch((e: unknown) => e as { details?: { errors?: { field: string }[] } });
    expect(await bad([])).toMatchObject({ code: 'invalid_option' });
    expect((await bad([{ id: 'Bad Id', label: 'x' }])).details?.errors?.[0]?.field).toBe(
      'phases.0.id',
    );
    expect(
      (
        await bad([
          { id: 'a', label: 'x' },
          { id: 'a', label: 'y' },
        ])
      ).details?.errors?.[0]?.field,
    ).toBe('phases.1.id');
    expect(
      (await bad([{ id: 'a', label: 'x', dependsOn: ['nope'] }])).details?.errors?.[0]?.field,
    ).toBe('phases.0.dependsOn');
    expect(
      (await bad([{ id: 'a', label: 'x', dependsOn: ['a'] }])).details?.errors?.[0]?.field,
    ).toBe('phases.0.dependsOn');
  });

  it('is refused for a pack that declares its own phases, and for a run that is over', async () => {
    const h = setup();
    const run = await h.engine.runs.create({ packId: 'pack_demo', input: {} }, priya);
    await h.engine.runs.plan(run.id);
    await expect(h.engine.runs.setPlan(run.id, plan)).rejects.toMatchObject({
      code: 'invalid_option',
    });

    const { h: h2, runId } = await start('autopilot');
    await h2.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    await expect(h2.engine.runs.setPlan(runId, plan)).rejects.toMatchObject({
      code: 'invalid_transition',
    });
  });
});

describe('finishing a run while something else is open', () => {
  const lead = { fromOrchestrator: true };
  const question = (runId: string, id: string, deadline?: string) => ({
    decision: {
      id,
      kind: 'approval' as const,
      runId,
      title: 'Final approval: the fix',
      question: 'Accept?',
      options: [
        { id: 'accept', label: 'Accept', style: 'primary' as const },
        { id: 'no', label: 'No', style: 'danger' as const },
      ],
      ...(deadline ? { deadline } : {}),
      createdAt: new Date().toISOString(),
      links: {},
    },
    effects: { accept: 'answer' as const, no: 'halt' as const },
  });
  type Ask = Parameters<ReturnType<typeof setup>['engine']['decisions']['request']>[0];
  const ask = (runId: string, id: string, deadline?: string) =>
    question(runId, id, deadline) as unknown as Ask;
  const final = async (h: ReturnType<typeof setup>, runId: string) =>
    (await pending(h, runId)).find((r) => r.decision.title === 'Final approval')!.decision;
  const statusOf = async (h: ReturnType<typeof setup>, id: string) =>
    (await h.p.store.decisions.get(id))!.value.decision.status;

  it('"Approve and complete" completes the run and closes the other open question', async () => {
    const { h, runId } = await start('review');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    await h.engine.decisions.request(ask(runId, 'dec_other'));
    const f = await final(h, runId);
    await h.engine.decisions.resolve(f.id, { optionId: 'approve' }, priya);
    const run = await runOf(h, runId);
    expect(run).toMatchObject({ status: 'completed', pendingDecisions: 0 });
    expect(run.endedAt).toBeDefined();
    expect(await statusOf(h, 'dec_other')).toBe('canceled');
  });

  it('completes a run that was paused while it waited for the final approval', async () => {
    const { h, runId } = await start('review');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    const f = await final(h, runId);
    await h.engine.runs.pause(runId, priya);
    await h.engine.decisions.resolve(f.id, { optionId: 'approve' }, priya);
    expect((await runOf(h, runId)).status).toBe('completed');
  });

  it('completes a run that another question blocked when it expired', async () => {
    const { h, runId } = await start('review');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    await h.engine.decisions.request(ask(runId, 'dec_other'));
    await h.engine.decisions.expire('dec_other');
    expect((await runOf(h, runId)).status).toBe('blocked');
    await h.engine.decisions.resolve((await final(h, runId)).id, { optionId: 'approve' }, priya);
    const run = await runOf(h, runId);
    expect(run.status).toBe('completed');
    expect(run.statusReason).toBeUndefined();
  });

  it('resuming a paused run goes back to the one final approval, not a second one', async () => {
    const { h, runId } = await start('review');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    const f = await final(h, runId);
    await h.engine.runs.pause(runId, priya);
    const run = await h.engine.runs.resume(runId, priya);
    expect(run.status).toBe('awaiting_decision');
    expect((await pending(h, runId)).map((r) => r.decision.id)).toEqual([f.id]);
  });

  it('the orchestrator cannot ask while the final approval is open: it gets that one back', async () => {
    const { h, runId } = await start('review');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    const f = await final(h, runId);
    const got = await h.engine.decisions.request(ask(runId, 'dec_second'), lead);
    expect(got.id).toBe(f.id);
    expect(await pending(h, runId)).toHaveLength(1);
    expect((await runOf(h, runId)).pendingDecisions).toBe(1);
  });

  it('the orchestrator cannot ask on a run that has ended', async () => {
    const { h, runId } = await start('autopilot');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    await expect(h.engine.decisions.request(ask(runId, 'dec_late'), lead)).rejects.toThrow(
      /nothing left to ask/,
    );
  });

  const plain = (runId: string, id: string) => {
    const q = question(runId, id);
    return {
      decision: { ...q.decision, kind: 'input', title: 'Which name?' },
      effects: { accept: 'answer', no: 'answer' },
    } as unknown as Ask;
  };

  it('a different question is asked beside the final approval, and an answer withdraws that approval', async () => {
    const { h, runId } = await start('review');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    const f = await final(h, runId);
    const push = await h.engine.decisions.request(ask(runId, 'dec_push'), {
      ...lead,
      separate: true,
    });
    expect(push.id).toBe('dec_push');
    expect(await pending(h, runId)).toHaveLength(2);

    await h.engine.decisions.resolve('dec_push', { optionId: 'accept' }, priya);
    // The orchestrator can act on the answer; what it does may change what there is to approve.
    expect(await runOf(h, runId)).toMatchObject({ status: 'running', pendingDecisions: 0 });
    expect(await statusOf(h, f.id)).toBe('canceled');
    await h.engine.runs.finish(runId);
    const again = await final(h, runId);
    expect(again.id).not.toBe(f.id);
    await h.engine.decisions.resolve(again.id, { optionId: 'approve' }, priya);
    expect((await runOf(h, runId)).status).toBe('completed');
  });

  it('a plain question can be skipped, and the final approval stays as it was', async () => {
    const { h, runId } = await start('review');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    const f = await final(h, runId);
    const q = await h.engine.decisions.request(plain(runId, 'dec_name'), lead);
    expect(q.options.map((o) => o.id)).toEqual(['accept', 'no', 'skip']);
    await h.engine.decisions.resolve('dec_name', { optionId: 'skip' }, priya);
    expect((await pending(h, runId)).map((r) => r.decision.id)).toEqual([f.id]);
    expect((await runOf(h, runId)).status).toBe('awaiting_decision');
  });

  it('an approval cannot be skipped', async () => {
    const { h, runId } = await start('review');
    const q = await h.engine.decisions.request(ask(runId, 'dec_ok'), lead);
    expect(q.options.map((o) => o.id)).toEqual(['accept', 'no']);
  });

  it('resuming and finishing read the pack before the transaction, never inside it', async () => {
    const { h, runId } = await start('autopilot');
    const { store, packs } = h.p;
    await h.engine.runs.pause(runId, priya);
    let open = 0;
    const transaction = store.transaction.bind(store);
    store.transaction = async (fn) => {
      open++;
      try {
        return await transaction(fn);
      } finally {
        open--;
      }
    };
    const get = packs.get.bind(packs);
    packs.get = async (...args) => {
      if (open > 0) throw new Error('pack read inside the open transaction');
      return get(...args);
    };
    expect((await h.engine.runs.resume(runId, priya)).status).toBe('running');
    expect((await h.engine.runs.finish(runId)).status).toBe('running');
  });

  it('finish leaves a run with work to do as it is', async () => {
    const { h, runId } = await start('review');
    expect((await h.engine.runs.finish(runId)).status).toBe('running');
    expect(await pending(h, runId)).toHaveLength(0);
  });

  it('Resume finishes a run that an earlier version left blocked after its final approval', async () => {
    const { h, runId } = await start('review');
    await h.engine.runs.recordPhaseOutcome(runId, 'run', ok);
    const f = (await h.p.store.decisions.get((await final(h, runId)).id))!;
    await h.p.store.decisions.put(
      { ...f.value, decision: { ...f.value.decision, status: 'resolved' } },
      f.version,
    );
    const cur = (await h.p.store.runs.get(runId))!;
    await h.p.store.runs.put(
      { ...cur.value, finalApproved: true, run: { ...cur.value.run, status: 'blocked' } },
      cur.version,
    );
    expect((await h.engine.runs.resume(runId, priya)).status).toBe('completed');
  });
});
