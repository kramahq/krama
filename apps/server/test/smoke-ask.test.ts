import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FakeClock,
  InMemoryEventLog,
  SequentialIds,
  StaticSecretResolver,
} from '@kramahq/engine/testing';
import type { GatewayEvent } from '@kramahq/engine';
import { afterAll, describe, expect, it } from 'vitest';
import { BackendRegistry, ProcessAgentRuntime } from '@kramahq/agent-runtime';
import { A2AGateway, type InteractionRequest } from '@kramahq/gateway';
import { definition } from './smoke-fixture.js';

/**
 * Real-wrapper check of the permission prompt round trip: the agent asks before it writes a file, Krama sees the request,
 * answers it, and the task carries on. Costs a few tokens, so it never runs in default CI.
 *
 *   KRAMA_SMOKE_ASK=1 KRAMA_SMOKE_BACKEND=a2a-claude pnpm -F @kramahq/server exec vitest run test/smoke-ask.test.ts
 *
 * Only for a backend that can ask (not a2a-codex). `KRAMA_SMOKE_ASK_ANSWER=reject` answers no instead.
 */
const enabled = process.env.KRAMA_SMOKE_ASK === '1';
const backend = process.env.KRAMA_SMOKE_BACKEND ?? 'a2a-claude';
const wanted = process.env.KRAMA_SMOKE_ASK_ANSWER === 'reject' ? 'reject' : 'allow';

describe.skipIf(!enabled)(`smoke, asking a person: ${backend}`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'krama ask '));
  const clock = new FakeClock();
  const runtime = new ProcessAgentRuntime({
    catalog: BackendRegistry.withBuiltins(),
    events: new InMemoryEventLog(clock),
    ids: new SequentialIds(),
    clock,
    secrets: new StaticSecretResolver(),
    dataDir: dir,
    ambientEnv: process.env,
    restart: { max: 0, backoffMs: 0 },
  });
  afterAll(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports the agent’s permission request, sends the answer, and the task finishes', async () => {
    const def = definition(
      {},
      {
        backend: {
          wrapper: backend,
          ...(process.env.KRAMA_SMOKE_MODEL ? { model: process.env.KRAMA_SMOKE_MODEL } : {}),
          // Claude only asks when its own permission mode leaves something to ask about.
          options: backend === 'a2a-claude' ? { permissionMode: 'default' } : {},
        },
      },
    );
    const agent = await runtime.spawn({
      definition: def,
      workspace: { mode: 'isolated', key: 'ask' },
      overrides: { interactions: { mode: 'ask' } },
    });
    const ref = runtime.ref(agent.id)!;

    const asked: { taskId: string; contextId?: string; request: InteractionRequest }[] = [];
    const gw = new A2AGateway({ onInteraction: (e) => asked.push(e) });
    const states: string[] = [];
    const follow = async (stream: AsyncIterable<GatewayEvent>) => {
      for await (const e of stream) if (e.kind === 'state') states.push(e.state);
    };

    await follow(
      gw.send(ref, {
        text: 'Create a file named krama-ask.txt in the current folder containing the word hello. Use your file writing tool, then say done.',
        timeoutMs: 150_000,
      }),
    );
    expect(states.at(-1)).toBe('input_required');
    expect(asked).toHaveLength(1);
    const { taskId, contextId, request } = asked[0]!;
    console.log(
      `[ask] ${backend}: kind=${request.kind} title=${JSON.stringify(request.title)} tool=${request.tool?.name} options=${request.options.map((o) => `${o.id}:${o.kind}`).join(',')} expiresAt=${request.expiresAt}`,
    );
    expect(request.kind).toBe('permission');
    const option =
      request.options.find((o) => o.kind === `${wanted}_once`) ??
      request.options.find((o) => o.id === wanted);
    expect(option).toBeDefined();

    // More than one prompt may follow (one per tool call); give the same answer to each, a few times at most.
    let next = { taskId, contextId, id: request.id };
    for (let i = 0; i < 4; i++) {
      await follow(
        gw.replyInteraction(ref, {
          taskId: next.taskId,
          ...(next.contextId ? { contextId: next.contextId } : {}),
          interactionId: next.id,
          optionId: option!.id,
          timeoutMs: 150_000,
        }),
      );
      if (states.at(-1) !== 'input_required') break;
      const again = asked.at(-1)!;
      next = { taskId: again.taskId, contextId: again.contextId, id: again.request.id };
    }
    console.log(`[ask] ${backend}: answered ${wanted}; states=${states.join('>')}`);
    expect(states.at(-1)).toBe('completed');

    await runtime.stop(agent.id);
  }, 400_000);
});
