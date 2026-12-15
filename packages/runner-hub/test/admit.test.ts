import { RunnerLink, memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerHub, type RunnerHubOptions } from '../src/index.js';

const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};
const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

/** A runner dials in; it is connected when the hub holds its session, refused when it still does not after a moment. */
async function dial(hub: RunnerHub, id: string, orgId: string): Promise<'connected' | 'refused'> {
  const link = new RunnerLink({
    connect: memoryConnector((t) => hub.accept(t, { orgId, runnerId: id, kind: 'client' })),
    runner: { id: id as `rnr_${string}`, kind: 'client', version: '1.0.0' },
    capabilities,
    backoff: { initialMs: 5, maxMs: 20 },
  });
  links.push(link);
  void link.start().catch(() => undefined);
  for (let i = 0; i < 20; i++) {
    if (hub.runners({ connected: true }).some((r) => r.runnerId === id)) return 'connected';
    await new Promise((r) => setTimeout(r, 10));
  }
  return 'refused';
}

const limitOf =
  (max: number, seen: number[] = []): RunnerHubOptions['admit'] =>
  (_id, others) => {
    seen.push(others);
    return others >= max ? 'quota_exceeded: at the limit' : undefined;
  };

describe('admitting runners (quotas)', () => {
  it('refuses a runner over its organisation limit, and admits one of another organisation', async () => {
    const seen: number[] = [];
    const hub = new RunnerHub({ admit: limitOf(1, seen) });
    expect(await dial(hub, 'rnr_a', 'org_one')).toBe('connected');
    expect(await dial(hub, 'rnr_b', 'org_one')).toBe('refused');
    expect(await dial(hub, 'rnr_c', 'org_two')).toBe('connected');
    expect(hub.connectedCount('org_one')).toBe(1);
    expect(hub.connectedCount('org_two')).toBe(1);
    // The turned-away runner keeps trying, and is turned away each time.
    expect(seen.slice(0, 2)).toEqual([0, 1]);
    expect(seen.every((n) => n <= 1)).toBe(true);
  });

  it('does not count a runner reconnecting against itself', async () => {
    const seen: number[] = [];
    const hub = new RunnerHub({ admit: limitOf(1, seen) });
    expect(await dial(hub, 'rnr_a', 'org_one')).toBe('connected');
    links.splice(0).forEach((l) => l.close());
    expect(await dial(hub, 'rnr_a', 'org_one')).toBe('connected');
    expect(seen.every((n) => n === 0)).toBe(true);
  });

  it('waits for an answer that takes time, holding what the runner sends meanwhile', async () => {
    const hub = new RunnerHub({
      admit: async (_id, others) => {
        await new Promise((r) => setTimeout(r, 20));
        return others >= 1 ? 'quota_exceeded: at the limit' : undefined;
      },
    });
    expect(await dial(hub, 'rnr_a', 'org_one')).toBe('connected');
    expect(await dial(hub, 'rnr_b', 'org_one')).toBe('refused');
    expect(hub.connectedCount('org_one')).toBe(1);
  });

  it('turns a runner away when deciding fails', async () => {
    const hub = new RunnerHub({
      admit: () => Promise.reject(new Error('database down')),
      onError: () => undefined,
    });
    expect(await dial(hub, 'rnr_a', 'org_one')).toBe('refused');
  });
});
