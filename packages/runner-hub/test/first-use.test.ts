/** The first agent of a backend waits for its wrapper to be downloaded on the machine; every other start has the usual time. */
import type { SpawnSpec } from '@kramahq/engine';
import { RunnerLink, memoryConnector } from '@kramahq/runner-link';
import type { Capabilities } from '@kramahq/runner-protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteAgentRuntime, RunnerHub } from '../src/index.js';

const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

async function deadlineWith(backend: Partial<Capabilities['backends'][number]>): Promise<number> {
  const hub = new RunnerHub();
  const link = new RunnerLink({
    connect: memoryConnector((t) =>
      hub.accept(t, { orgId: 'org_local', runnerId: 'rnr_a', kind: 'client' }),
    ),
    runner: { id: 'rnr_a', kind: 'client', version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [{ id: 'a2a-fake', installed: false, signedIn: 'unknown', ...backend }] as never,
      labels: [],
      capacity: { maxAgents: 4, runningAgents: 0 },
    },
    handlers: {
      request: () => Promise.reject(new Error('not now')),
      stream: (s) => s.abort('agent_not_running', { dispatched: false }),
    },
  });
  links.push(link);
  await link.start();
  const request = vi.spyOn(hub, 'request');
  const runtime = new RemoteAgentRuntime({
    hub,
    orgId: 'org_local',
    ids: { next: (p) => `${p}_1` },
    endpoints: () => ({}),
    sweepEveryMs: 0,
    spawnTimeoutMs: 1_000,
  });
  await runtime
    .spawn({
      definition: {
        id: 'dev/default',
        role: 'developer',
        name: 'Dev',
        description: 'Dev',
        backend: { wrapper: 'a2a-fake' },
      },
      workspace: { mode: 'shared', key: 'run_1' },
      assignment: { runId: 'run_1' },
    } as unknown as SpawnSpec)
    .catch(() => undefined);
  const call = request.mock.calls.find((c) => c[1] === 'agent.spawn')!;
  return (call[3] as { deadlineMs: number }).deadlineMs;
}

it('gives an agent whose wrapper the machine has yet to fetch the time for that', async () => {
  expect(await deadlineWith({ onDemand: true })).toBe(1_000 + 10 * 60_000);
  expect(await deadlineWith({ installed: true })).toBe(1_000);
});
