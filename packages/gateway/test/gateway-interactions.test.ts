import type { AgentRef, GatewayEvent } from '@kramahq/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  A2AGateway,
  decodeInteraction,
  replyParts,
  type GatewayOptions,
  type InteractionRequest,
} from '../src/index.js';
import { FakeA2A, artifact, status, task, text } from './fixtures/fake-a2a.js';

/**
 * Permission prompts and questions as the wrappers put them on the wire (`urn:a2a-wrapper:interaction:v1`, from
 * @a2a-wrapper/core 3.2 `renderInteraction`), and the structured reply, read through the gateway in both protocol versions.
 */
const servers: FakeA2A[] = [];
let version: '1.0' | '0.3' = '1.0';
const fake = async () => {
  const s = await new FakeA2A({ version }).start();
  servers.push(s);
  return s;
};
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

const ref = (s: FakeA2A): AgentRef => ({
  id: 'agt_1',
  url: s.url,
  role: 'developer',
  backend: 'a2a-claude',
});
const drain = async (it: AsyncIterable<GatewayEvent>): Promise<GatewayEvent[]> => {
  const out: GatewayEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
};

// ---- what a wrapper sends -------------------------------------------------------------------------------------------
/** a2a-claude, `Bash`: the payload of the data part. */
const permission = {
  version: 1,
  interactionId: 'int_1',
  interaction: {
    id: 'int_1',
    kind: 'permission',
    title: 'Use Bash',
    description: 'Claude wants to run a command',
    subject: {
      tool: 'Bash',
      action: 'execute',
      command: 'npm test',
      resources: ['/work/app'],
      risk: 'high',
    },
    options: [
      { id: 'allow', label: 'Allow', kind: 'allow_once', scope: 'call' },
      { id: 'reject', label: 'Deny', kind: 'reject_once', allowsFeedback: true },
    ],
    replyCode: 'K7M2',
    expiresAt: '2026-12-15T12:10:00.000Z',
  },
};
/** `AskUserQuestion`: option ids are the zero-based positions, question ids `q0`, `q1`. */
const question = {
  version: 1,
  interactionId: 'int_2',
  interaction: {
    id: 'int_2',
    kind: 'question',
    title: 'Claude has a question',
    questions: [
      {
        id: 'q0',
        header: 'Database',
        prompt: 'Which database should the tests use?',
        options: [
          { id: '0', label: 'SQLite', description: 'In memory' },
          { id: '1', label: 'Postgres' },
        ],
        multi: false,
        allowFreeform: true,
      },
    ],
  },
};

/** The status the wrapper parks the task with: the text rendering and the data part, on the message of the status. */
const ask = (payload: unknown, o: { snapshot?: boolean } = {}) => {
  const st = {
    state: 'input-required',
    message: {
      kind: 'message',
      messageId: 'm_ask',
      role: 'agent',
      parts: [
        { kind: 'text', text: 'Use Bash\nCommand: npm test\n1. Allow\n2. Deny\nReply `1 K7M2`.' },
        { kind: 'data', data: payload },
      ],
      extensions: ['urn:a2a-wrapper:interaction:v1'],
    },
  };
  return o.snapshot
    ? task('input-required', { status: st })
    : { ...status('input-required', { final: true }), status: st };
};

describe('decodeInteraction', () => {
  const parts = (payload: unknown) => [{ kind: 'data', data: payload }];

  it('reads a permission request', () => {
    expect(decodeInteraction({ status: { message: { parts: parts(permission) } } })).toEqual({
      id: 'int_1',
      kind: 'permission',
      title: 'Use Bash',
      text: 'Claude wants to run a command',
      tool: {
        name: 'Bash',
        input: { action: 'execute', command: 'npm test', resources: ['/work/app'], risk: 'high' },
      },
      risk: 'high',
      options: [
        { id: 'allow', label: 'Allow', kind: 'allow_once', scope: 'call' },
        { id: 'reject', label: 'Deny', kind: 'reject_once', allowsFeedback: true },
      ],
      replyCode: 'K7M2',
      expiresAt: '2026-12-15T12:10:00.000Z',
      raw: permission,
    });
  });

  it('reads a question with its choices', () => {
    const r = decodeInteraction(parts(question))!;
    expect(r).toMatchObject({ id: 'int_2', kind: 'question', options: [] });
    expect(r.questions).toEqual([
      {
        id: 'q0',
        header: 'Database',
        prompt: 'Which database should the tests use?',
        options: [
          { id: '0', label: 'SQLite', description: 'In memory' },
          { id: '1', label: 'Postgres' },
        ],
        multi: false,
        allowFreeform: true,
      },
    ]);
  });

  it('accepts an event, a status, a message and a list of parts', () => {
    const msg = { parts: parts(permission) };
    for (const input of [
      ask(permission),
      ask(permission, { snapshot: true }),
      { message: msg },
      msg,
      msg.parts,
    ])
      expect(decodeInteraction(input)?.id).toBe('int_1');
  });

  it('names an MCP call by its tool and keeps the server in the input', () => {
    const p = {
      version: 1,
      interactionId: 'i',
      interaction: {
        id: 'i',
        kind: 'permission',
        title: 'Use vault/get',
        subject: { action: 'mcp', mcpServer: 'vault', mcpTool: 'get', risk: 'medium' },
        options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }],
      },
    };
    expect(decodeInteraction(parts(p))).toMatchObject({
      tool: { name: 'get', input: { action: 'mcp', mcpServer: 'vault', risk: 'medium' } },
      risk: 'medium',
    });
  });

  it('reads a sign-in and keeps a kind it does not know', () => {
    const auth = decodeInteraction(
      parts({
        version: 1,
        interactionId: 'a',
        interaction: {
          id: 'a',
          kind: 'auth',
          title: 'Sign in',
          auth: { service: 'GitHub', url: 'https://example.com/device', userCode: 'WXYZ' },
        },
      }),
    );
    expect(auth).toMatchObject({
      kind: 'auth',
      auth: { service: 'GitHub', url: 'https://example.com/device', userCode: 'WXYZ' },
    });
    const other = decodeInteraction(
      parts({
        version: 1,
        interactionId: 'x',
        interaction: { id: 'x', kind: 'poll', title: 'Pick' },
      }),
    );
    expect(other).toMatchObject({ id: 'x', kind: 'poll', options: [] });
  });

  it('leaves out what cannot be answered or read', () => {
    const wrap = (interaction: unknown, extra: Record<string, unknown> = {}) =>
      parts({ version: 1, interactionId: 'z', interaction, ...extra });
    const opts = [{ id: 'a', label: 'A', kind: 'allow_once' }];
    expect(decodeInteraction(undefined)).toBeUndefined();
    expect(
      decodeInteraction({ status: { message: { parts: [{ kind: 'text', text: 'hi' }] } } }),
    ).toBeUndefined();
    expect(decodeInteraction(parts('nope'))).toBeUndefined();
    expect(
      decodeInteraction(wrap({ kind: 'permission', options: opts }, { interactionId: undefined })),
    ).toBeUndefined(); // no id
    expect(decodeInteraction(wrap({ id: 'z', options: opts }))).toBeUndefined(); // no kind
    expect(decodeInteraction(wrap({ id: 'z', kind: 'permission' }))).toBeUndefined(); // nothing to choose
    expect(
      decodeInteraction(wrap({ id: 'z', kind: 'permission', options: [{ id: 'a' }] })),
    ).toBeUndefined(); // option without label
    expect(decodeInteraction(wrap({ id: 'z', kind: 'question', questions: [] }))).toBeUndefined();
    expect(decodeInteraction(wrap({ id: 'z', kind: 'form' }))).toBeUndefined();
    expect(decodeInteraction(wrap({ id: 'z', kind: 'auth', auth: {} }))).toBeUndefined();
    expect(
      decodeInteraction(wrap({ id: 'z', kind: 'permission', options: opts }, { version: 2 })),
    ).toBeUndefined();
  });

  it('falls back to the payload id when the interaction has none', () => {
    const p = {
      version: 1,
      interactionId: 'only_outer',
      interaction: { kind: 'permission', title: 't', options: [{ id: 'a', label: 'A' }] },
    };
    expect(decodeInteraction(parts(p))?.id).toBe('only_outer');
  });
});

describe('replyParts', () => {
  const base = { taskId: 't', interactionId: 'int_1' };
  it('is one data part naming the interaction', () => {
    expect(replyParts({ ...base, optionId: 'allow' })).toEqual([
      { data: { interactionId: 'int_1', optionId: 'allow' }, mediaType: 'application/json' },
    ]);
    expect(replyParts({ ...base, optionId: 'reject', text: 'not that one' })).toEqual([
      {
        data: { interactionId: 'int_1', optionId: 'reject', feedback: 'not that one' },
        mediaType: 'application/json',
      },
    ]);
    expect(replyParts({ ...base, answers: { q0: { optionIds: ['1'] } } })).toEqual([
      {
        data: { interactionId: 'int_1', answers: { q0: { optionIds: ['1'] } } },
        mediaType: 'application/json',
      },
    ]);
    expect(replyParts({ ...base, values: { name: 'x' } })[0]).toMatchObject({
      data: { values: { name: 'x' } },
    });
    expect(replyParts({ ...base, declined: true })[0]).toMatchObject({ data: { declined: true } });
    expect(replyParts({ ...base, dismissed: true })[0]).toMatchObject({
      data: { dismissed: true },
    });
  });

  it('sends text alone as a text reply', () => {
    expect(replyParts({ ...base, text: '1 K7M2' })).toEqual([
      { text: '1 K7M2', mediaType: 'text/plain' },
    ]);
  });

  it('refuses an empty reply', () => {
    expect(() => replyParts(base)).toThrow(TypeError);
  });
});

describe.each(['1.0', '0.3'] as const)('against an A2A %s agent', (v) => {
  beforeEach(() => {
    version = v;
  });

  const seen: {
    taskId: string;
    contextId?: string;
    request: InteractionRequest;
    backend: string;
  }[] = [];
  const gateway = (o: GatewayOptions = {}) => {
    seen.length = 0;
    return new A2AGateway({
      onInteraction: (e) => seen.push({ ...e, backend: e.agent.backend }),
      ...o,
    });
  };
  const last = (evs: GatewayEvent[]) => evs.at(-1) as Extract<GatewayEvent, { kind: 'state' }>;

  describe('a request from the agent', () => {
    it('is decoded and handed to onInteraction before the state that carries it', async () => {
      const s = (await fake()).queue({ frames: [task('working'), ask(permission)] });
      const order: string[] = [];
      const g = gateway({ onInteraction: () => order.push('callback') });
      const evs: GatewayEvent[] = [];
      for await (const e of g.send(ref(s), { text: 'run the tests' })) {
        order.push(e.kind === 'state' ? e.state : e.kind);
        evs.push(e);
      }
      expect(order).toEqual(['working', 'callback', 'input_required']);
      // The state event is the one it always was, plus the structured request for the engine.
      const state = last(evs);
      expect(state).toEqual({
        kind: 'state',
        state: 'input_required',
        taskId: 'task_1',
        contextId: 'ctx_1',
        text: expect.stringContaining('Use Bash'),
        interaction: {
          id: 'int_1',
          kind: 'permission',
          title: 'Use Bash',
          text: 'Claude wants to run a command',
          tool: {
            name: 'Bash',
            input: {
              action: 'execute',
              command: 'npm test',
              resources: ['/work/app'],
              risk: 'high',
            },
          },
          risk: 'high',
          options: [
            { id: 'allow', label: 'Allow', kind: 'allow_once' },
            { id: 'reject', label: 'Deny', kind: 'reject_once', allowsFeedback: true },
          ],
          expiresAt: '2026-12-15T12:10:00.000Z',
        },
      });
    });

    it('carries a question on the state event too, and nothing for a plain text question', async () => {
      const s = (await fake()).queue(
        { frames: [task('working'), ask(question)] },
        {
          frames: [
            task('working'),
            status('input-required', { text: 'Which branch?', final: true }),
          ],
        },
      );
      const asked = last(await drain(gateway().send(ref(s), { text: 'go' })));
      expect(asked.interaction).toMatchObject({ id: 'int_2', kind: 'question', options: [] });
      expect(asked.interaction?.questions?.[0]).toMatchObject({ id: 'q0', allowFreeform: true });
      const plain = last(await drain(gateway().send(ref(s), { text: 'go' })));
      expect(plain.interaction).toBeUndefined();
      expect('interaction' in plain).toBe(false);
    });

    it('reports the task, the context, the agent and the decoded request', async () => {
      const s = (await fake()).queue({ frames: [task('working'), ask(permission)] });
      await drain(gateway().send(ref(s), { text: 'go' }));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        taskId: 'task_1',
        contextId: 'ctx_1',
        backend: 'a2a-claude',
        request: {
          id: 'int_1',
          kind: 'permission',
          title: 'Use Bash',
          tool: { name: 'Bash' },
          options: [
            { id: 'allow', kind: 'allow_once' },
            { id: 'reject', kind: 'reject_once' },
          ],
          replyCode: 'K7M2',
        },
      });
    });

    it('reports a question the same way', async () => {
      const s = (await fake()).queue({ frames: [task('working'), ask(question)] });
      await drain(gateway().send(ref(s), { text: 'go' }));
      expect(seen[0]!.request).toMatchObject({ id: 'int_2', kind: 'question' });
      expect(seen[0]!.request.questions?.[0]?.options.map((o) => o.id)).toEqual(['0', '1']);
    });

    it('is reported once when the same request arrives as a snapshot too', async () => {
      const s = (await fake()).queue({
        frames: [task('working'), ask(permission), ask(permission, { snapshot: true })],
      });
      const evs = await drain(gateway().send(ref(s), { text: 'go' }));
      expect(seen).toHaveLength(1);
      expect(evs.filter((e) => e.kind === 'state' && e.state === 'input_required')).toHaveLength(2);
    });

    it('is read from a task that is returned in one piece', async () => {
      const s = (await fake()).queue({ frames: [ask(permission, { snapshot: true })] });
      await drain(gateway().send(ref(s), { text: 'go' }));
      expect(seen[0]!.request.id).toBe('int_1');
    });

    it('does not call back for a status without a request, or for another state', async () => {
      const s = (await fake()).queue({
        frames: [
          task('working'),
          status('input-required', { text: 'What is the branch name?', final: true }),
        ],
      });
      const evs = await drain(gateway().send(ref(s), { text: 'go' }));
      expect(seen).toEqual([]);
      expect(last(evs)).toMatchObject({
        state: 'input_required',
        text: 'What is the branch name?',
      });
      // A data part on a working status is not a request.
      const s2 = (await fake()).queue({
        frames: [{ ...ask(permission), status: { ...ask(permission).status, state: 'working' } }],
      });
      await drain(gateway().send(ref(s2), { text: 'go' }));
      expect(seen).toEqual([]);
    });

    it('is ignored when malformed, and the stream goes on', async () => {
      const broken = {
        version: 1,
        interactionId: 'bad',
        interaction: { kind: 'permission', title: 'no options' },
      };
      const s = (await fake()).queue({
        frames: [
          task('working'),
          ask(broken),
          ask({ junk: true }),
          status('working'),
          artifact('response', [text('done')], { lastChunk: true }),
          status('completed', { final: true }),
        ],
      });
      const evs = await drain(gateway().send(ref(s), { text: 'go' }));
      expect(seen).toEqual([]);
      expect(
        evs.filter((e) => e.kind === 'state').map((e) => (e as { state: string }).state),
      ).toEqual(['working', 'input_required', 'input_required', 'working', 'completed']);
      expect(evs.some((e) => e.kind === 'artifact')).toBe(true);
    });

    it('does not break the stream when the callback throws or rejects', async () => {
      const s = (await fake()).queue(
        { frames: [task('working'), ask(permission)] },
        { frames: [task('working'), ask(permission)] },
      );
      const boom = vi.fn(() => {
        throw new Error('callback failed');
      });
      const evs = await drain(new A2AGateway({ onInteraction: boom }).send(ref(s), { text: 'go' }));
      expect(boom).toHaveBeenCalledTimes(1);
      expect(last(evs)).toMatchObject({ state: 'input_required' });
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      const evs2 = await drain(
        new A2AGateway({ onInteraction: () => Promise.reject(new Error('later')) }).send(ref(s), {
          text: 'go',
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      process.off('unhandledRejection', unhandled);
      expect(unhandled).not.toHaveBeenCalled();
      expect(last(evs2)).toMatchObject({ state: 'input_required' });
    });

    it('still reads the older x-access-request, which is not an interaction', async () => {
      const s = (await fake()).queue({
        frames: [
          task('working'),
          status('input-required', {
            final: true,
            text: 'May I read /etc/hosts?',
            metadata: { 'x-access-request': { path: '/etc/hosts', mode: 'read' } },
          }),
        ],
      });
      const evs = await drain(gateway().send(ref(s), { text: 'go' }));
      expect(last(evs)).toMatchObject({
        state: 'input_required',
        request: { type: 'access', path: '/etc/hosts', mode: 'read' },
      });
      expect(seen).toEqual([]);
    });

    it('is reported when the task is followed with subscribe', async () => {
      const s = (await fake()).queue({ frames: [ask(permission, { snapshot: true })] });
      const g = gateway();
      // The fake answers a resubscribe from the queue like a send, so the snapshot is the first frame.
      await drain(g.subscribe(ref(s), 'task_1')).catch(() => undefined);
      expect(seen.map((x) => x.request.id)).toEqual(['int_1']);
    });
  });

  describe('replyInteraction', () => {
    const send = async (frames: unknown[]) => {
      const s = (await fake()).queue(
        { frames: [task('working'), ask(permission)] as never },
        { frames: frames as never },
      );
      const g = gateway();
      await drain(g.send(ref(s), { text: 'run the tests' }));
      return { s, g };
    };
    const stale = ask(permission, { snapshot: true });
    const finish = [
      status('working'),
      artifact('response', [text('tests passed')], { lastChunk: true }),
      status('completed', { final: true }),
    ];

    it('sends the structured reply on the waiting task', async () => {
      const { s, g } = await send([stale, ...finish]);
      await drain(
        g.replyInteraction(ref(s), {
          taskId: 'task_1',
          contextId: 'ctx_1',
          interactionId: 'int_1',
          optionId: 'allow',
          messageId: 'msg_reply',
        }),
      );
      expect(s.methods()).toEqual(['message/stream', 'message/stream']);
      const wire = s.calls[1]!.wireParams.message as Record<string, unknown>;
      if (v === '1.0') {
        expect(wire).toEqual({
          messageId: 'msg_reply',
          role: 'ROLE_USER',
          taskId: 'task_1',
          contextId: 'ctx_1',
          extensions: ['urn:a2a-wrapper:interaction:v1'],
          parts: [
            { data: { interactionId: 'int_1', optionId: 'allow' }, mediaType: 'application/json' },
          ],
        });
      } else {
        expect(wire).toMatchObject({
          messageId: 'msg_reply',
          role: 'user',
          taskId: 'task_1',
          contextId: 'ctx_1',
          parts: [{ kind: 'data', data: { interactionId: 'int_1', optionId: 'allow' } }],
        });
      }
      // The same, read the way every test reads a request.
      expect(s.calls[1]!.params.message).toMatchObject({
        taskId: 'task_1',
        contextId: 'ctx_1',
        parts: [{ kind: 'data', data: { interactionId: 'int_1', optionId: 'allow' } }],
      });
    });

    it('yields the events of the continued task like send does', async () => {
      const { s, g } = await send([stale, ...finish]);
      const evs = await drain(
        g.replyInteraction(ref(s), {
          taskId: 'task_1',
          contextId: 'ctx_1',
          interactionId: 'int_1',
          optionId: 'allow',
        }),
      );
      expect(evs.map((e) => (e.kind === 'state' ? e.state : e.kind))).toEqual([
        'working',
        'artifact',
        'completed',
      ]);
      expect(evs.find((e) => e.kind === 'artifact')).toMatchObject({
        name: 'response',
        bytes: new TextEncoder().encode('tests passed'),
      });
      expect(last(evs)).toMatchObject({ state: 'completed', taskId: 'task_1', contextId: 'ctx_1' });
    });

    it('reply is the engine port name for replyInteraction', async () => {
      const { s, g } = await send([stale, ...finish]);
      const evs = await drain(
        g.reply(ref(s), {
          taskId: 'task_1',
          contextId: 'ctx_1',
          interactionId: 'int_1',
          optionId: 'reject',
          text: 'not that one',
        }),
      );
      expect(s.calls[1]!.params.message).toMatchObject({
        taskId: 'task_1',
        parts: [
          {
            kind: 'data',
            data: { interactionId: 'int_1', optionId: 'reject', feedback: 'not that one' },
          },
        ],
      });
      expect(last(evs)).toMatchObject({ state: 'completed' });
    });

    it('reply carries the next request on its state event', async () => {
      const { s, g } = await send([stale, status('working'), ask(question)]);
      const evs = await drain(
        g.reply(ref(s), { taskId: 'task_1', interactionId: 'int_1', optionId: 'allow' }),
      );
      expect(last(evs).interaction).toMatchObject({ id: 'int_2', kind: 'question' });
    });

    it('does not take the stored task, which still shows the answered request, for a new one', async () => {
      const { s, g } = await send([stale, ...finish]);
      expect(seen).toHaveLength(1);
      await drain(
        g.replyInteraction(ref(s), { taskId: 'task_1', interactionId: 'int_1', optionId: 'allow' }),
      );
      expect(seen).toHaveLength(1);
    });

    it('reports the next request of the same task', async () => {
      const { s, g } = await send([stale, status('working'), ask(question)]);
      const evs = await drain(
        g.replyInteraction(ref(s), { taskId: 'task_1', interactionId: 'int_1', optionId: 'allow' }),
      );
      expect(seen.map((x) => x.request.id)).toEqual(['int_1', 'int_2']);
      expect(last(evs)).toMatchObject({ state: 'input_required' });
    });

    it('sends answers to a question and a text reply as they are', async () => {
      const s = (await fake()).queue({ frames: finish as never }, { frames: finish as never });
      const g = gateway();
      await drain(
        g.replyInteraction(ref(s), {
          taskId: 'task_1',
          interactionId: 'int_2',
          answers: { q0: { optionIds: ['1'] } },
        }),
      );
      await drain(
        g.replyInteraction(ref(s), { taskId: 'task_1', interactionId: 'int_1', text: '1 K7M2' }),
      );
      expect(s.calls[0]!.params.message).toMatchObject({
        parts: [{ data: { interactionId: 'int_2', answers: { q0: { optionIds: ['1'] } } } }],
      });
      expect((s.calls[1]!.params.message as { parts: unknown[] }).parts).toEqual([
        expect.objectContaining({ kind: 'text', text: '1 K7M2' }),
      ]);
    });

    it('does not send anything for an empty reply', async () => {
      const s = await fake();
      await expect(
        drain(
          new A2AGateway().replyInteraction(ref(s), { taskId: 'task_1', interactionId: 'int_1' }),
        ),
      ).rejects.toThrow(TypeError);
      expect(s.calls).toEqual([]);
    });

    it('leaves a task whose stream ends without an answer to the usual failure', async () => {
      const { s, g } = await send([stale]);
      const evs = await drain(
        g.replyInteraction(ref(s), { taskId: 'task_1', interactionId: 'int_1', optionId: 'allow' }),
      );
      expect(last(evs)).toMatchObject({
        state: 'failed',
        taskId: 'task_1',
        text: 'The agent closed the stream without a final state',
      });
    });
  });
});
