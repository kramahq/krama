import type { SpawnSpec } from '@kramahq/engine';
import { RunnerLink, memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RemoteAgentRuntime,
  RunnerHub,
  type RemoteAgentEvent,
  type RemoteAgentRuntimeOptions,
} from '../src/index.js';

const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

/** A runner that records what each spawn said of the sandbox and answers with `answer`. */
async function rig(
  o: Pick<RemoteAgentRuntimeOptions, 'sandbox'>,
  answer: { enabled: boolean; reason: string } | undefined,
) {
  const hub = new RunnerHub();
  const asked: unknown[] = [];
  const link = new RunnerLink({
    connect: memoryConnector((t) =>
      hub.accept(t, { orgId: 'org_a', runnerId: 'rnr_x', kind: 'client' }),
    ),
    runner: { id: 'rnr_x' as `rnr_${string}`, kind: 'client', version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 4, runningAgents: 0 },
    },
    handlers: {
      request: (req) => {
        if (req.method !== 'agent.spawn') throw new Error(req.method);
        const p = req.params as never as {
          sandbox?: unknown;
          agentInstanceId: string;
          runId: string;
          backend: string;
          role: string;
          bundle: { digest: string };
        };
        asked.push(p.sandbox);
        return {
          agent: {
            agentInstanceId: p.agentInstanceId,
            runId: p.runId,
            digest: p.bundle.digest,
            backend: p.backend,
            role: p.role,
            status: 'idle',
            startedAt: new Date().toISOString(),
            restarts: 0,
            ...(answer ? { sandbox: answer } : {}),
          },
          alreadyRunning: false,
        };
      },
    },
  });
  links.push(link);
  await link.start();
  const events: RemoteAgentEvent[] = [];
  const noted: unknown[] = [];
  const rt = new RemoteAgentRuntime({
    hub,
    orgId: 'org_a',
    ids: { next: (p) => `${p}_1` },
    endpoints: () => ({}),
    events: (e) => events.push(e),
    onSandboxed: (e) => noted.push(e),
    ...o,
  });
  await rt.spawn({
    definition: {
      id: 'reviewer/default',
      role: 'reviewer',
      name: 'Reviewer',
      description: 'Reviews',
      backend: { wrapper: 'a2a-claude' },
    },
    placementKey: 'reviewer',
    workspace: { mode: 'shared', key: 'run_1' },
    assignment: { runId: 'run_1' },
  } as SpawnSpec);
  return { asked, events, noted };
}

describe('a spawn says whether its agent is to be sandboxed', () => {
  const off = { enabled: false, reason: 'The sandbox of this pack is set to Off.' };

  it('asks with the run and the runner, and sends the answer in the spawn', async () => {
    const seen: unknown[] = [];
    const r = await rig(
      {
        sandbox: (at) => {
          seen.push({ runId: at.runId, orgId: at.orgId, kind: at.runner.kind });
          return off;
        },
      },
      off,
    );
    expect(seen).toEqual([{ runId: 'run_1', orgId: 'org_a', kind: 'client' }]);
    expect(r.asked).toEqual([off]);
  });

  it('records what the runner says it did, not what was asked', async () => {
    const kept = { enabled: true, reason: 'This machine keeps agents sandboxed.' };
    const r = await rig({ sandbox: () => off }, kept);
    expect(r.events.find((e) => e.type === 'agent.spawned')?.data.sandbox).toEqual(kept);
    expect(r.noted).toEqual([
      { runId: 'run_1', orgId: 'org_a', agentId: 'agt_1', agentKey: 'reviewer', sandbox: kept },
    ]);
  });

  it('counts a runner that says nothing as sandboxed: it is too old to do anything else', async () => {
    const r = await rig({ sandbox: () => off }, undefined);
    expect(r.events.find((e) => e.type === 'agent.spawned')?.data.sandbox).toMatchObject({
      enabled: true,
    });
  });

  it('says nothing when nobody decides', async () => {
    const r = await rig({}, undefined);
    expect(r.asked).toEqual([undefined]);
    expect(r.noted).toEqual([]);
  });
});
