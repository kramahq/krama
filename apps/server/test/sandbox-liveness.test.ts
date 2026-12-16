import { describe, expect, it } from 'vitest';
import { sandboxLiveness } from '../src/agents/liveness.js';

const T0 = Date.parse('2026-12-16T10:00:00Z');
const MIN = 60_000;

const rig = (status: string | undefined, lease?: { expiresAt: string }) => {
  let now = T0 + 60 * MIN;
  const live = sandboxLiveness({
    knows: (o) => o !== 'org_other',
    status: async () => status,
    isTerminal: (s) => s === 'completed' || s === 'failed' || s === 'canceled',
    lease: async () => lease as never,
    now: () => new Date(now),
  });
  return { live, tick: (ms: number) => (now += ms) };
};
const sandbox = { orgId: 'org_a', runId: 'run_1', createdAt: T0 };

describe('whether a sandbox is still wanted, from the shared state', () => {
  it('is an orphan when its run ended or does not exist, and not otherwise because of who holds it', async () => {
    expect(await rig('completed').live(sandbox)).toBe(false);
    expect(await rig(undefined).live(sandbox)).toBe(false);
    expect(await rig('awaiting_decision').live(sandbox)).toBe(true);
    expect(await rig('paused').live(sandbox)).toBe(true);
  });

  it('keeps a run another server holds, and one that has just lost its server', async () => {
    const held = { expiresAt: new Date(T0 + 61 * MIN).toISOString() };
    expect(await rig('running', held).live(sandbox)).toBe(true);
    // A young sandbox: its server may be changing; no judgement yet.
    expect(await rig('running').live({ ...sandbox, createdAt: T0 + 55 * MIN })).toBe(true);
  });

  it('lets go of a driven run that has had no live lease for longer than the grace period', async () => {
    expect(await rig('running').live(sandbox)).toBe(false);
    expect(await rig('planning', { expiresAt: new Date(T0).toISOString() }).live(sandbox)).toBe(
      false,
    );
  });

  it('does not judge an organisation it does not hold', async () => {
    expect(await rig('completed').live({ ...sandbox, orgId: 'org_other' })).toBe(true);
  });
});
