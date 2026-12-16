/** A run records where each of its agents runs, and one that cannot be placed is refused with the reason. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { DomainError } from '@kramahq/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';
import { createKrama, type Krama } from '../src/index.js';

let krama: Krama;
let home: string;
const actor = { type: 'user', id: 'usr_me', name: 'Me' } as const;
const create = (placement?: object) =>
  krama.engine.runs.create(
    {
      packId: DEMO_PACK.id,
      input: { text: 'hi' },
      orchestrator: { delegation: 'krama' },
      ...(placement ? { placement } : {}),
    } as never,
    actor,
  );

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-place-run-'));
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({ home, packs: [DEMO_PACK], definitions: DEMO_DEFINITIONS, backends });
  vi.spyOn(krama.runner, 'start').mockResolvedValue(undefined as never);
}, 60_000);
afterAll(async () => {
  await krama?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 10 });
});

describe('placement on a run', () => {
  it('records where each agent runs and why', async () => {
    const run = await create();
    expect(run.placement?.agents['orchestrator']).toMatchObject({
      where: { type: 'runner', kind: 'inprocess', runnerId: 'rnr_inprocess' },
      requested: 'auto',
    });
    expect(run.placement?.agents['orchestrator']?.reason).toMatch(/^Runs on this server/);
    // The record comes back with the run.
    const again = (await krama.ports.store.runs.get(run.id))?.value.run;
    expect(again?.placement?.decidedAt).toBe(run.placement?.decidedAt);
  });

  it('refuses a run asked to go hosted where hosting is not set up, with the reason', async () => {
    const e = await create({ default: 'hosted' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe('placement_refused');
    expect((e as DomainError).message).toMatch(/not set up on this server|cannot run hosted/);
  });

  it('refuses a runner that is not there, and an agent the pack does not have', async () => {
    const gone = await create({ default: { runner: 'rnr_nope' } }).catch((x: unknown) => x);
    expect((gone as DomainError).code).toBe('placement_refused');
    const ghost = await create({ agents: { ghost: 'hosted' } }).catch((x: unknown) => x);
    expect((ghost as DomainError).code).toBe('invalid_option');
  });
});
