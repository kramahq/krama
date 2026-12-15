import { join } from 'node:path';
import type { SpawnSpec } from '@kramahq/engine';
import { RunnerLink, memoryConnector } from '@kramahq/runner-link';
import type { SpawnParams } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteAgentError, RemoteAgentRuntime, RunnerHub } from '../src/index.js';

const ROOT = join('data', 'workspaces');
const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

const BRIEF = {
  artifactId: 'art_1',
  name: 'brief.txt',
  mediaType: 'text/plain',
  size: 9,
  sha256: 'a'.repeat(64),
};

/** A runner that only answers `agent.spawn`, naming the workspace as `workspace.list` does. */
async function setup(o: { features?: string[] } = {}) {
  const hub = new RunnerHub();
  const spawned: SpawnParams[] = [];
  const link = new RunnerLink({
    connect: memoryConnector((t) =>
      hub.accept(t, { orgId: 'org_local', runnerId: 'rnr_a', kind: 'inprocess' }),
    ),
    runner: { id: 'rnr_a', kind: 'inprocess', version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 4, runningAgents: 0 },
    },
    features: o.features ?? ['spawn.inputs'],
    handlers: {
      request: (req) => {
        if (req.method !== 'agent.spawn') throw new Error(req.method);
        spawned.push(req.params);
        return {
          agent: {
            agentInstanceId: req.params.agentInstanceId,
            runId: req.params.runId,
            digest: req.params.bundle.digest,
            backend: req.params.backend,
            role: req.params.role,
            status: 'idle',
            startedAt: new Date().toISOString(),
            workspaceId:
              req.params.workspace.mode === 'shared' ? 'shared' : req.params.agentInstanceId,
          },
        };
      },
      stream: (s) => s.abort('agent_not_running', { dispatched: false }),
    },
  });
  links.push(link);
  await link.start();
  let n = 0;
  const runtime = new RemoteAgentRuntime({
    hub,
    orgId: 'org_local',
    ids: { next: (p) => `${p}_A${++n}` },
    endpoints: () => ({}),
    workspacePath: (runner, runId, workspaceId) =>
      runner.kind === 'inprocess'
        ? workspaceId === 'shared'
          ? join(ROOT, 'runs', runId, 'shared')
          : join(ROOT, 'runs', runId, 'agents', workspaceId)
        : undefined,
    inputs: async (runId) => (runId === 'run_1' ? [BRIEF] : []),
    sweepEveryMs: 0,
  });
  const spec = (mode: 'shared' | 'isolated', runId = 'run_1'): SpawnSpec =>
    ({
      definition: {
        id: 'dev/default',
        role: 'developer',
        name: 'Dev',
        description: 'Dev',
        backend: { wrapper: 'a2a-fake' },
      },
      workspace: { mode, key: runId },
      assignment: { runId },
    }) as never;
  return { runtime, spawned, spec };
}

describe('a workspace has one id, wherever it is named', () => {
  it('maps the id an agent reports (`shared`, or its own name) to where it is on this machine', async () => {
    const { runtime, spec } = await setup();
    const shared = await runtime.spawn(spec('shared'));
    expect(shared.workspace).toEqual({
      mode: 'shared',
      path: join(ROOT, 'runs', 'run_1', 'shared'),
    });
    const isolated = await runtime.spawn(spec('isolated'));
    expect(isolated.workspace).toEqual({
      mode: 'isolated',
      path: join(ROOT, 'runs', 'run_1', 'agents', isolated.id),
    });
  });
});

describe('the files a run was given go with the spawn, by reference', () => {
  it('names them, and grants the artifacts endpoint they are fetched through', async () => {
    const { runtime, spawned, spec } = await setup();
    await runtime.spawn(spec('shared'));
    expect(spawned[0]!.inputs).toEqual([BRIEF]);
    expect(spawned[0]!.endpoints).toContain('artifacts');
  });

  it('sends none for a run without files, or to a private workspace', async () => {
    const { runtime, spawned, spec } = await setup();
    await runtime.spawn(spec('shared', 'run_2'));
    await runtime.spawn(spec('isolated'));
    expect(spawned.map((s) => s.inputs)).toEqual([[], []]);
  });

  it('does not start an agent on a runner that cannot place them, and says why', async () => {
    const { runtime, spawned, spec } = await setup({ features: [] });
    const e = await runtime.spawn(spec('shared')).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RemoteAgentError);
    expect((e as Error).message).toMatch(/spawn\.inputs/);
    expect(spawned).toEqual([]);
    // A run without files is not affected.
    await expect(runtime.spawn(spec('shared', 'run_2'))).resolves.toBeDefined();
  });
});
