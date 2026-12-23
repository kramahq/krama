import { describe, expect, it } from 'vitest';
import { DomainError, type PlacementPlanner } from '../../src/index.js';
import { arjun, priya, setup } from './helpers.js';

const offline = {
  ok: false as const,
  runnerOffline: true,
  refusals: [
    { reason: 'no_place' as const, agents: ['a'], message: 'Your laptop is offline.', detail: '' },
  ],
};
const planner = (outcome: unknown): PlacementPlanner => ({
  plan: async () => ({ request: {}, outcome: outcome as never }),
});

describe('a run that cannot be placed only because a runner is offline', () => {
  const input = { text: 'notes' };
  it('is refused when a person starts it, with the reason', async () => {
    const { engine, p: ports } = setup();
    ports.placement = planner(offline);
    const e = await engine.runs.create({ packId: 'pack_demo', input }, priya).catch((x) => x);
    expect(e).toBeInstanceOf(DomainError);
    expect(e.code).toBe('placement_refused');
    expect(e.message).toContain('laptop is offline');
  });

  it('is created, unplaced, when a schedule or a webhook starts it', async () => {
    const { engine, p: ports } = setup();
    ports.placement = planner(offline);
    for (const type of ['schedule', 'webhook'] as const) {
      const run = await engine.runs.create({ packId: 'pack_demo', input }, arjun, {
        trigger: { type },
      });
      expect(run.placement).toBeUndefined();
    }
  });

  it('turns a schedule’s target into the placement request', async () => {
    const { engine, p: ports } = setup();
    const asked: unknown[] = [];
    ports.placement = {
      plan: async (i) => {
        asked.push(i.request);
        return { request: i.request ?? {}, outcome: { ok: true, agents: {}, warnings: [] } };
      },
    };
    const trigger = { type: 'schedule' as const };
    await engine.runs.create({ packId: 'pack_demo', input }, arjun, {
      trigger,
      target: { type: 'runner', runnerId: 'rnr_laptop' },
    });
    await engine.runs.create({ packId: 'pack_demo', input }, arjun, {
      trigger,
      target: { type: 'hosted' },
    });
    expect(asked).toEqual([{ default: { runner: 'rnr_laptop' } }, { default: 'hosted' }]);
  });

  it('still refuses a scheduled run that no runner could take, hook or not', async () => {
    const { engine, p: ports } = setup();
    ports.placement = planner({ ...offline, runnerOffline: false });
    await expect(
      engine.runs.create({ packId: 'pack_demo', input }, arjun, {
        trigger: { type: 'webhook' },
      }),
    ).rejects.toMatchObject({ code: 'placement_refused' });
  });
});

describe('a run that cannot be placed only because nobody is signed in', () => {
  const agents = { a: { agentId: 'a', where: { type: 'runner', runnerId: 'rnr_laptop' } } };
  const signedOut = { ...offline, runnerOffline: false, ifSignedIn: agents };
  const make = (trigger?: { type: 'schedule' | 'webhook' | 'event' }) => {
    const { engine, p: ports } = setup();
    ports.placement = planner(signedOut);
    return engine.runs.create(
      { packId: 'pack_demo', input: { text: 'notes' } },
      priya,
      trigger ? { trigger } : {},
    );
  };
  it('is refused when a person starts it', async () => {
    await expect(make()).rejects.toMatchObject({ code: 'placement_refused' });
  });
  it('is made, on the machine it belongs on, when nobody is there, so its schedule goes on', async () => {
    for (const type of ['schedule', 'webhook', 'event'] as const)
      expect((await make({ type })).placement?.agents).toEqual(agents);
  });
});
