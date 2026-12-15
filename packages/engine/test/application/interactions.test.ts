import { describe, expect, it } from 'vitest';
import type { AgentInteraction, AgentRef, GatewayEvent } from '../../src/index.js';
import { priya, setup } from './helpers.js';

const agent: AgentRef = {
  id: 'agt_1',
  url: 'http://127.0.0.1:1',
  role: 'author',
  backend: 'a2a-claude',
};

const permission = (id = 'int_1', extra: Partial<AgentInteraction> = {}): AgentInteraction => ({
  id,
  kind: 'permission',
  title: 'Use Write',
  tool: { name: 'Write', input: { file_path: 'a.txt' } },
  risk: 'medium',
  options: [
    { id: 'allow', label: 'Allow', kind: 'allow_once' },
    { id: 'reject', label: 'Deny', kind: 'reject_once', allowsFeedback: true },
  ],
  ...extra,
});
const asks = (it: AgentInteraction): GatewayEvent[] => [
  { kind: 'state', state: 'working', taskId: 't1', contextId: 'ctx_1' },
  { kind: 'state', state: 'input_required', taskId: 't1', contextId: 'ctx_1', interaction: it },
];
const done = (text = 'done'): GatewayEvent[] => [
  { kind: 'state', state: 'working', taskId: 't1', contextId: 'ctx_1' },
  {
    kind: 'artifact',
    name: 'response',
    mediaType: 'text/plain',
    bytes: new TextEncoder().encode(text),
  },
  { kind: 'state', state: 'completed', taskId: 't1', contextId: 'ctx_1' },
];

const started = async () => {
  const h = setup();
  const run = await h.engine.runs.create({ packId: 'pack_demo', input: {} }, priya);
  await h.engine.runs.plan(run.id);
  return { h, run };
};
type H = Awaited<ReturnType<typeof started>>['h'];
const delegate = (h: H, runId: string) =>
  h.engine.steps.delegate({ runId, phaseId: 'draft', agent, text: 'go' });
/** The nth pending decision of the run, waiting for it to appear. */
const pending = async (h: H, runId: string, n = 0) => {
  for (let i = 0; i < 300; i++) {
    const items = (await h.p.store.decisions.list({ runId, status: ['pending'] })).items;
    if (items[n]) return items[n]!.value.decision;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('no decision appeared');
};
const runStatus = async (h: H, runId: string) =>
  (await h.p.store.runs.get(runId))!.value.run.status;

describe('an agent prompt becomes a Decision', () => {
  it('permission: allow resolves the Decision, answers the agent and the step completes', async () => {
    const { h, run } = await started();
    h.p.gateway.queue('author', asks(permission()));
    h.p.gateway.queueReply('author', done());
    const delegating = delegate(h, run.id);

    const d = await pending(h, run.id);
    expect(d).toMatchObject({
      kind: 'consent',
      title: 'Use Write',
      subject: { type: 'agent_interaction', id: 'int_1' },
    });
    expect(d.question).toContain('`Write`');
    expect(d.question).toContain('a.txt');
    expect(d.question).toContain('Risk: medium');
    expect(d.options.map((o) => [o.id, o.style])).toEqual([
      ['allow', 'primary'],
      ['reject', 'danger'],
    ]);
    expect(d.deadline).toBeUndefined();
    expect(await runStatus(h, run.id)).toBe('awaiting_decision');
    expect((await h.p.store.steps.listByRun(run.id))[0]!.status).toBe('input_required');

    await h.engine.decisions.resolve(d.id, { optionId: 'allow' }, priya);
    const r = await delegating;
    expect(r).toMatchObject({ status: 'completed', answer: 'done' });
    expect(h.p.gateway.sent).toHaveLength(1);
    expect(h.p.gateway.replies).toHaveLength(1);
    expect(h.p.gateway.replies[0]!.answer).toEqual({
      taskId: 't1',
      contextId: 'ctx_1',
      interactionId: 'int_1',
      optionId: 'allow',
    });
    expect(await runStatus(h, run.id)).toBe('running');
  });

  it('reject: the agent is told, and the step follows what the agent does next', async () => {
    const { h, run } = await started();
    h.p.gateway.queue('author', asks(permission()));
    h.p.gateway.queueReply('author', [
      { kind: 'state', state: 'failed', taskId: 't1', text: 'Could not write without permission' },
    ]);
    const delegating = delegate(h, run.id);
    const d = await pending(h, run.id);
    await h.engine.decisions.resolve(d.id, { optionId: 'reject', input: 'not that file' }, priya);
    const r = await delegating;
    expect(r).toMatchObject({ status: 'failed', error: 'Could not write without permission' });
    expect(h.p.gateway.replies[0]!.answer).toMatchObject({
      optionId: 'reject',
      text: 'not that file',
    });
    expect(await runStatus(h, run.id)).toBe('running');
  });

  it('expiry: Krama expires before the wrapper does, declines for the agent and the run carries on', async () => {
    const { h, run } = await started();
    const expiresAt = new Date(h.p.clock.now().getTime() + 10 * 60_000).toISOString();
    h.p.gateway.queue('author', asks(permission('int_1', { expiresAt })));
    h.p.gateway.queueReply('author', done('went on without'));
    const delegating = delegate(h, run.id);
    const d = await pending(h, run.id);
    // Thirty seconds before the wrapper gives up.
    expect(d.deadline).toBe(new Date(Date.parse(expiresAt) - 30_000).toISOString());
    expect(d.onTimeout).toBe('expire');

    h.p.clock.advance(10 * 60_000);
    expect(await h.engine.decisions.sweepExpired()).toEqual([d.id]);
    const r = await delegating;
    expect(r).toMatchObject({ status: 'completed', answer: 'went on without' });
    expect(h.p.gateway.replies[0]!.answer).toMatchObject({
      optionId: 'reject',
      text: 'Nobody answered in time.',
    });
    expect((await h.p.store.decisions.get(d.id))!.value.decision.status).toBe('expired');
    expect(await runStatus(h, run.id)).toBe('running');
  });

  it('expiry with no reject option declines plainly', async () => {
    const { h, run } = await started();
    const expiresAt = new Date(h.p.clock.now().getTime() + 60_000).toISOString();
    h.p.gateway.queue(
      'author',
      asks(
        permission('int_1', {
          expiresAt,
          options: [{ id: 'ok', label: 'OK', kind: 'allow_once' }],
        }),
      ),
    );
    const delegating = delegate(h, run.id);
    await pending(h, run.id);
    h.p.clock.advance(60_000);
    await h.engine.decisions.sweepExpired();
    await delegating;
    expect(h.p.gateway.replies[0]!.answer).toMatchObject({ declined: true });
    expect(h.p.gateway.replies[0]!.answer.optionId).toBeUndefined();
  });

  it('two prompts in a row raise two Decisions, one after the other', async () => {
    const { h, run } = await started();
    h.p.gateway.queue('author', asks(permission('int_1')));
    h.p.gateway.queueReply('author', asks(permission('int_2')), done('both'));
    const delegating = delegate(h, run.id);
    const first = await pending(h, run.id);
    await h.engine.decisions.resolve(first.id, { optionId: 'allow' }, priya);
    const second = await pending(h, run.id);
    expect(second.id).not.toBe(first.id);
    expect(second.subject).toMatchObject({ id: 'int_2' });
    await h.engine.decisions.resolve(second.id, { optionId: 'allow' }, priya);
    expect(await delegating).toMatchObject({ status: 'completed', answer: 'both' });
    expect(h.p.gateway.replies.map((r) => r.answer.interactionId)).toEqual(['int_1', 'int_2']);
  });

  it('stops an agent that keeps asking: the 26th prompt fails the step', async () => {
    const { h, run } = await started();
    h.p.gateway.queue('author', asks(permission('int_0')));
    for (let i = 1; i <= 25; i++) h.p.gateway.queueReply('author', asks(permission(`int_${i}`)));
    const delegating = delegate(h, run.id);
    for (let i = 0; i < 25; i++) {
      const d = await pending(h, run.id);
      await h.engine.decisions.resolve(d.id, { optionId: 'allow' }, priya);
    }
    const r = await delegating;
    expect(r.status).toBe('failed');
    expect(r.error).toContain('more than 25 times');
    expect(h.p.gateway.replies).toHaveLength(25);
    expect(h.p.gateway.canceled).toEqual(['t1']);
    expect((await h.p.store.decisions.list({ runId: run.id })).items).toHaveLength(25);
  });

  it('a question with options maps them one to one', async () => {
    const { h, run } = await started();
    h.p.gateway.queue(
      'author',
      asks({
        id: 'q_1',
        kind: 'question',
        options: [],
        questions: [
          {
            id: 'auth',
            header: 'Auth',
            prompt: 'OAuth or API keys?',
            options: [
              { id: 'oauth', label: 'OAuth', description: 'Browser sign-in' },
              { id: 'keys', label: 'API keys' },
            ],
          },
        ],
      }),
    );
    h.p.gateway.queueReply('author', done());
    const delegating = delegate(h, run.id);
    const d = await pending(h, run.id);
    expect(d.kind).toBe('input');
    expect(d.title).toBe('Auth');
    expect(d.options.map((o) => o.id)).toEqual(['oauth', 'keys']);
    await h.engine.decisions.resolve(d.id, { optionId: 'keys' }, priya);
    expect((await delegating).status).toBe('completed');
    expect(h.p.gateway.replies[0]!.answer).toMatchObject({
      interactionId: 'q_1',
      answers: { auth: { optionIds: ['keys'] } },
    });
  });

  it('a free-text question goes through the Decision input as text', async () => {
    const { h, run } = await started();
    h.p.gateway.queue(
      'author',
      asks({
        id: 'q_2',
        kind: 'question',
        options: [],
        questions: [
          { id: 'name', prompt: 'What should it be called?', options: [], allowFreeform: true },
        ],
      }),
    );
    h.p.gateway.queueReply('author', done());
    const delegating = delegate(h, run.id);
    const d = await pending(h, run.id);
    expect(d.options).toHaveLength(1);
    expect(d.options[0]!.input).toMatchObject({ required: true, kind: 'text' });
    // The text is required: an empty answer is refused.
    await expect(
      h.engine.decisions.resolve(d.id, { optionId: d.options[0]!.id }, priya),
    ).rejects.toMatchObject({ code: 'input_required' });
    await h.engine.decisions.resolve(d.id, { optionId: d.options[0]!.id, input: 'Sparrow' }, priya);
    await delegating;
    expect(h.p.gateway.replies[0]!.answer).toMatchObject({
      answers: { name: { text: 'Sparrow' } },
    });
  });

  it('a prompt it cannot answer faithfully is left as it always was', async () => {
    const { h, run } = await started();
    h.p.gateway.queue(
      'author',
      asks({
        id: 'q_3',
        kind: 'question',
        options: [],
        questions: [
          { id: 'a', prompt: 'One?', options: [] },
          { id: 'b', prompt: 'Two?', options: [] },
        ],
      }),
    );
    const r = await delegate(h, run.id);
    expect(r.status).toBe('input_required');
    expect((await h.p.store.decisions.list({ runId: run.id })).items).toHaveLength(0);
    expect(h.p.gateway.replies).toHaveLength(0);
  });

  it('fails the step with a reason when the answer cannot be delivered', async () => {
    const { h, run } = await started();
    h.p.gateway.queue('author', asks(permission()));
    h.p.gateway.queueReply('author', () => {
      throw new Error('connection refused');
    });
    const delegating = delegate(h, run.id);
    const d = await pending(h, run.id);
    await h.engine.decisions.resolve(d.id, { optionId: 'allow' }, priya);
    const r = await delegating;
    expect(r.status).toBe('failed');
    expect(r.error).toBe('The answer could not be delivered to author: connection refused');
    expect((await h.p.store.steps.listByRun(run.id))[0]!.status).toBe('failed');
  });

  it('usage reported after the answer is counted like any other', async () => {
    const { h, run } = await started();
    h.p.gateway.queue('author', asks(permission()));
    h.p.gateway.queueReply('author', [
      {
        kind: 'usage',
        usage: [{ unit: 'tokens', amount: 120 } as never],
        cost: { amount: 0.5, currency: 'USD' } as never,
      },
      ...done(),
    ]);
    const delegating = delegate(h, run.id);
    await h.engine.decisions.resolve((await pending(h, run.id)).id, { optionId: 'allow' }, priya);
    const r = await delegating;
    expect(r.status).toBe('completed');
    expect(r.usage.length).toBeGreaterThan(0);
  });

  it('a gateway without reply, or an event without interaction, behaves as before', async () => {
    const { h, run } = await started();
    (h.p.gateway as { reply?: unknown }).reply = undefined;
    h.p.gateway.queue('author', asks(permission()));
    const r = await delegate(h, run.id);
    expect(r.status).toBe('input_required');
    expect((await h.p.store.decisions.list({ runId: run.id })).items).toHaveLength(0);
  });

  it('stopping the run while a prompt waits cancels the step and the agent task', async () => {
    const { h, run } = await started();
    h.p.gateway.queue('author', asks(permission()));
    const delegating = delegate(h, run.id);
    await pending(h, run.id);
    await h.engine.runs.stop(run.id, priya);
    const r = await delegating;
    expect(r).toMatchObject({ status: 'canceled', error: expect.stringContaining('run ended') });
    expect(h.p.gateway.canceled).toEqual(['t1']);
  });
});
