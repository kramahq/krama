import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FakeClock,
  InMemoryEventLog,
  SequentialIds,
  StaticSecretResolver,
} from '@kramahq/engine/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { BackendRegistry, ProcessAgentRuntime } from '@kramahq/agent-runtime';
import { A2AGateway } from '@kramahq/gateway';
import { definition } from './smoke-fixture.js';

/**
 * Real-wrapper smoke test. Costs a few tokens, so it never runs in default CI.
 *
 *   KRAMA_SMOKE=1 KRAMA_SMOKE_BACKEND=a2a-codex pnpm -F @kramahq/server test -- smoke
 *
 * Install the exact wrapper version shown in its backend descriptor. Codex accepts either
 * OPENAI_API_KEY or `codex login`; Copilot accepts `GITHUB_TOKEN` or an authenticated `gh` CLI.
 */
const enabled = process.env.KRAMA_SMOKE === '1';
const backend = process.env.KRAMA_SMOKE_BACKEND ?? 'a2a-claude';

describe.skipIf(!enabled)(`smoke: ${backend}`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'krama smoke '));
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

  it('starts the real wrapper, answers a prompt over A2A, reports usage when available, and stops cleanly', async () => {
    const def = definition(
      {},
      {
        backend: {
          wrapper: backend,
          ...(process.env.KRAMA_SMOKE_MODEL ? { model: process.env.KRAMA_SMOKE_MODEL } : {}),
          options:
            backend === 'a2a-codex'
              ? {
                  skipGitRepoCheck: true,
                  ...(process.env.KRAMA_SMOKE_CODEX_PATH
                    ? { codexPathOverride: process.env.KRAMA_SMOKE_CODEX_PATH }
                    : {}),
                }
              : {},
        },
      },
    );
    const agent = await runtime.spawn({
      definition: def,
      workspace: { mode: 'isolated', key: 'smoke' },
    });
    expect(agent.status).toBe('idle');

    const gw = new A2AGateway();
    const events = [];
    for await (const e of gw.send(runtime.ref(agent.id)!, {
      text: 'Reply with exactly the single word: pong',
      timeoutMs: 150_000,
    }))
      events.push(e);

    const last = events.filter((e) => e.kind === 'state').at(-1);
    // A failed run says why (the agent's own text, code and whether a retry may help); print it before the check hides it.
    if (last?.kind === 'state' && last.state !== 'completed')
      console.log(`[smoke] ${backend}: ended ${JSON.stringify(last)}`);
    expect(last).toMatchObject({ state: 'completed' });
    const answer = events
      .filter((e) => e.kind === 'artifact')
      .map((e) => (e.kind === 'artifact' && e.bytes ? new TextDecoder().decode(e.bytes) : ''))
      .join(' ')
      .toLowerCase();
    expect(answer).toContain('pong');
    console.log(
      `[smoke] ${backend}: ${events.length} events, usage=${JSON.stringify(events.find((e) => e.kind === 'usage') ?? 'not reported')}`,
    );

    await runtime.stop(agent.id);
    expect(runtime.get(agent.id)?.status).toBe('stopped');
  }, 240_000);
});
