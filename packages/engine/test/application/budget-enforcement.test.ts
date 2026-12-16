import { describe, expect, it } from 'vitest';
import type { AgentInteraction, AgentRef, GatewayEvent } from '../../src/index.js';
import { priya, setup, type Harness } from './helpers.js';
import {
  create as createSchedule,
  draft as scheduleDraft,
  setup as scheduleSetup,
} from './trigger-helpers.js';

const usd = (amount: number) => ({ amount, currency: 'USD' as const });

const started = async (max = 0.25) => {
  const h = setup();
  const run = await h.engine.runs.create(
    { packId: 'pack_demo', input: {}, budget: { max } },
    priya,
  );
  await h.engine.runs.plan(run.id);
  return { h, id: run.id };
};
const stored = async (h: Harness, id: string) => (await h.p.store.runs.get(id))!.value;
const statusOf = async (h: Harness, id: string) => (await stored(h, id)).run.status;
const pending = async (h: Harness, runId: string) =>
  (await h.p.store.decisions.list({ runId, status: ['pending'] })).items.map(
    (i) => i.value.decision,
  );
const budgetDecisions = async (h: Harness, runId: string) =>
  (await pending(h, runId)).filter((d) => d.kind === 'budget');
const spend = (h: Harness, runId: string, amount: number) =>
  h.engine.budget.record({ runId, cost: usd(amount) });
/** A question for a person that has nothing to do with money: the run waits for it. */
const ask = (h: Harness, runId: string, extra: object = {}) =>
  h.engine.decisions.request({
    decision: {
      id: h.p.ids.next('dec'),
      kind: 'input',
      runId: runId as never,
      title: 'Which channel?',
      question: 'stable or beta',
      options: [{ id: 'a', label: 'A', style: 'primary' }],
      createdAt: h.p.clock.now().toISOString(),
      links: {},
      ...extra,
    },
  });
/** Spend written without going through `record`: a run stored by a version that did not enforce the cap. */
const overspentSilently = async (h: Harness, id: string, amount: number) => {
  const cur = (await h.p.store.runs.get(id))!;
  const rec = structuredClone(cur.value);
  rec.run.budget.spent = usd(amount);
  await h.p.store.runs.put(rec, cur.version);
};

describe('the cap holds whatever the run is doing when the report lands', () => {
  it('opens one budget decision when usage arrives while another decision is pending', async () => {
    const { h, id } = await started();
    await ask(h, id);
    expect(await statusOf(h, id)).toBe('awaiting_decision');
    await spend(h, id, 0.55);
    expect(await budgetDecisions(h, id)).toHaveLength(1);
    expect((await stored(h, id)).run.pendingDecisions).toBe(2);
  });

  it('never opens a second one, and keeps the figure in it current', async () => {
    const { h, id } = await started();
    await spend(h, id, 0.3);
    await spend(h, id, 0.5);
    await spend(h, id, 0.66);
    const all = await budgetDecisions(h, id);
    expect(all).toHaveLength(1);
    expect(all[0]!.question).toContain('$1.46');
    const events = await h.p.events.read({ topics: [`run:${id}`] });
    expect(events.filter((e) => e.type === 'budget.exceeded')).toHaveLength(1);
  });

  it('answering the other decision does not set the run going', async () => {
    const { h, id } = await started();
    const d = await ask(h, id);
    await spend(h, id, 0.55);
    await h.engine.decisions.resolve(d.id, { optionId: 'a' }, priya);
    expect(await statusOf(h, id)).toBe('awaiting_decision');
    expect(await budgetDecisions(h, id)).toHaveLength(1);
  });

  it('a decision resolved on a run that is over its cap with no budget decision yet raises one instead of resuming', async () => {
    const { h, id } = await started();
    const d = await ask(h, id);
    await overspentSilently(h, id, 0.55);
    await h.engine.decisions.resolve(d.id, { optionId: 'a' }, priya);
    expect(await statusOf(h, id)).toBe('awaiting_decision');
    expect(await budgetDecisions(h, id)).toHaveLength(1);
    expect((await stored(h, id)).run.pendingDecisions).toBe(1);
  });

  it('a report while the run is paused raises the decision, and Resume does not get past it', async () => {
    const { h, id } = await started();
    await h.engine.runs.pause(id, priya);
    await spend(h, id, 0.55);
    expect(await statusOf(h, id)).toBe('paused');
    expect(await budgetDecisions(h, id)).toHaveLength(1);
    const run = await h.engine.runs.resume(id, priya);
    expect(run.status).toBe('awaiting_decision');
    expect(await budgetDecisions(h, id)).toHaveLength(1);
  });

  it('raising the cap while paused leaves the pause to the person, and Resume then works', async () => {
    const { h, id } = await started();
    await h.engine.runs.pause(id, priya);
    await spend(h, id, 0.55);
    const [dec] = await budgetDecisions(h, id);
    await h.engine.decisions.resolve(dec!.id, { optionId: 'raise', input: '2' }, priya);
    expect(await statusOf(h, id)).toBe('paused');
    expect((await h.engine.runs.resume(id, priya)).status).toBe('running');
  });

  it('pausing a run that waits on the budget and resuming it keeps the same single decision', async () => {
    const { h, id } = await started();
    await spend(h, id, 0.55);
    await h.engine.runs.pause(id, priya);
    expect((await h.engine.runs.resume(id, priya)).status).toBe('awaiting_decision');
    expect(await budgetDecisions(h, id)).toHaveLength(1);
  });

  it('Resume of a blocked run over its cap waits for a person', async () => {
    const { h, id } = await started();
    await h.engine.runs.block(id, 'the orchestrator gave up');
    await spend(h, id, 0.55);
    expect(await statusOf(h, id)).toBe('blocked');
    expect((await h.engine.runs.resume(id, priya)).status).toBe('awaiting_decision');
  });

  it('after a restart an interrupted run over its cap is not resumed into work', async () => {
    const { h, id } = await started();
    await overspentSilently(h, id, 0.55);
    await h.engine.runs.markInterrupted();
    expect((await h.engine.runs.resume(id, { type: 'system', id: 'engine' })).status).toBe(
      'awaiting_decision',
    );
    expect(await budgetDecisions(h, id)).toHaveLength(1);
  });

  it('a sleeping run that wakes over its cap waits for a person', async () => {
    const { h, id } = await started();
    await h.engine.runs.sleep(
      id,
      { until: new Date(h.p.clock.now().getTime() + 3600_000).toISOString() },
      priya,
    );
    await spend(h, id, 0.55);
    expect(await statusOf(h, id)).toBe('waiting');
    expect((await h.engine.runs.wake(id)).status).toBe('awaiting_decision');
    expect(await budgetDecisions(h, id)).toHaveLength(1);
  });

  it('a run unblocked after a prompt expired does not go back to work over its cap', async () => {
    const { h, id } = await started();
    const d = await ask(h, id, {
      deadline: new Date(h.p.clock.now().getTime() + 1000).toISOString(),
      onTimeout: 'expire',
    });
    await overspentSilently(h, id, 0.55);
    h.p.clock.advance(5000);
    await h.engine.decisions.sweepExpired();
    expect(await statusOf(h, id)).toBe('blocked');
    await h.engine.decisions.resumeAfterExpiry(d.id);
    expect(await statusOf(h, id)).toBe('awaiting_decision');
    expect(await budgetDecisions(h, id)).toHaveLength(1);
  });

  it('onExceed: stop stops the run even while a decision is pending, and cancels the question', async () => {
    const { h, id } = await started();
    await ask(h, id);
    const cur = (await h.p.store.runs.get(id))!;
    cur.value.run.budget.onExceed = 'stop';
    await h.p.store.runs.put(cur.value, cur.version);
    await spend(h, id, 0.55);
    const { run } = await stored(h, id);
    expect(run.status).toBe('stopped');
    expect(run.statusReason).toBe('Budget cap reached');
    expect(run.pendingDecisions).toBe(0);
    expect(await pending(h, id)).toEqual([]);
  });

  it('a waived run is left alone on every path', async () => {
    const { h, id } = await started();
    await spend(h, id, 0.55);
    const [dec] = await budgetDecisions(h, id);
    await h.engine.decisions.resolve(dec!.id, { optionId: 'cap' }, priya);
    expect(await statusOf(h, id)).toBe('running');
    await spend(h, id, 5);
    await h.engine.runs.pause(id, priya);
    expect((await h.engine.runs.resume(id, priya)).status).toBe('running');
    expect(await budgetDecisions(h, id)).toEqual([]);
  });

  it('a report for a run that is over is counted and asks nothing', async () => {
    const { h, id } = await started();
    await h.engine.runs.stop(id, priya);
    await spend(h, id, 0.55);
    expect((await stored(h, id)).run.budget.spent?.amount).toBe(0.55);
    expect(await pending(h, id)).toEqual([]);
  });

  it('a run whose work is done completes once the person has raised the cap', async () => {
    const { h, id } = await started();
    const cur = (await h.p.store.runs.get(id))!;
    const rec = structuredClone(cur.value);
    for (const p of rec.run.phases!) p.status = 'completed';
    rec.run.budget.spent = usd(0.55);
    await h.p.store.runs.put(rec, cur.version);
    await h.engine.runs.pause(id, priya);
    await h.engine.runs.resume(id, priya);
    const [dec] = await budgetDecisions(h, id);
    await h.engine.decisions.resolve(dec!.id, { optionId: 'raise', input: '2' }, priya);
    expect(await statusOf(h, id)).toBe('completed');
  });
});

describe('raising the cap', () => {
  const atCap = async () => {
    const { h, id } = await started();
    await spend(h, id, 1.46);
    return { h, id, dec: (await budgetDecisions(h, id))[0]!.id };
  };

  it.each([
    ['5', 5],
    ['$5', 5],
    [' 2.50 ', 2.5],
    ['1,200', 1200],
  ])('applies %j as the new cap', async (input, expected) => {
    const { h, id, dec } = await atCap();
    await h.engine.decisions.resolve(dec, { optionId: 'raise', input }, priya);
    const { run } = await stored(h, id);
    expect(run.budget.max.amount).toBe(expected);
    expect(run.status).toBe('running');
  });

  it.each(['1', '1.46', '0', '-3', 'lots', '5,5'])(
    'refuses %j and leaves the question open',
    async (input) => {
      const { h, id, dec } = await atCap();
      await expect(
        h.engine.decisions.resolve(dec, { optionId: 'raise', input }, priya),
      ).rejects.toMatchObject({ code: 'invalid_option' });
      const { run } = await stored(h, id);
      expect(run.budget.max.amount).toBe(0.25);
      expect(run.status).toBe('awaiting_decision');
      expect((await h.p.store.decisions.get(dec))!.value.decision.status).toBe('pending');
    },
  );

  it('with no number, raises to above what was already spent', async () => {
    const { h, id, dec } = await atCap();
    await h.engine.decisions.resolve(dec, { optionId: 'raise' }, priya);
    const { run } = await stored(h, id);
    expect(run.budget.max.amount).toBe(3);
    expect(run.status).toBe('running');
    expect(await budgetDecisions(h, id)).toEqual([]);
  });

  it('asks again when the raised cap is reached in turn', async () => {
    const { h, id, dec } = await atCap();
    await h.engine.decisions.resolve(dec, { optionId: 'raise', input: '2' }, priya);
    await spend(h, id, 1);
    const again = await budgetDecisions(h, id);
    expect(again).toHaveLength(1);
    expect(again[0]!.id).not.toBe(dec);
  });

  it('a cap raised on the run itself answers the open question', async () => {
    const { h, id, dec } = await atCap();
    await h.engine.runs.update(id, { budget: { max: 4 } }, priya);
    expect((await h.p.store.decisions.get(dec))!.value.decision.status).toBe('resolved');
    const { run } = await stored(h, id);
    expect(run.status).toBe('running');
    expect(run.budget.max.amount).toBe(4);
    expect(h.p.executor.signals.at(-1)?.effect).toBe('raise_cap');
  });

  it('a cap changed on the run to something still below the spend leaves the question open', async () => {
    const { h, id, dec } = await atCap();
    await h.engine.runs.update(id, { budget: { max: 1 } }, priya);
    expect((await h.p.store.decisions.get(dec))!.value.decision.status).toBe('pending');
    expect(await statusOf(h, id)).toBe('awaiting_decision');
  });

  it('lowering the cap of a running run below what it has spent asks at once', async () => {
    const { h, id } = await started(10);
    await spend(h, id, 2);
    const out = await h.engine.runs.update(id, { budget: { max: 1 } }, priya);
    expect(out.run.status).toBe('awaiting_decision');
    expect(await budgetDecisions(h, id)).toHaveLength(1);
  });
});

describe('relay: an agent that was waiting for a person', () => {
  const agent: AgentRef = {
    id: 'agt_1',
    url: 'http://127.0.0.1:1',
    role: 'author',
    backend: 'a2a-claude',
  };
  const done: GatewayEvent[] = [
    { kind: 'state', state: 'working', taskId: 't1', contextId: 'ctx_1' },
    { kind: 'state', state: 'completed', taskId: 't1', contextId: 'ctx_1' },
  ];
  const until = async (cond: () => Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('timed out waiting');
  };
  const settleABit = () => new Promise((r) => setTimeout(r, 100));

  it('is not answered until the cap is raised', async () => {
    const { h, id } = await started();
    const interaction: AgentInteraction = {
      id: 'int_1',
      kind: 'permission',
      title: 'Use Write',
      tool: { name: 'Write', input: {} },
      risk: 'medium',
      options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }],
    };
    h.p.gateway.queue('author', [
      { kind: 'state', state: 'input_required', taskId: 't1', contextId: 'ctx_1', interaction },
    ]);
    h.p.gateway.queueReply('author', done);
    const delegating = h.engine.steps.delegate({ runId: id, phaseId: 'draft', agent, text: 'go' });
    await until(async () => (await pending(h, id)).length === 1);
    const prompt = (await pending(h, id))[0]!;
    await spend(h, id, 0.55);
    await h.engine.decisions.resolve(prompt.id, { optionId: 'allow' }, priya);
    await settleABit();
    expect(h.p.gateway.replies).toHaveLength(0);
    const [dec] = await budgetDecisions(h, id);
    await h.engine.decisions.resolve(dec!.id, { optionId: 'raise', input: '2' }, priya);
    expect((await delegating).status).toBe('completed');
    expect(h.p.gateway.replies).toHaveLength(1);
  });

  it('is not told to continue after an access grant until the cap is raised; stopping cancels it', async () => {
    const { h, id } = await started();
    h.p.gateway.queue(
      'author',
      [
        {
          kind: 'state',
          state: 'input_required',
          taskId: 't1',
          contextId: 'ctx_1',
          request: { type: 'access', path: '/outside' },
        },
      ],
      done,
    );
    const delegating = h.engine.steps.delegate({ runId: id, phaseId: 'draft', agent, text: 'go' });
    await until(async () => (await pending(h, id)).length === 1);
    const prompt = (await pending(h, id))[0]!;
    await spend(h, id, 0.55);
    await h.engine.decisions.resolve(prompt.id, { optionId: 'allow_once' }, priya);
    await settleABit();
    expect(h.p.gateway.sent).toHaveLength(1);
    await h.engine.runs.stop(id, priya);
    expect((await delegating).status).toBe('canceled');
    expect(h.p.gateway.sent).toHaveLength(1);
  });
});

describe('a schedule', () => {
  it('gives every run it starts its per-run budget as the cap, and the cap is enforced', async () => {
    const h = scheduleSetup();
    const s = await createSchedule(
      h,
      scheduleDraft({ budget: { perRun: usd(0.25) } } as never) as never,
    );
    const fired = await h.engine.schedules.fire(s.id, { manual: true }, priya);
    expect(fired.outcome).toBe('started');
    const [item] = (await h.p.store.runs.list({})).items;
    const run = item!.value.run;
    expect(run.budget.max.amount).toBe(0.25);
    await h.engine.runs.plan(run.id);
    await h.engine.budget.record({ runId: run.id, cost: usd(0.3) });
    const after = (await h.p.store.runs.get(run.id))!.value.run;
    expect(after.status).toBe('awaiting_decision');
  });
});
