import { afterEach, describe, expect, it } from 'vitest';
import type { GatewayTurn } from '@kramahq/engine';
import { AgentEventCollector, type EventClaims } from '../src/index.js';
import {
  newRun,
  playOrchestrator,
  statusOf,
  system,
  until,
  user,
  type System,
} from './runner-rig.js';

// Runs are created with a $10 cap (`newRun`).

const live: System[] = [];
const collectors: AgentEventCollector[] = [];
const make = async (shared?: Parameters<typeof system>[0], mode: 'krama' | 'native' = 'krama') => {
  const s = await system(
    shared,
    { defaultDelegation: mode },
    undefined,
    mode === 'native',
    undefined,
    undefined,
    { budgetGraceMs: 30 } as never,
  );
  live.push(s);
  return s;
};
afterEach(async () => {
  await Promise.allSettled(collectors.splice(0).map((c) => c.close()));
  await Promise.allSettled(live.splice(0).map((s) => s.stop()));
});

const usd = (amount: number) => ({ amount, currency: 'USD' as const });
const orchestratorSends = (s: System) =>
  s.p.gateway.sent.filter((x) => x.agent.role === 'orchestrator');
const budgetDecisions = async (s: System, runId: string) =>
  (await s.p.store.decisions.list({ runId, status: ['pending'] })).items
    .map((i) => i.value.decision)
    .filter((d) => d.kind === 'budget');
const idle = () => new Promise((r) => setTimeout(r, 250));

/** An orchestrator turn that works until it is canceled. */
const working = (on: { started?: () => void; aborted?: () => void }): GatewayTurn =>
  async function* (message) {
    yield { kind: 'state', state: 'working', taskId: 'o1', contextId: 'orch_ctx' };
    on.started?.();
    await new Promise<void>((resolve) => {
      if (message.signal?.aborted) return resolve();
      message.signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    on.aborted?.();
  };

describe.each(['krama', 'native'] as const)('the budget cap with %s delegation', (mode) => {
  it('ends the orchestrator turn when a report takes the run over its cap, and starts nothing until it is raised', async () => {
    const s = await make(undefined, mode);
    const runId = await newRun(s);
    let started = false;
    let aborted = false;
    s.p.gateway.queue(
      'orchestrator',
      working({ started: () => (started = true), aborted: () => (aborted = true) }),
      playOrchestrator(s, async () => undefined, { state: 'input_required', text: 'x' }),
    );
    await s.runner.start(runId);
    await until(() => started);

    await s.engine.budget.record({ runId, cost: usd(12) });
    expect(await statusOf(s, runId)).toBe('awaiting_decision');
    await until(() => aborted);
    await idle();
    expect(orchestratorSends(s)).toHaveLength(1);

    const [dec] = await budgetDecisions(s, runId);
    await s.engine.decisions.resolve(dec!.id, { optionId: 'raise', input: '25' }, user);
    await until(() => orchestratorSends(s).length >= 2);
    expect(orchestratorSends(s)[1]!.text).toContain('budget cap was raised');
  });

  it('does not nudge or continue an orchestrator whose own turn went over the cap', async () => {
    const s = await make(undefined, mode);
    const runId = await newRun(s);
    s.p.gateway.queue('orchestrator', [
      { kind: 'state', state: 'working', taskId: 'o1', contextId: 'orch_ctx' },
      { kind: 'usage', usage: [], cost: usd(12) },
      { kind: 'state', state: 'completed', taskId: 'o1', contextId: 'orch_ctx' },
    ]);
    await s.runner.start(runId);
    await until(async () => (await statusOf(s, runId)) === 'awaiting_decision');
    await idle();
    expect(orchestratorSends(s)).toHaveLength(1);
    expect(await budgetDecisions(s, runId)).toHaveLength(1);
  });

  it('a usage report that lands behind a pending question holds the run after the answer', async () => {
    const s = await make(undefined, mode);
    const runId = await newRun(s);
    s.p.gateway.queue('orchestrator', [
      { kind: 'state', state: 'working', taskId: 'o1', contextId: 'orch_ctx' },
      { kind: 'state', state: 'input_required', taskId: 'o1', contextId: 'orch_ctx', text: '?' },
    ]);
    await s.runner.start(runId);
    await until(async () => (await statusOf(s, runId)) === 'awaiting_decision');
    await s.engine.budget.record({ runId, cost: usd(12) });
    const all = (await s.p.store.decisions.list({ runId, status: ['pending'] })).items;
    const question = all.find((i) => i.value.decision.kind === 'input')!.value.decision;
    await s.engine.decisions.resolve(question.id, { optionId: 'answer', input: 'go' }, user);
    await idle();
    expect(await statusOf(s, runId)).toBe('awaiting_decision');
    expect(orchestratorSends(s)).toHaveLength(1);
    expect(await budgetDecisions(s, runId)).toHaveLength(1);
  });
});

describe('the budget cap across a restart', () => {
  it('an interrupted run that is over its cap is recovered into the question, not into work', async () => {
    const s1 = await make();
    const runId = await newRun(s1);
    await s1.engine.runs.plan(runId);
    await s1.engine.runs.markInterrupted();
    const cur = (await s1.p.store.runs.get(runId))!;
    cur.value.run.budget.spent = usd(12);
    await s1.p.store.runs.put(cur.value, cur.version);

    const s2 = await make(s1.p);
    s2.p.gateway.queue(
      'orchestrator',
      playOrchestrator(s2, async () => undefined, { state: 'input_required', text: 'x' }),
    );
    await s2.runner.recoverAll();
    await idle();
    expect(await statusOf(s2, runId)).toBe('awaiting_decision');
    expect(await budgetDecisions(s2, runId)).toHaveLength(1);
    expect(orchestratorSends(s2)).toHaveLength(0);

    const [dec] = await budgetDecisions(s2, runId);
    await s2.engine.decisions.resolve(dec!.id, { optionId: 'raise', input: '25' }, user);
    await until(() => orchestratorSends(s2).length >= 1);
  });

  it('a question asked before the restart is still the only one, and waiving it starts the run', async () => {
    const s1 = await make();
    const runId = await newRun(s1);
    await s1.engine.runs.plan(runId);
    await s1.engine.budget.record({ runId, cost: usd(12) });
    await s1.mcp.close();

    const s2 = await make(s1.p);
    s2.p.gateway.queue(
      'orchestrator',
      playOrchestrator(s2, async () => undefined, { state: 'input_required', text: 'x' }),
    );
    await s2.runner.recoverAll();
    await idle();
    expect(orchestratorSends(s2)).toHaveLength(0);
    const all = await budgetDecisions(s2, runId);
    expect(all).toHaveLength(1);
    await s2.engine.decisions.resolve(all[0]!.id, { optionId: 'cap' }, user);
    await until(() => orchestratorSends(s2).length >= 1);
  });
});

describe('what an agent reported is kept when the run is stopped', () => {
  const session = '7a3f0f7e-2a51-4d55-9b43-0b1f0a5e9c11';
  const other = '1c9a2a5b-83f1-4a0e-8f7d-6d2b7a4b3e22';
  const finished = (total: number, traceId: string, eventId: string) => ({
    eventId,
    eventType: 'agent_finished',
    agentId: 'author',
    traceId,
    data: {
      backend: 'claude',
      usage: { input_tokens: 1200, output_tokens: 300 },
      totalCostUsd: total,
      numTurns: 3,
    },
  });
  const claims = (runId: string, instanceId = 'agt_w1'): EventClaims => ({
    runId,
    orgId: 'org_local',
    instanceId,
    agent: 'author',
    role: 'author',
    backend: 'a2a-claude',
  });
  const spentOf = async (s: System, runId: string) =>
    (await s.p.store.runs.get(runId))!.value.run.budget.spent?.amount ?? null;

  it("a native worker's finished task counts during the orchestrator's turn, and survives a stop", async () => {
    const s = await make(undefined, 'native');
    const runId = await newRun(s);
    let started = false;
    s.p.gateway.queue('orchestrator', working({ started: () => (started = true) }));
    await s.runner.start(runId);
    await until(() => started);
    expect(await spentOf(s, runId)).toBeNull();

    await s.collector!.receive(finished(0.42, session, 'e1'), claims(runId));
    expect(await spentOf(s, runId)).toBeCloseTo(0.42);

    await s.engine.runs.stop(runId, user);
    await s.runner.stop(runId);
    expect(await statusOf(s, runId)).toBe('stopped');
    expect(await spentOf(s, runId)).toBeCloseTo(0.42);
  });

  it("a worker's report that reaches the cap ends the orchestrator's turn", async () => {
    const s = await make(undefined, 'native');
    const runId = await newRun(s);
    let started = false;
    let aborted = false;
    s.p.gateway.queue(
      'orchestrator',
      working({ started: () => (started = true), aborted: () => (aborted = true) }),
    );
    await s.runner.start(runId);
    await until(() => started);
    await s.collector!.receive(finished(11, session, 'e1'), claims(runId));
    await until(() => aborted);
    expect(await statusOf(s, runId)).toBe('awaiting_decision');
  });

  it('counts the growth of a session total once, however it is delivered', async () => {
    const s = await make();
    const runId = await newRun(s);
    await s.engine.runs.plan(runId);
    const c = new AgentEventCollector({ engine: s.engine, ports: s.p });
    collectors.push(c);
    await c.receive(finished(0.4, session, 'e1'), claims(runId));
    await c.receive(finished(0.4, session, 'e1'), claims(runId)); // a retried POST
    await c.receive(finished(1, session, 'e2'), claims(runId)); // the same session, one task later
    expect(await spentOf(s, runId)).toBeCloseTo(1);
    // The same session in an agent process that was replaced: still the same total.
    await c.receive(finished(1.25, session, 'e3'), claims(runId, 'agt_w2'));
    expect(await spentOf(s, runId)).toBeCloseTo(1.25);
    // Another session is another total.
    await c.receive(finished(0.5, other, 'e4'), claims(runId));
    expect(await spentOf(s, runId)).toBeCloseTo(1.75);
    // A process that restarted and lost its dedupe memory is told the same total again.
    const again = new AgentEventCollector({ engine: s.engine, ports: s.p });
    collectors.push(again);
    await again.receive(finished(0.5, other, 'e4'), claims(runId));
    expect(await spentOf(s, runId)).toBeCloseTo(1.75);
  });

  it('does not guess when the event cannot say which session the total belongs to', async () => {
    const s = await make();
    const runId = await newRun(s);
    await s.engine.runs.plan(runId);
    const c = new AgentEventCollector({ engine: s.engine, ports: s.p });
    collectors.push(c);
    // A W3C trace id can be shared by several sessions, and an event may carry none.
    await c.receive(finished(0.4, '4bf92f3577b34da6a3ce929d0e0e4736', 'e1'), claims(runId));
    await c.receive({ ...finished(0.4, '', 'e2') }, claims(runId));
    expect(await spentOf(s, runId)).toBeNull();
  });
});
