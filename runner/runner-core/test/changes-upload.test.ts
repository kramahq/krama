import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LinkServer,
  RunnerLink,
  memoryConnector,
  type IncomingEvent,
  type IncomingStream,
} from '@kramahq/runner-link';
import {
  CHANGES_OBJECT_PATH,
  WORKSPACE_CHANGES_FEATURE,
  type EndpointStreamOpen,
  type WorkspaceChanges,
} from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ChangeCapture,
  ChangeUploader,
  InProcessUpstream,
  LinkUpstream,
  SecretMask,
  TurnTracker,
  maskingPublish,
  publishAsIs,
  type Publish,
} from '../src/index.js';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'krama changes upload '));
  dirs.push(d);
  return d;
};
const links: RunnerLink[] = [];
const servers: LinkServer[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const put = (dir: string, path: string, content: string) => {
  const full = join(dir, ...path.split('/'));
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
};
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** A control plane that takes the bodies and the events, and a runner's link to it, in memory. */
function linked(o: { features?: string[]; status?: number } = {}) {
  const bodies = new Map<string, string>();
  const events: WorkspaceChanges[] = [];
  const opens: EndpointStreamOpen[] = [];
  const server = new LinkServer({
    features: o.features ?? [WORKSPACE_CHANGES_FEATURE],
    handlers: {
      event: (_s, e: IncomingEvent) => {
        if (e.event === 'workspace.changes') events.push(e.data);
      },
      stream: (_s, stream: IncomingStream & { open: EndpointStreamOpen }) => {
        void (async () => {
          opens.push(stream.open);
          const bytes = await stream.body.bytes();
          const m = CHANGES_OBJECT_PATH.exec(stream.open.path);
          const status = o.status ?? (m && m[1] === sha(bytes) ? 201 : 400);
          if (status < 300) bodies.set(m![1]!, new TextDecoder().decode(bytes));
          await stream.respond(status, []);
          await stream.end();
        })();
      },
    },
  });
  servers.push(server);
  const upstream = new LinkUpstream(() => undefined);
  const link = new RunnerLink({
    connect: memoryConnector((t) =>
      server.accept(t, { orgId: 'org_1', runnerId: 'rnr_1', kind: 'inprocess' }),
    ),
    runner: { id: 'rnr_1', kind: 'inprocess', version: '0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 1, runningAgents: 0 },
    },
    features: [WORKSPACE_CHANGES_FEATURE],
    backoff: { initialMs: 5, maxMs: 20 },
  });
  links.push(link);
  upstream.attach(link);
  return { bodies, events, opens, upstream, link, server };
}

function pipeline(
  upstream: InProcessUpstream | LinkUpstream,
  publish: Publish = publishAsIs,
  o = {},
) {
  const capture = new ChangeCapture(o);
  const uploader = new ChangeUploader({
    upstream,
    publish,
    maxBytes: capture.limits.spoolBytes,
    maxEntries: capture.limits.spoolEntries,
    retry: { initialMs: 5, maxMs: 20 },
  });
  const turns = new TurnTracker({
    capture,
    uploader,
    wanted: () => upstream.changesSupported !== false,
  });
  return { capture, uploader, turns };
}

const WS = (dir: string) => ({
  runId: 'run_1',
  agentInstanceId: 'agt_1',
  dir,
  workspaceId: 'shared',
});

describe('a turn is uploaded through the link: bodies by hash, then the event', () => {
  it('sends each body once under its hash, then the event that names them, bound to the agent and run', async () => {
    const dir = tmp();
    put(dir, 'README.md', 'one\ntwo\n');
    const c = linked();
    await c.link.start();
    const { turns, uploader } = pipeline(c.upstream);
    const handle = (await turns.begin(WS(dir), { messageId: 'm1' }))!;
    put(dir, 'README.md', 'one\n2\n');
    put(dir, 'src/app.ts', 'let a = 1;\n');
    handle.observe({ taskId: 'T1', state: 'working' });
    handle.observe({ taskId: 'T1', state: 'completed' });
    await turns.flush();
    await until(() => c.events.length === 1);

    const ev = c.events[0]!;
    expect(ev).toMatchObject({
      runId: 'run_1',
      agentInstanceId: 'agt_1',
      workspaceId: 'shared',
      method: 'snapshot',
      turn: { messageId: 'm1', taskId: 'T1', state: 'completed', endedBy: 'task_state' },
      limits: { maxFileBytes: 1024 * 1024 },
    });
    expect(ev.files.map((f) => [f.path, f.change, f.body?.sha256])).toEqual([
      ['README.md', 'modified', sha('one\n2\n')],
      ['src/app.ts', 'added', sha('let a = 1;\n')],
    ]);
    // Every body the event names reached the control plane first, under its own hash, as an endpoint call of this agent.
    expect(c.bodies.get(sha('one\n2\n'))).toBe('one\n2\n');
    expect(c.bodies.get(ev.patch!.sha256)).toContain('-two\n+2');
    expect(c.opens.every((o) => o.target.endpoint === 'changes' && o.replay === 'idempotent')).toBe(
      true,
    );
    expect(
      c.opens.every((o) => o.binding.agentInstanceId === 'agt_1' && o.binding.runId === 'run_1'),
    ).toBe(true);
    expect(uploader.stats().delivered).toBe(1);
  });

  it('holds a turn while the control plane is away and sends it, in order, when it is back', async () => {
    const dir = tmp();
    const got: WorkspaceChanges[] = [];
    const taken: string[] = [];
    const upstream = new InProcessUpstream({
      endpoints: {
        changes: async (r) => {
          taken.push(r.path);
          return { status: 201, headers: [] };
        },
      },
      onWorkspaceChanges: (e) => void got.push(e as WorkspaceChanges),
      unavailable: true,
    });
    const { turns, uploader } = pipeline(upstream);
    for (const n of [1, 2]) {
      const h = (await turns.begin(WS(dir), { messageId: `m${n}` }))!;
      put(dir, `f${n}.txt`, `file ${n}`);
      h.observe({ state: 'completed' });
      await turns.flush();
    }
    expect(uploader.stats().spool.queued).toBe(2);
    expect(got).toEqual([]);
    upstream.setAvailable(true);
    await until(() => got.length === 2);
    expect(got.map((e) => e.files[0]!.path)).toEqual(['f1.txt', 'f2.txt']);
    expect(taken.length).toBeGreaterThanOrEqual(4); // a body and a diff for each
    expect(uploader.stats().spool.queued).toBe(0);
  });

  it('sends again from the start of a turn that stopped half way, without taking a body twice', async () => {
    const dir = tmp();
    const bodiesTaken: string[] = [];
    let failEvent = true;
    const got: WorkspaceChanges[] = [];
    const upstream = new InProcessUpstream({
      endpoints: {
        changes: async (r) => {
          bodiesTaken.push(r.path);
          return { status: 201, headers: [] };
        },
      },
      onWorkspaceChanges: (e) => {
        if (failEvent) {
          failEvent = false;
          throw new Error('connection lost');
        }
        got.push(e as WorkspaceChanges);
      },
    });
    const { turns } = pipeline(upstream);
    const h = (await turns.begin(WS(dir), { messageId: 'm' }))!;
    put(dir, 'a.txt', 'a');
    h.observe({ state: 'completed' });
    await turns.flush();
    await until(() => got.length === 1);
    const first = bodiesTaken.length;
    expect(first).toBe(new Set(bodiesTaken).size); // each body once
    expect(got[0]!.turn.turnId).toMatch(/^trn_/);
  });

  it('records nothing for a control plane that does not know the feature', async () => {
    const dir = tmp();
    const c = linked({ features: [] });
    await c.link.start();
    expect(c.upstream.changesSupported).toBe(false);
    const { turns } = pipeline(c.upstream);
    expect(await turns.begin(WS(dir), { messageId: 'm' })).toBeUndefined();
    expect(c.events).toEqual([]);
    expect(c.opens).toEqual([]);
  });

  it('a body the control plane refuses becomes a hash only; the event still goes', async () => {
    const dir = tmp();
    const c = linked({ status: 413 });
    await c.link.start();
    const { turns } = pipeline(c.upstream);
    const h = (await turns.begin(WS(dir), { messageId: 'm' }))!;
    put(dir, 'a.txt', 'aaaa');
    h.observe({ state: 'completed' });
    await turns.flush();
    await until(() => c.events.length === 1);
    expect(c.events[0]!.files[0]).toMatchObject({
      path: 'a.txt',
      sha256: sha('aaaa'),
      omitted: 'policy',
    });
    expect(c.events[0]!.files[0]!.body).toBeUndefined();
    expect(c.events[0]!.patch).toBeUndefined();
  });

  it('holds only the names and hashes of a turn when its content does not fit the spool', async () => {
    const dir = tmp();
    const got: WorkspaceChanges[] = [];
    const upstream = new InProcessUpstream({
      endpoints: { changes: async () => ({ status: 201, headers: [] }) },
      onWorkspaceChanges: (e) => void got.push(e as WorkspaceChanges),
      unavailable: true,
    });
    const { turns, uploader } = pipeline(upstream, publishAsIs, { spoolBytes: 4000 });
    const h = (await turns.begin(WS(dir), { messageId: 'm' }))!;
    put(dir, 'big.txt', 'x'.repeat(10_000));
    h.observe({ state: 'completed' });
    await turns.flush();
    expect(uploader.stats().spool.queued).toBe(1);
    upstream.setAvailable(true);
    await until(() => got.length === 1);
    expect(got[0]!.files[0]).toMatchObject({
      omitted: 'spool_full',
      size: 10_000,
      sha256: sha('x'.repeat(10_000)),
    });
  });
});

describe('publish applies to what is uploaded', () => {
  it('masks a secret value that an agent wrote into a file, in the content and the diff, and the hash is of what was sent', async () => {
    const dir = tmp();
    const mask = new SecretMask();
    mask.add('s3cr3t-value-123');
    const got: WorkspaceChanges[] = [];
    const sent = new Map<string, string>();
    const upstream = new InProcessUpstream({
      endpoints: {
        changes: async (r) => {
          sent.set(r.path.split('/').pop()!, new TextDecoder().decode(r.body));
          return { status: 201, headers: [] };
        },
      },
      onWorkspaceChanges: (e) => void got.push(e as WorkspaceChanges),
    });
    const { turns } = pipeline(upstream, maskingPublish(mask, publishAsIs));
    const h = (await turns.begin(WS(dir), { messageId: 'm' }))!;
    put(dir, '.env', 'KEY=s3cr3t-value-123\n');
    h.observe({ state: 'completed' });
    await turns.flush();
    await until(() => got.length === 1);
    const f = got[0]!.files[0]!;
    expect(f.body!.sha256).toBe(sha('KEY=[REDACTED:secret]\n'));
    expect(f.sha256).toBe(sha('KEY=s3cr3t-value-123\n')); // the file as it is on the machine
    for (const text of sent.values()) expect(text).not.toContain('s3cr3t-value-123');
  });

  it('a publish function may drop content: the file is then a hash only, marked as policy', async () => {
    const dir = tmp();
    const got: WorkspaceChanges[] = [];
    const upstream = new InProcessUpstream({
      endpoints: { changes: async () => ({ status: 201, headers: [] }) },
      onWorkspaceChanges: (e) => void got.push(e as WorkspaceChanges),
    });
    const strip: Publish = (frame) =>
      frame.kind === 'workspace.changes'
        ? { kind: 'workspace.changes', changes: { ...frame.changes, bodies: new Map() } }
        : frame;
    const { turns } = pipeline(upstream, strip);
    const h = (await turns.begin(WS(dir), { messageId: 'm' }))!;
    put(dir, 'a.txt', 'a');
    h.observe({ state: 'completed' });
    await turns.flush();
    await until(() => got.length === 1);
    expect(got[0]!.files[0]).toMatchObject({ omitted: 'policy' });
    expect(got[0]!.files[0]!.body).toBeUndefined();
  });
});

describe('where a turn ends', () => {
  async function rigTurns() {
    const dir = tmp();
    const got: WorkspaceChanges[] = [];
    const upstream = new InProcessUpstream({
      endpoints: { changes: async () => ({ status: 201, headers: [] }) },
      onWorkspaceChanges: (e) => void got.push(e as WorkspaceChanges),
    });
    return { dir, got, ...pipeline(upstream) };
  }

  it('at a task state that waits for input, as well as at one that is final', async () => {
    const { dir, got, turns } = await rigTurns();
    const h = (await turns.begin(WS(dir), { messageId: 'm' }))!;
    put(dir, 'a.txt', 'a');
    h.observe({ taskId: 'T', state: 'input-required' });
    await turns.flush();
    await until(() => got.length === 1);
    expect(got[0]!.turn).toMatchObject({ state: 'input-required', endedBy: 'task_state' });
  });

  it('when an answer that never names a task ends', async () => {
    const { dir, got, turns } = await rigTurns();
    const h = (await turns.begin(WS(dir), { messageId: 'm' }))!;
    put(dir, 'a.txt', 'a');
    h.responseEnded(false);
    await turns.flush();
    await until(() => got.length === 1);
    expect(got[0]!.turn.endedBy).toBe('response_end');
  });

  it('not when the answer ends while the task is still working: the next message, or a later state, ends it', async () => {
    const { dir, got, turns } = await rigTurns();
    const h = (await turns.begin(WS(dir), { messageId: 'm1' }))!;
    put(dir, 'a.txt', 'a');
    h.observe({ taskId: 'T', state: 'working' });
    h.responseEnded(false);
    await turns.flush();
    expect(got).toEqual([]);
    // Asking for the task again shows it finished.
    turns.observeAny('agt_1', { taskId: 'T', state: 'completed' });
    await turns.flush();
    await until(() => got.length === 1);
    expect(got[0]!.turn).toMatchObject({ taskId: 'T', endedBy: 'task_state' });

    const h2 = (await turns.begin(WS(dir), { messageId: 'm2' }))!;
    put(dir, 'b.txt', 'b');
    h2.observe({ taskId: 'T2', state: 'working' });
    await turns.begin(WS(dir), { messageId: 'm3' });
    await turns.flush();
    await until(() => got.length === 2);
    expect(got[1]!.turn).toMatchObject({ messageId: 'm2', endedBy: 'next_turn' });
  });

  it('when the agent stops', async () => {
    const { dir, got, turns } = await rigTurns();
    const h = (await turns.begin(WS(dir), { messageId: 'm' }))!;
    put(dir, 'a.txt', 'a');
    h.observe({ state: 'working' });
    await turns.agentStopped('agt_1');
    await until(() => got.length === 1);
    expect(got[0]!.turn.endedBy).toBe('agent_stopped');
  });

  it('a task state of another task is not this turn', async () => {
    const { dir, got, turns } = await rigTurns();
    const h = (await turns.begin(WS(dir), { messageId: 'm' }))!;
    put(dir, 'a.txt', 'a');
    h.observe({ taskId: 'T', state: 'working' });
    turns.observeAny('agt_1', { taskId: 'OTHER', state: 'completed' });
    await turns.flush();
    expect(got).toEqual([]);
    await turns.agentStopped('agt_1');
  });
});

describe('a very large workspace', () => {
  it('does not hold a message to the agent for longer than the wait it is given', async () => {
    const dir = tmp();
    const upstream = new InProcessUpstream({
      endpoints: {},
      onWorkspaceChanges: () => undefined,
    });
    const capture = new ChangeCapture();
    // Looking at the workspace takes much longer than the message may wait.
    capture.begin = () => new Promise(() => undefined);
    const uploader = new ChangeUploader({
      upstream,
      publish: publishAsIs,
      maxBytes: 1024,
      maxEntries: 4,
    });
    const turns = new TurnTracker({ capture, uploader, wanted: () => true, beginWaitMs: 30 });
    const t0 = Date.now();
    const handle = await turns.begin(WS(dir), { messageId: 'm' });
    expect(handle).toBeDefined();
    expect(Date.now() - t0).toBeLessThan(2000);
    uploader.close();
  });
});
