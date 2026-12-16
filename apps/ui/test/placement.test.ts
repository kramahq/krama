import type { AgentPlacement, Pack } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { INITIAL_TARGET, placeableAgents, placementRequest, whereText } from '@/lib/placement';

describe('what the new-run form sends', () => {
  it('nothing for Automatic with no per-agent choice', () => {
    expect(placementRequest(INITIAL_TARGET)).toBeUndefined();
    expect(placementRequest({ runOn: 'auto', agents: { a: 'inherit' } })).toBeUndefined();
  });
  it('the whole run on one machine, or hosted, with per-agent choices over it', () => {
    expect(placementRequest({ runOn: 'laptop', machineId: 'rnr_1', agents: {} })).toEqual({
      default: { runner: 'rnr_1' },
    });
    expect(
      placementRequest({
        runOn: 'hosted',
        agents: { lead: 'inherit', coder: 'runner:rnr_2', tester: 'hosted' },
      }),
    ).toEqual({ default: 'hosted', agents: { coder: { runner: 'rnr_2' }, tester: 'hosted' } });
  });
});

describe('agents an administrator may place', () => {
  const pack = {
    orchestrator: 'lead',
    agents: { coder: {}, lead: {}, remote: { external: { name: 'x' } } },
  } as unknown as Pack;
  it('the orchestrator first, and never an external agent', () => {
    expect(placeableAgents(pack)).toEqual(['lead', 'coder']);
  });
  it('only the orchestrator for a pack without a graph', () => {
    expect(placeableAgents({} as Pack)).toEqual(['orchestrator']);
    expect(placeableAgents(undefined)).toEqual([]);
  });
});

describe('where an agent is, in words', () => {
  const base = {
    agentId: 'a',
    requested: 'auto',
    reason: '',
    considered: [],
    warnings: [],
  } satisfies Omit<AgentPlacement, 'where'>;
  it('names the sandbox, the server and the machine', () => {
    expect(whereText({ ...base, where: { type: 'hosted' } })).toBe('A hosted sandbox');
    expect(
      whereText({ ...base, where: { type: 'runner', runnerId: 'r', kind: 'inprocess' } }),
    ).toBe('This server');
    expect(
      whereText({
        ...base,
        where: { type: 'runner', runnerId: 'r', name: 'Work laptop', kind: 'client' },
      }),
    ).toBe('Work laptop');
  });
});
