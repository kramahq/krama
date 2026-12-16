import type { RunnerLease } from '@kramahq/engine';
import { describe, expect, it, vi } from 'vitest';
import {
  HubRunSandboxes,
  servesRun,
  type RunnerHub,
  type RemoteAgentRuntime,
} from '../src/index.js';

const hub = (placed: Record<string, string>) => ({
  placementOf: (runId: string) =>
    placed[runId] ? { runnerId: placed[runId], orgId: 'org_a' } : undefined,
});

describe('which runs a runner is given', () => {
  it('serves its own run, a run that is placed on it when it is a dense sandbox, and no one else’s', () => {
    const h = hub({ run_1: 'rnr_dense' });
    // A runner made for no run (a user's machine, the in-process runner) takes any.
    expect(servesRun(h, { runnerId: 'rnr_x' }, 'run_1')).toBe(true);
    // A sandbox made for one run takes that run only.
    expect(servesRun(h, { runnerId: 'rnr_h', runId: 'run_1' }, 'run_1')).toBe(true);
    expect(servesRun(h, { runnerId: 'rnr_h', runId: 'run_1' }, 'run_2')).toBe(false);
    // The organisation's dense sandbox takes the runs placed on it, and a run nobody placed there never lands on it.
    expect(servesRun(h, { runnerId: 'rnr_dense', runId: 'dense' }, 'run_1')).toBe(true);
    expect(servesRun(h, { runnerId: 'rnr_dense', runId: 'dense' }, 'run_2')).toBe(false);
    expect(servesRun(h, { runnerId: 'rnr_other', runId: 'dense' }, 'run_1')).toBe(false);
  });
});

describe('giving a run back', () => {
  const lease = (tier?: 'dense'): RunnerLease => ({
    runnerId: 'rnr_dense',
    orgId: 'org_a',
    runId: 'run_1',
    placement: 'hosted',
    provisioner: 'kubernetes',
    handle: 'ns/dense/pod/run_1',
    acquiredAt: '2030-01-01T00:00:00.000Z',
    ...(tier ? { tier } : {}),
  });
  const rig = (l: RunnerLease) => {
    const calls: string[] = [];
    const fakeHub = {
      placementOf: () => undefined,
      releaseRun: () => void calls.push('fence'),
      request: async (_r: string, method: string) => void calls.push(`request:${method}`),
      forgetRunner: () => void calls.push('forget-runner'),
      runner: () => undefined,
    } as unknown as RunnerHub;
    const runtime = {
      agentsOfRun: () => [],
      releaseRun: () => void calls.push('forget-run'),
    } as unknown as RemoteAgentRuntime;
    const boxes = new HubRunSandboxes({
      hub: fakeHub,
      runtime,
      leases: {
        leaseOf: async () => l,
        acquire: vi.fn(),
        release: async () => void calls.push('give-back'),
      },
      blobs: { forOrg: () => ({}) } as never,
      restorable: () => false,
    }).forOrg('org_a' as never);
    return { boxes, calls };
  };

  it('keeps the runner of a dense sandbox, which the organisation’s other runs are on', async () => {
    const { boxes, calls } = rig(lease('dense'));
    await boxes.release('run_1', 'waiting');
    expect(calls).toEqual(['fence', 'request:run.release', 'forget-run', 'give-back']);
  });

  it('forgets the runner of a sandbox made for the run alone', async () => {
    const { boxes, calls } = rig(lease());
    await boxes.release('run_1', 'waiting');
    expect(calls).toEqual([
      'fence',
      'request:run.release',
      'forget-run',
      'forget-runner',
      'give-back',
    ]);
  });
});
