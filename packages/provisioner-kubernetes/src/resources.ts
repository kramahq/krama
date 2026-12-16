import type { RunnerResources } from '@kramahq/engine';

type Limits = Required<
  Pick<RunnerResources, 'cpus' | 'memoryMb' | 'pids' | 'workspaceMb' | 'lifetimeSec'>
>;

/** What a run's runner may use: what it gets when it asks for nothing, and what no request may exceed. */
export interface ResourcePolicy {
  defaults: Limits;
  ceilings: Limits;
}

export const DEFAULT_RESOURCE_POLICY: ResourcePolicy = {
  defaults: { cpus: 1, memoryMb: 2048, pids: 512, workspaceMb: 2048, lifetimeSec: 6 * 3600 },
  ceilings: { cpus: 4, memoryMb: 8192, pids: 2048, workspaceMb: 20_480, lifetimeSec: 24 * 3600 },
};

/** What a request asked for, clamped to the policy: never zero, never above the ceiling. */
export function resolveResources(
  asked: RunnerResources | undefined,
  policy: ResourcePolicy = DEFAULT_RESOURCE_POLICY,
): Required<RunnerResources> {
  const pick = (k: keyof Limits): number => {
    const v = asked?.[k];
    const n = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : policy.defaults[k];
    return Math.min(n, policy.ceilings[k]);
  };
  return {
    cpus: pick('cpus'),
    memoryMb: Math.floor(pick('memoryMb')),
    pids: Math.floor(pick('pids')),
    workspaceMb: Math.floor(pick('workspaceMb')),
    lifetimeSec: Math.floor(pick('lifetimeSec')),
  };
}
