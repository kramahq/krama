import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  runChangeSet,
  type Run,
  type RunChangeSet,
  type Step,
} from '@kramahq/contract';
import { RunnerLink, memoryConnector } from '@kramahq/runner-link';
import {
  WORKSPACE_CHANGES_FEATURE,
  changesObjectPath,
  type WorkspaceChanges,
} from '@kramahq/runner-protocol';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { stepOfTurn, workspaceChangesSink } from '../src/changes.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}` };
const V1 = API_BASE_PATH;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

let home: string;
let krama: Krama;
let app: FastifyInstance;
let base: string;
const links: RunnerLink[] = [];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-changes-'));
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({ home, packs: [DEMO_PACK], definitions: DEMO_DEFINITIONS, backends });
  const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
  app = await buildApi({ krama, config, validateResponses: true, autoStartRuns: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}${V1}`;
}, 60_000);

afterAll(async () => {
  for (const l of links.splice(0)) l.close();
  await app?.close();
  await krama?.close();
  rmSync(home, { recursive: true, force: true });
});

const get = (path: string) => fetch(`${base}${path}`, { headers: auth });
const newRun = async (): Promise<Run> => {
  const res = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ packId: DEMO_PACK.id, input: { text: 'change some files' } }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Run;
};

let n = 0;
/** A machine of the built-in organisation, attached to the server's hub, with one agent it was asked to start for `runId`. */
async function machine(runId: string) {
  const id = `${Date.now().toString(36)}${++n}`;
  const runnerId = `rnr_chg${id}` as `rnr_${string}`;
  const agentId = `agt_chg${id}` as `agt_${string}`;
  const hub = krama.runners.hub;
  const link = new RunnerLink({
    connect: memoryConnector((t) =>
      hub.accept(t, { orgId: 'org_local', runnerId, kind: 'client' }),
    ),
    runner: { id: runnerId, kind: 'client', version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 1, runningAgents: 0 },
    },
    features: [WORKSPACE_CHANGES_FEATURE],
  });
  links.push(link);
  await link.start();
  hub.bind({
    agentInstanceId: agentId,
    runnerId,
    orgId: 'org_local',
    runId,
    endpoints: [],
    digest: `sha256:${'a'.repeat(64)}`,
    secretRefs: [],
    credentials: {},
  });
  const upload = async (body: string) => {
    const s = link.openStream({
      target: { kind: 'endpoint', endpoint: 'changes' },
      binding: { runId, agentInstanceId: agentId } as never,
      method: 'POST',
      path: changesObjectPath(sha(body)),
      headers: [['content-type', 'text/plain; charset=utf-8']],
      requestId: `req-${id}-${++n}-xxxxxxxx`,
      replay: 'idempotent',
    });
    void s.write(body).then(() => s.end());
    return (await s.response).status;
  };
  const report = (over: Partial<WorkspaceChanges>) =>
    link.emit('workspace.changes', {
      runId,
      agentInstanceId: agentId,
      workspaceId: 'shared',
      turn: {
        turnId: `trn_${id}00000001`,
        startedAt: '2026-12-16T10:00:00Z',
        endedAt: '2026-12-16T10:01:00Z',
        endedBy: 'task_state',
        state: 'completed',
        messageId: 'msg-1',
      },
      method: 'snapshot',
      files: [],
      omittedFiles: 0,
      limits: { maxFileBytes: 1024 * 1024 },
      at: '2026-12-16T10:01:00Z',
      ...over,
    } as never);
  return { agentId, runnerId, upload, report, hub };
}

const changesOf = async (runId: string, q = ''): Promise<RunChangeSet[]> => {
  const res = await get(`/runs/${runId}/changes${q}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { items: RunChangeSet[] }).items.map((i) => runChangeSet.parse(i));
};
const until = async <T>(f: () => Promise<T | undefined>): Promise<T> => {
  for (let i = 0; i < 100; i++) {
    const v = await f();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out');
};

describe('workspace changes uploaded by a runner', () => {
  it('records a turn in the run transcript, with its bodies, and serves them by hash', async () => {
    const run = await newRun();
    const m = await machine(run.id);
    const text = 'line one\nline two\n';
    const patch = 'diff --git a/README.md b/README.md\n+line two\n';
    expect(await m.upload(text)).toBe(201);
    expect(await m.upload(patch)).toBe(201);
    await m.report({
      files: [
        {
          path: 'README.md',
          change: 'added',
          size: text.length,
          sha256: sha(text),
          binary: false,
          body: { sha256: sha(text), size: text.length },
        },
        {
          path: 'assets/logo.png',
          change: 'added',
          size: 9,
          sha256: sha('png'),
          binary: true,
          omitted: 'binary',
        },
      ],
      patch: { sha256: sha(patch), size: patch.length, truncated: false },
    });
    const [set] = await until(async () => {
      const items = await changesOf(run.id);
      return items.length ? items : undefined;
    });
    expect(set).toMatchObject({
      runId: run.id,
      agent: { id: m.agentId },
      runnerId: m.runnerId,
      workspaceId: 'shared',
      method: 'snapshot',
      limits: { maxFileBytes: 1024 * 1024 },
    });
    expect(set!.files.map((f) => [f.path, f.omitted])).toEqual([
      ['README.md', undefined],
      ['assets/logo.png', 'binary'],
    ]);

    // It is on the run's transcript, written like the rest of the record, and the chain still verifies.
    const transcript = (await (
      await get(`/runs/${run.id}/transcript?kind=workspace.changes`)
    ).json()) as {
      items: { kind: string; source: string; actor: { id: string } }[];
    };
    expect(transcript.items).toHaveLength(1);
    expect(transcript.items[0]).toMatchObject({
      kind: 'workspace.changes',
      actor: { id: m.agentId },
    });
    expect(
      ((await (await get(`/runs/${run.id}/transcript/verify`)).json()) as { ok: boolean }).ok,
    ).toBe(true);

    const content = await get(`/runs/${run.id}/changes/content/${sha(text)}`);
    expect(content.status).toBe(200);
    expect(await content.text()).toBe(text);
    expect(await (await get(`/runs/${run.id}/changes/content/${sha(patch)}`)).text()).toBe(patch);
    // A hash the change sets do not name is not served, even if the blob exists for another run.
    expect((await get(`/runs/${run.id}/changes/content/${sha('something else')}`)).status).toBe(
      404,
    );
    expect((await get(`/runs/${run.id}/changes/content/nothex`)).status).toBe(422);
  });

  it('a turn sent twice is recorded once, and another run cannot read its content', async () => {
    const run = await newRun();
    const other = await newRun();
    const m = await machine(run.id);
    const text = 'only for the first run';
    expect(await m.upload(text)).toBe(201);
    const files = [
      {
        path: 'a.txt',
        change: 'added' as const,
        size: text.length,
        sha256: sha(text),
        binary: false,
        body: { sha256: sha(text), size: text.length },
      },
    ];
    await m.report({ files });
    await m.report({ files });
    await until(async () => ((await changesOf(run.id)).length ? true : undefined));
    await new Promise((r) => setTimeout(r, 100));
    expect(await changesOf(run.id)).toHaveLength(1);
    expect(await changesOf(other.id)).toHaveLength(0);
    expect((await get(`/runs/${other.id}/changes/content/${sha(text)}`)).status).toBe(404);
  });

  it('ties a turn to the step that sent the message, and filters by step', async () => {
    const run = await newRun();
    const m = await machine(run.id);
    const step: Step = {
      id: 'step_chg1' as Step['id'],
      runId: run.id,
      phaseId: 'run',
      agent: { id: m.agentId, role: 'developer', backend: 'a2a-demo' },
      summary: 'Write the readme',
      status: 'working',
      a2a: { resumed: false, messageId: 'msg-1' },
      startedAt: '2026-12-16T09:59:00Z',
    };
    await krama.ports.store.steps.put(step);
    await m.report({ files: [{ path: 'a.txt', change: 'added', binary: false }] as never });
    const [set] = await until(async () => {
      const items = await changesOf(run.id, `?step=${step.id}`);
      return items.length ? items : undefined;
    });
    expect(set).toMatchObject({ stepId: step.id, phaseId: 'run', agent: { role: 'developer' } });
    expect(await changesOf(run.id, '?step=step_other')).toHaveLength(0);
    expect(await changesOf(run.id, `?agent=${m.agentId}`)).toHaveLength(1);
  });
});

describe('which step a turn belongs to', () => {
  const step = (over: Partial<Step> & { id: string }): Step =>
    ({
      runId: 'run_1',
      phaseId: 'p',
      agent: { id: 'agt_1', role: 'dev', backend: 'b' },
      summary: 's',
      status: 'working',
      a2a: { resumed: false },
      ...over,
    }) as Step;
  const turn = (over = {}) => ({
    startedAt: '2026-12-16T10:00:00Z',
    endedAt: '2026-12-16T10:05:00Z',
    ...over,
  });

  it('by the message, then by the task, then by the step that was running', () => {
    const steps = [
      step({
        id: 'step_a',
        a2a: { resumed: false, messageId: 'm-a' },
        startedAt: '2026-12-16T09:00:00Z',
        endedAt: '2026-12-16T09:30:00Z',
      }),
      step({
        id: 'step_b',
        a2a: { resumed: false, taskId: 't-b' },
        startedAt: '2026-12-16T09:40:00Z',
        endedAt: '2026-12-16T09:50:00Z',
      }),
      step({ id: 'step_c', startedAt: '2026-12-16T09:55:00Z' }),
    ];
    expect(stepOfTurn(steps, 'agt_1', turn({ messageId: 'm-a' }))?.id).toBe('step_a');
    expect(stepOfTurn(steps, 'agt_1', turn({ taskId: 't-b' }))?.id).toBe('step_b');
    expect(stepOfTurn(steps, 'agt_1', turn())?.id).toBe('step_c');
    expect(stepOfTurn(steps, 'agt_other', turn({ messageId: 'm-a' }))).toBeUndefined();
    expect(stepOfTurn([], 'agt_1', turn())).toBeUndefined();
  });
});

describe('the sink keeps each organisation apart', () => {
  it('writes a turn to the transcript of the organisation of the runner, only for a run that organisation holds', async () => {
    const written: { org: string; kind: string; runId: string }[] = [];
    const blobsPut: string[] = [];
    const orgPorts = (org: string, runs: string[]) =>
      ({
        store: {
          runs: { get: async (id: string) => (runs.includes(id) ? { value: {} } : undefined) },
          steps: { listByRun: async () => [] },
        },
        transcript: {
          record: async (w: { kind: string; runId: string }) =>
            void written.push({ org, kind: w.kind, runId: w.runId }),
        },
        auditBlobs: {
          has: async () => false,
          put: async (bytes: Uint8Array) => {
            blobsPut.push(org);
            return {
              sha256: createHash('sha256').update(bytes).digest('hex'),
              bytes: bytes.length,
              mediaType: 'x',
            };
          },
        },
      }) as never;
    const ports: Record<string, never> = {
      org_a: orgPorts('org_a', ['run_a']),
      org_b: orgPorts('org_b', ['run_b']),
    };
    const errors: string[] = [];
    const sink = workspaceChangesSink({
      portsOf: (o) => ports[o],
      onError: (e) => errors.push((e as Error).message),
    });
    const changes = (runId: string) =>
      ({
        runId,
        agentInstanceId: 'agt_1',
        turn: {
          turnId: 'trn_00000001',
          startedAt: '2026-12-16T10:00:00Z',
          endedAt: '2026-12-16T10:01:00Z',
        },
        files: [],
      }) as never;
    await sink.record({ orgId: 'org_a', runnerId: 'rnr_a', changes: changes('run_a') });
    // org_a's runner names a run that only org_b holds: nothing is written anywhere.
    await sink.record({ orgId: 'org_a', runnerId: 'rnr_a', changes: changes('run_b') });
    expect(written).toEqual([{ org: 'org_a', kind: 'workspace.changes', runId: 'run_a' }]);
    expect(errors).toHaveLength(1);
    expect(
      await sink.store({
        orgId: 'org_b',
        runId: 'run_b',
        sha256: sha('x'),
        bytes: new TextEncoder().encode('x'),
        mediaType: 'text/plain',
      }),
    ).toBe('created');
    await expect(
      sink.store({
        orgId: 'org_a',
        runId: 'run_b',
        sha256: sha('y'),
        bytes: new TextEncoder().encode('y'),
        mediaType: 'text/plain',
      }),
    ).rejects.toThrow(/no such run/);
    expect(blobsPut).toEqual(['org_b']);
  });
});
