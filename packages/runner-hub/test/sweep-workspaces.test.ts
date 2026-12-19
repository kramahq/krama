import { WorkspaceError, type SpawnSpec } from '@kramahq/engine';
import { ControlFailure, RunnerLink, memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteAgentRuntime, RunnerHub, RunnerWorkspaceBrowser } from '../src/index.js';

const links: RunnerLink[] = [];
const runtimes: RemoteAgentRuntime[] = [];
afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.shutdown();
  for (const l of links.splice(0)) l.close();
});

/** A runner that answers just enough: it starts and stops agents as asked and serves what the test gives it. */
async function fakeRunner(
  hub: RunnerHub,
  id: string,
  answers: Record<string, (params: never) => unknown> = {},
  orgId = 'org_local',
): Promise<RunnerLink> {
  const link = new RunnerLink({
    connect: memoryConnector((t) => hub.accept(t, { orgId, runnerId: id, kind: 'client' })),
    runner: { id: id as `rnr_${string}`, kind: 'client', version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 4, runningAgents: 0 },
    },
    handlers: {
      request: (req) => {
        const answer = answers[req.method];
        if (answer) return answer(req.params as never);
        if (req.method === 'agent.spawn') {
          const p = req.params as { agentInstanceId: string; runId: string; role: string };
          return {
            alreadyRunning: false,
            agent: {
              agentInstanceId: p.agentInstanceId,
              runId: p.runId,
              digest: `sha256:${'a'.repeat(64)}`,
              backend: 'a2a-demo',
              role: p.role,
              status: 'idle',
              startedAt: '2026-12-16T10:00:00.000Z',
              restarts: 0,
            },
          };
        }
        if (req.method === 'agent.stop') return { stopped: true };
        throw new ControlFailure({
          code: 'method_not_found',
          message: req.method,
          retryable: false,
        });
      },
      stream: (s) => s.abort('agent_not_running', { dispatched: false }),
    },
  });
  links.push(link);
  await link.start();
  return link;
}

const spec = (role: string, runId: string): SpawnSpec =>
  ({
    definition: {
      id: `${role}/default`,
      role,
      name: role,
      description: role,
      backend: { wrapper: 'a2a-demo' },
    },
    workspace: { mode: 'shared', key: runId },
    assignment: { runId },
  }) as SpawnSpec;

describe('stopped agents are swept from the hub and the mirror after a grace period', () => {
  it('forgets the agent and its binding, keeps the run placed, and leaves running agents alone', async () => {
    const hub = new RunnerHub();
    await fakeRunner(hub, 'rnr_a');
    let now = 1_000_000;
    const runtime = new RemoteAgentRuntime({
      hub,
      ids: { next: (p) => `${p}_${++n}` as never },
      orgId: 'org_local',
      endpoints: () => ({}),
      stoppedGraceMs: 10_000,
      sweepEveryMs: 0,
      now: () => now,
    });
    runtimes.push(runtime);
    let n = 0;
    const done = await runtime.spawn(spec('author', 'run_1'));
    const live = await runtime.spawn(spec('reviewer', 'run_1'));
    await runtime.stop(done.id);
    expect(runtime.get(done.id)?.status).toBe('stopped');

    now += 9_999;
    expect(runtime.sweep()).toEqual([]);
    expect(runtime.get(done.id)).toBeDefined();
    now += 1;
    expect(runtime.sweep()).toEqual([done.id]);
    expect(runtime.get(done.id)).toBeUndefined();
    expect(runtime.list({ runId: 'run_1' }).map((a) => a.id)).toEqual([live.id]);
    expect(hub.binding(done.id)).toBeUndefined();
    expect(hub.agentOfHost(`${done.id.toLowerCase()}.agents.krama.invalid`)).toBeUndefined();
    // The running agent and where the run is stay: the workspace of a finished run can still be read.
    expect(hub.binding(live.id)).toBeDefined();
    expect(hub.placementOf('run_1')).toMatchObject({ runnerId: 'rnr_a', orgId: 'org_local' });

    await runtime.stop(live.id);
    now += 10_000;
    expect(runtime.sweep()).toEqual([live.id]);
    expect(hub.bindingsOfRun('run_1')).toEqual([]);
    expect(hub.placementOf('run_1')).toBeDefined();
  });
});

describe('the workspace browser asks the runner that holds the run', () => {
  const refusal = async (p: Promise<unknown>): Promise<string> => {
    const e = await p.then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(WorkspaceError);
    return (e as WorkspaceError).code;
  };
  const answers = {
    'workspace.list': (p: { runId: string }) => ({
      workspaces: p.runId === 'run_1' ? [{ id: 'shared', mode: 'shared', agents: ['agt_1'] }] : [],
    }),
    'workspace.tree': (p: { path: string }) => {
      if (p.path === 'leaves')
        throw new ControlFailure({ code: 'forbidden', message: 'leaves', retryable: false });
      if (p.path === 'nope')
        throw new ControlFailure({ code: 'not_found', message: 'nope', retryable: false });
      if (p.path === 'file')
        throw new ControlFailure({
          code: 'invalid_params',
          message: 'not a dir',
          retryable: false,
        });
      return {
        entries: [{ name: 'a.txt', path: 'a.txt', type: 'file', size: 3 }],
        truncated: false,
      };
    },
    'workspace.read': (p: { offset: number }) => ({
      sizeBytes: 5,
      offset: p.offset,
      data: Buffer.from('hello').subarray(p.offset).toString('base64'),
      eof: true,
      modifiedAt: '2026-12-16T10:00:00.000Z',
    }),
    'workspace.diff': () => ({ diff: 'x', truncated: true }),
  };

  it('finds a run no record names, remembers where it was, and maps the runner’s answers', async () => {
    const hub = new RunnerHub();
    await fakeRunner(hub, 'rnr_a', answers as never);
    const browser = new RunnerWorkspaceBrowser({ hub, orgId: 'org_local' });
    expect(hub.placementOf('run_1')).toBeUndefined();
    expect(await browser.list('run_1')).toEqual([
      { id: 'shared', mode: 'shared', agents: ['agt_1'] },
    ]);
    expect(hub.placementOf('run_1')).toMatchObject({ runnerId: 'rnr_a' });
    expect(await browser.list('run_9')).toEqual([]);

    expect((await browser.tree('run_1', 'shared')).entries).toHaveLength(1);
    expect(await refusal(browser.tree('run_1', 'shared', 'leaves'))).toBe('forbidden');
    expect(await refusal(browser.tree('run_1', 'shared', 'nope'))).toBe('not_found');
    expect(await refusal(browser.tree('run_1', 'shared', 'file'))).toBe('invalid');
    expect(await refusal(browser.tree('run_9', 'shared'))).toBe('not_found');

    const part = await browser.read('run_1', 'shared', 'a.txt', { offset: 1 });
    expect(Buffer.from(part.bytes).toString()).toBe('ello');
    expect(part).toMatchObject({
      size: 5,
      offset: 1,
      eof: true,
      modifiedAt: '2026-12-16T10:00:00.000Z',
    });
    expect(await browser.diff('run_1', 'shared')).toEqual({
      base: 'HEAD',
      diff: 'x',
      truncated: true,
    });
  });

  it('refuses a path that leaves the workspace without sending it, and a workspace that is not named safely', async () => {
    const hub = new RunnerHub();
    const asked: string[] = [];
    await fakeRunner(hub, 'rnr_a', {
      ...answers,
      'workspace.tree': (() => {
        asked.push('tree');
        return { entries: [], truncated: false };
      }) as never,
    } as never);
    const browser = new RunnerWorkspaceBrowser({ hub, orgId: 'org_local' });
    hub.place('run_1', { runnerId: 'rnr_a', orgId: 'org_local' });
    for (const [path, code] of [
      ['../x', 'forbidden'],
      ['a/../../x', 'forbidden'],
      ['..\\x', 'forbidden'],
      ['/etc/passwd', 'invalid'],
      ['C:/x', 'invalid'],
      ['a\\b', 'invalid'],
      ['a\0b', 'invalid'],
    ] as const)
      expect(await refusal(browser.tree('run_1', 'shared', path))).toBe(code);
    expect(await refusal(browser.tree('run_1', '../shared'))).toBe('not_found');
    expect(await refusal(browser.tree('../run_1', 'shared'))).toBe('not_found');
    expect(asked).toEqual([]);
  });

  it('says unavailable when the machine that holds the run is not there, and finds nothing for another organisation', async () => {
    const hub = new RunnerHub();
    const link = await fakeRunner(hub, 'rnr_a', answers as never);
    const browser = new RunnerWorkspaceBrowser({ hub, orgId: 'org_local' });
    hub.place('run_1', { runnerId: 'rnr_a', orgId: 'org_local' });
    hub.place('run_2', { runnerId: 'rnr_a', orgId: 'org_other' });
    expect(await refusal(browser.tree('run_2', 'shared'))).toBe('not_found');
    expect(await browser.list('run_2')).toEqual([]);
    link.close();
    await new Promise((r) => setTimeout(r, 50));
    hub.close();
    expect(await refusal(browser.tree('run_1', 'shared'))).toBe('unavailable');
    expect(await refusal(browser.list('run_1'))).toBe('unavailable');
  });
});

describe('a run whose agents are on two runners (#124)', () => {
  const binding = (id: string, runnerId: string) => ({
    agentInstanceId: id,
    runnerId,
    orgId: 'org_local',
    runId: 'run_1',
    endpoints: [],
    digest: `sha256:${'a'.repeat(64)}`,
    secretRefs: [],
    credentials: {},
  });
  /** A runner with one shared workspace for the run, holding a file named after it. */
  const holding = (name: string, agent: string) => ({
    'workspace.list': () => ({ workspaces: [{ id: 'shared', mode: 'shared', agents: [agent] }] }),
    'workspace.tree': (p: { workspaceId: string }) => ({
      entries: [
        {
          name: `${name}-${p.workspaceId}.txt`,
          path: `${name}-${p.workspaceId}.txt`,
          type: 'file',
          size: 1,
        },
      ],
      truncated: false,
    }),
  });

  it('lists the workspaces of both, names the other runner’s apart, and reaches each on its own runner', async () => {
    const hub = new RunnerHub();
    await fakeRunner(hub, 'rnr_a', holding('a', 'agt_coder') as never);
    await fakeRunner(hub, 'rnr_b', holding('b', 'agt_lead') as never);
    hub.bind(binding('agt_coder', 'rnr_a'));
    hub.bind(binding('agt_lead', 'rnr_b'));
    expect(hub.placementsOf('run_1').map((p) => p.runnerId)).toEqual(['rnr_b', 'rnr_a']);
    const browser = new RunnerWorkspaceBrowser({ hub, orgId: 'org_local' });
    expect(await browser.list('run_1')).toEqual([
      { id: 'shared', mode: 'shared', agents: ['agt_lead'] },
      { id: 'rnr_a.shared', mode: 'shared', agents: ['agt_coder'] },
    ]);
    expect((await browser.tree('run_1', 'shared')).entries[0]!.name).toBe('b-shared.txt');
    expect((await browser.tree('run_1', 'rnr_a.shared')).entries[0]!.name).toBe('a-shared.txt');
    // A name for a runner that does not hold the run is not a way to reach it: it is the placed runner's to answer.
    expect((await browser.tree('run_1', 'rnr_zz.shared')).entries[0]!.name).toBe(
      'b-rnr_zz.shared.txt',
    );
  });

  it('still lists one runner’s workspaces while the other is away', async () => {
    const hub = new RunnerHub();
    const away = await fakeRunner(hub, 'rnr_a', holding('a', 'agt_coder') as never);
    await fakeRunner(hub, 'rnr_b', holding('b', 'agt_lead') as never);
    hub.bind(binding('agt_coder', 'rnr_a'));
    hub.bind(binding('agt_lead', 'rnr_b'));
    away.close();
    await new Promise((r) => setTimeout(r, 50));
    const browser = new RunnerWorkspaceBrowser({ hub, orgId: 'org_local', requestTimeoutMs: 300 });
    expect((await browser.list('run_1')).map((w) => w.id)).toEqual(['shared']);
  });
});
