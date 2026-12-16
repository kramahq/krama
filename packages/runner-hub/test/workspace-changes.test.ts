import { createHash } from 'node:crypto';
import { RunnerLink, StreamAbortedError, memoryConnector } from '@kramahq/runner-link';
import {
  WORKSPACE_CHANGES_FEATURE,
  changesObjectPath,
  type WorkspaceChanges,
} from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerHub, serveChangeBodies } from '../src/index.js';

const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};

async function setup(features = [WORKSPACE_CHANGES_FEATURE]) {
  const stored = new Map<
    string,
    { orgId: string; runId: string; text: string; mediaType: string }
  >();
  const errors: string[] = [];
  const hub = new RunnerHub({
    endpoints: {
      changes: serveChangeBodies({
        store: async (b) => {
          const had = stored.has(b.sha256);
          stored.set(b.sha256, {
            orgId: b.orgId,
            runId: b.runId,
            text: new TextDecoder().decode(b.bytes),
            mediaType: b.mediaType,
          });
          return had ? 'exists' : 'created';
        },
      }),
    },
    onError: (e) => errors.push(String((e as Error).message)),
  });
  const reported: { runnerId: string; orgId: string; changes: WorkspaceChanges }[] = [];
  hub.on('workspace.changes', (e) => reported.push(e));
  const connect = (id: string, orgId = 'org_local') => {
    const link = new RunnerLink({
      connect: memoryConnector((t) => hub.accept(t, { orgId, runnerId: id, kind: 'client' })),
      runner: { id: id as `rnr_${string}`, kind: 'client', version: '1.0.0' },
      capabilities,
      features,
    });
    links.push(link);
    return link;
  };
  const a = connect('rnr_a');
  const b = connect('rnr_b');
  await Promise.all([a.start(), b.start()]);
  // Granted nothing: the changes endpoint is the runner's own.
  hub.bind({
    agentInstanceId: 'agt_A1',
    runnerId: 'rnr_a',
    orgId: 'org_local',
    runId: 'run_1',
    endpoints: [],
    digest: `sha256:${'a'.repeat(64)}`,
    secretRefs: [],
    credentials: {},
  });
  return { hub, a, b, stored, reported, errors };
}

const upload = (link: RunnerLink, agent: string, runId: string, body: string, hash = sha(body)) => {
  const s = link.openStream({
    target: { kind: 'endpoint', endpoint: 'changes' },
    binding: { runId, agentInstanceId: agent } as never,
    method: 'POST',
    path: changesObjectPath(hash),
    headers: [['content-type', 'text/plain; charset=utf-8']],
    requestId: `req-${Math.random().toString(36).slice(2)}-xxxxxxxx`,
    replay: 'idempotent',
  });
  void s.write(body).then(() => s.end());
  return s.response;
};

const event = (over: Partial<WorkspaceChanges> = {}): never =>
  ({
    runId: 'run_1',
    agentInstanceId: 'agt_A1',
    workspaceId: 'shared',
    turn: {
      turnId: 'trn_00000001',
      startedAt: '2026-12-16T10:00:00Z',
      endedAt: '2026-12-16T10:01:00Z',
      endedBy: 'task_state',
    },
    method: 'snapshot',
    files: [{ path: 'a.txt', change: 'added', size: 1, sha256: sha('a'), binary: false }],
    omittedFiles: 0,
    limits: { maxFileBytes: 1024 },
    at: '2026-12-16T10:01:00Z',
    ...over,
  }) as never;

describe('workspace changes at the hub', () => {
  it('offers the feature, and takes a body by its hash for an agent it started, with no grant', async () => {
    const { hub, a, stored } = await setup();
    expect(hub.supports('rnr_a', WORKSPACE_CHANGES_FEATURE)).toBe(true);
    const res = await upload(a, 'agt_A1', 'run_1', 'one\ntwo\n');
    expect(res.status).toBe(201);
    expect(stored.get(sha('one\ntwo\n'))).toMatchObject({
      orgId: 'org_local',
      runId: 'run_1',
      mediaType: 'text/plain; charset=utf-8',
    });
    // The same body again is stored once.
    expect((await upload(a, 'agt_A1', 'run_1', 'one\ntwo\n')).status).toBe(200);
  });

  it('does not take a body that is not what its path says', async () => {
    const { a, stored } = await setup();
    expect((await upload(a, 'agt_A1', 'run_1', 'real', sha('other'))).status).toBe(400);
    expect(stored.size).toBe(0);
  });

  it("refuses another runner's agent, another run and an unknown agent before any body is read", async () => {
    const { b, a, stored } = await setup();
    for (const [link, agent, run] of [
      [b, 'agt_A1', 'run_1'],
      [a, 'agt_A1', 'run_2'],
      [a, 'agt_nobody', 'run_1'],
    ] as const) {
      const e = await upload(link, agent, run, 'x').then(
        () => undefined,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(StreamAbortedError);
      expect((e as StreamAbortedError).code).toBe('binding_invalid');
    }
    expect(stored.size).toBe(0);
  });

  it('reports a turn for an agent it started on that runner, and drops one it did not', async () => {
    const { a, b, reported, errors } = await setup();
    await a.emit('workspace.changes', event());
    await b.emit('workspace.changes', event());
    await a.emit('workspace.changes', event({ agentInstanceId: 'agt_nobody' as never }));
    await a.emit('workspace.changes', event({ runId: 'run_2' as never }));
    await new Promise((r) => setTimeout(r, 30));
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      runnerId: 'rnr_a',
      orgId: 'org_local',
      changes: { agentInstanceId: 'agt_A1', turn: { turnId: 'trn_00000001' } },
    });
    expect(errors.filter((m) => /workspace changes/.test(m))).toHaveLength(3);
  });
});
