import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Run } from '@kramahq/contract';
import { createEngine } from '@kramahq/engine';
import { FakeAgentRuntime, authorReviewerPack, createFakePorts } from '@kramahq/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ATTACHMENT_TOOL_NAMES,
  GUIDE_VERSION,
  OrchestratorMcp,
  attachedFiles,
  attachedFilesBlock,
  ensureInputs,
  kramaGuide,
  kramaToolNames,
  orchestratorContext,
  renderRunPrompt,
  type AttachmentSettings,
  type GuideContext,
} from '../src/index.js';
import { call, connect, def, pack } from './rig.js';
import {
  newRun,
  playOrchestrator,
  system,
  until,
  user,
  worker,
  type System,
} from './runner-rig.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama-inputs-'));
  dirs.push(d);
  return d;
};
const live: System[] = [];
afterEach(async () => {
  await Promise.allSettled(live.splice(0).map((s) => s.stop()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

const enc = (s: string) => new TextEncoder().encode(s);
const upload = (
  p: { artifacts: ReturnType<typeof createFakePorts>['artifacts'] },
  name: string,
  text: string,
  mediaType = 'text/plain',
) => p.artifacts.put({ name, type: 'input', mediaType, producer: user, bytes: enc(text) });

const runWith = async (
  p: ReturnType<typeof createFakePorts>,
  attachments: string[],
): Promise<Run> =>
  createEngine(p, { defaultDelegation: 'krama' }).runs.create(
    { packId: 'pack_demo', input: { text: 'read them', attachments }, budget: { max: 10 } },
    user,
  );

describe('naming the attached files', () => {
  it('makes names safe and unique in attachment order, and never calls one manifest.json', async () => {
    const p = createFakePorts([pack()]);
    const ids = [
      (await upload(p, 'a.txt', '1')).id,
      (await upload(p, '..\\..\\a.txt', '2')).id,
      (await upload(p, 'A.TXT', '3')).id,
      (await upload(p, 'manifest.json', '4', 'application/json')).id,
      (await upload(p, 'CON', '5')).id,
    ];
    const run = await runWith(p, ids);
    const files = await attachedFiles(p, run, 'workspace');
    expect(files.map((f) => f.name)).toEqual([
      'a.txt',
      'a (2).txt',
      'A (3).TXT',
      'manifest (2).json',
      '_CON',
    ]);
    expect(files.map((f) => f.path)).toEqual(files.map((f) => `inputs/${f.name}`));
    // The same list gives the same names again.
    expect((await attachedFiles(p, run, 'workspace')).map((f) => f.name)).toEqual(
      files.map((f) => f.name),
    );
    expect((await attachedFiles(p, run, 'reference')).every((f) => f.path === undefined)).toBe(
      true,
    );
  });
});

describe('putting the files in the workspace (inputs/)', () => {
  const setup = async (delivery: AttachmentSettings['delivery']) => {
    const p = createFakePorts([pack()]);
    const root = tmp();
    const settings: AttachmentSettings = { delivery, workspaceDir: () => root };
    const a = await upload(p, 'report.txt', 'quarterly');
    const b = await upload(p, 'report.txt', 'second one');
    const run = await runWith(p, [a.id, b.id]);
    return { p, root, settings, run, a, b };
  };

  it('copies each file read-only, resolves name collisions, and writes the manifest', async () => {
    const { p, root, settings, run, a, b } = await setup('workspace');
    const files = await ensureInputs(p, settings, run);
    expect(files.map((f) => f.path)).toEqual(['inputs/report.txt', 'inputs/report (2).txt']);
    expect(readFileSync(join(root, 'inputs', 'report.txt'), 'utf8')).toBe('quarterly');
    expect(readFileSync(join(root, 'inputs', 'report (2).txt'), 'utf8')).toBe('second one');
    expect(() => writeFileSync(join(root, 'inputs', 'report.txt'), 'x')).toThrow();
    expect(JSON.parse(readFileSync(join(root, 'inputs', 'manifest.json'), 'utf8'))).toEqual({
      attachments: [
        {
          id: a.id,
          name: 'report.txt',
          mediaType: 'text/plain',
          size: 9,
          sha256: a.sha256,
          path: 'inputs/report.txt',
        },
        {
          id: b.id,
          name: 'report (2).txt',
          mediaType: 'text/plain',
          size: 10,
          sha256: b.sha256,
          path: 'inputs/report (2).txt',
        },
      ],
    });
  });

  it('is idempotent, rebuilds what is missing, and repairs an edited copy when asked to verify', async () => {
    const { p, root, settings, run } = await setup('both');
    await ensureInputs(p, settings, run);
    const first = join(root, 'inputs', 'report.txt');
    const stamp = statSync(first).mtimeMs;
    const manifest = join(root, 'inputs', 'manifest.json');
    const manifestStamp = statSync(manifest).mtimeMs;
    await ensureInputs(p, settings, run);
    expect(statSync(first).mtimeMs).toBe(stamp);
    expect(statSync(manifest).mtimeMs).toBe(manifestStamp);

    rmSync(first, { force: true });
    rmSync(manifest, { force: true });
    await ensureInputs(p, settings, run);
    expect(readFileSync(first, 'utf8')).toBe('quarterly');
    expect(existsSync(manifest)).toBe(true);

    // Same size, different bytes: a cheap pass trusts it, a verifying pass (after a restart) puts it right.
    chmodSync(first, 0o666);
    writeFileSync(first, 'QUARTERLY');
    await ensureInputs(p, settings, run);
    expect(readFileSync(first, 'utf8')).toBe('QUARTERLY');
    await ensureInputs(p, settings, run, { verify: true });
    expect(readFileSync(first, 'utf8')).toBe('quarterly');
  });

  it('copies nothing when files are fetched by reference', async () => {
    const { p, root, settings, run } = await setup('reference');
    const files = await ensureInputs(p, settings, run);
    expect(files).toHaveLength(2);
    expect(readdirSync(root)).toEqual([]);
  });

  it('copies nothing for a run without attachments', async () => {
    const p = createFakePorts([pack()]);
    const root = tmp();
    const run = await runWith(p, []);
    await ensureInputs(p, { delivery: 'workspace', workspaceDir: () => root }, run);
    expect(readdirSync(root)).toEqual([]);
  });

  it('falls back to reading the bytes when the store cannot place a file itself', async () => {
    const { p, root, settings, run } = await setup('workspace');
    const bare = {
      artifacts: {
        get: p.artifacts.get.bind(p.artifacts),
        read: p.artifacts.read.bind(p.artifacts),
      },
    } as unknown as Parameters<typeof ensureInputs>[0];
    await ensureInputs(bare, settings, run);
    expect(readFileSync(join(root, 'inputs', 'report.txt'), 'utf8')).toBe('quarterly');
    expect(() => writeFileSync(join(root, 'inputs', 'report.txt'), 'x')).toThrow();
  });
});

describe('the Attached files block and the guide', () => {
  const files = [
    {
      id: 'art_1',
      name: 'report.pdf',
      mediaType: 'application/pdf',
      size: 1_250_000,
      sha256: 'a',
      path: 'inputs/report.pdf',
    },
    { id: 'art_2', name: 'data.csv', mediaType: 'text/csv', size: 512, sha256: 'b' },
  ];

  it('says for each file its name, type, size and where it is', () => {
    const block = attachedFilesBlock(files);
    expect(block).toContain('### Attached files');
    expect(block).toContain(
      '- `report.pdf` (art_1) — application/pdf, 1.3 MB — in the workspace at `inputs/report.pdf`',
    );
    expect(block).toContain(
      '- `data.csv` (art_2) — text/csv, 512 B — not on disk: read it with `attachment_read`',
    );
    expect(block).toContain('read-only');
    expect(attachedFilesBlock([])).toBe('');
  });

  it('goes into the run prompt only when there are files', () => {
    const run = { ...({} as Run), input: { text: 'hi' } } as Run;
    const base = {
      run: {
        id: 'run_1',
        title: 'T',
        input: { text: 'hi' },
        orchestrator: { definitionId: 'o', backend: 'b' },
        mode: 'review',
      } as unknown as Run,
      pack: authorReviewerPack(),
      roster: [],
    };
    void run;
    expect(renderRunPrompt({ ...base, attachments: files })).toContain('### Attached files');
    expect(renderRunPrompt(base)).not.toContain('Attached files');
  });

  const ctx = (over: Partial<GuideContext> = {}): GuideContext => ({
    role: 'worker',
    delegation: 'krama',
    tools: [],
    callees: [],
    canSleep: false,
    canSchedule: false,
    sharedWorkspace: true,
    asksPeople: true,
    ...over,
  });

  it('adds a short section when the run has attachments, and not otherwise', () => {
    expect(GUIDE_VERSION).toBe('2');
    const on = kramaGuide(ctx({ attachments: true }));
    const section = on.split('## Attached files\n')[1]!.split('\n\n')[0]!;
    expect(section).toContain('`inputs/`');
    expect(section).toContain('read-only');
    expect(section).toContain('`inputs/manifest.json`');
    expect(section).toContain('`attachments_list`');
    expect(section).toContain('`attachment_url`');
    expect(section.split(/\s+/).length).toBeLessThanOrEqual(50);
    expect(kramaGuide(ctx())).not.toContain('Attached files');
    expect(kramaGuide(ctx({ attachments: false }))).not.toContain('inputs/');
  });

  it('lists the file tools only when the run has files, and stays within the word budgets', () => {
    expect(kramaToolNames('krama')).not.toContain('attachments_list');
    expect(kramaToolNames('native', { attachments: true })).toEqual(
      expect.arrayContaining(['attachments_list', 'attachment_url']),
    );
    const w = (s: string) => s.split(/\s+/).filter(Boolean).length;
    // The orchestrator guide stays under 700 words without files (guide.test.ts); the file section and tools add little.
    for (const d of ['krama', 'native'] as const) {
      const without = w(kramaGuide(orchestratorContext(d, 'review')));
      const withFiles = w(kramaGuide(orchestratorContext(d, 'review', true)));
      expect(withFiles - without).toBeLessThanOrEqual(90);
    }
    const workerGuide = kramaGuide(
      ctx({
        attachments: true,
        tools: ['attachments_list', 'attachment_url', 'attachment_read'],
        callees: [{ id: 'r', role: 'Looks things up', hint: 'verify facts' }],
      }),
    );
    expect(w(workerGuide)).toBeLessThan(300);
    expect(workerGuide).toContain('- `attachments_list`:');
    expect(workerGuide).toContain('- `attachment_url`:');
    expect(workerGuide).toContain('- `attachment_read`:');
  });
});

describe('the file tools', () => {
  const build = async (
    settings: Partial<ConstructorParameters<typeof OrchestratorMcp>[0]> = {},
    presign = false,
  ) => {
    const p = createFakePorts([pack()]);
    if (presign)
      p.artifacts.urlFor = async (id, o) => `https://blobs.example/${id}?ttl=${o.ttlSeconds}`;
    const engine = createEngine(p, { defaultDelegation: 'krama' });
    const directory = {
      definitions: () => [def('author', ['write'])],
      systemPrompt: () => '',
      backendUsable: () => true,
    };
    const mcp = new OrchestratorMcp({ engine, ports: p, directory, ...settings });
    const url = await mcp.listen();
    const a = await upload(p, 'a.txt', 'alpha');
    const other = await upload(p, 'other.txt', 'someone else’s');
    const run = await engine.runs.create(
      { packId: 'pack_demo', input: { text: 'x', attachments: [a.id] } },
      user,
    );
    const otherRun = await engine.runs.create(
      { packId: 'pack_demo', input: { text: 'y', attachments: [other.id] } },
      user,
    );
    const clients: Awaited<ReturnType<typeof connect>>[] = [];
    const as = async (runId: string, role: 'orchestrator' | 'worker' = 'orchestrator') => {
      const c = await connect(url, mcp.tokens.issue(runId, undefined, 'krama', role));
      clients.push(c);
      return c;
    };
    const stop = async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
      await mcp.close();
    };
    return { p, mcp, run, otherRun, a, other, as, stop };
  };
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    await Promise.allSettled(cleanups.splice(0).map((f) => f()));
  });

  it('lists the manifest with the path of each file that is in the workspace', async () => {
    const t = await build({ attachments: { delivery: 'workspace' } });
    cleanups.push(t.stop);
    const c = await t.as(t.run.id);
    const { ok, data } = await call(c, 'attachments_list');
    expect(ok).toBe(true);
    expect(data['attachments']).toEqual([
      {
        id: t.a.id,
        name: 'a.txt',
        mediaType: 'text/plain',
        size: 5,
        sha256: t.a.sha256,
        path: 'inputs/a.txt',
      },
    ]);
  });

  it('hands out the store’s presigned URL when it has one, and adds a url to the list in reference mode', async () => {
    const t = await build({ attachments: { delivery: 'reference' } }, true);
    cleanups.push(t.stop);
    const c = await t.as(t.run.id);
    const listed = (await call(c, 'attachments_list')).data['attachments'][0];
    expect(listed.url).toBe(`https://blobs.example/${t.a.id}?ttl=300`);
    expect(listed.path).toBeUndefined();
    const { data } = await call(c, 'attachment_url', { id: t.a.id });
    expect(data).toMatchObject({
      id: t.a.id,
      name: 'a.txt',
      url: `https://blobs.example/${t.a.id}?ttl=300`,
      expiresInSeconds: 300,
      singleUse: false,
    });
  });

  it('otherwise asks the server for a one-use link', async () => {
    const seen: [string, number][] = [];
    const t = await build({
      attachments: { delivery: 'both' },
      downloadUrl: async (id, ttl) => {
        seen.push([id, ttl]);
        return `http://127.0.0.1:1/dl/${id}`;
      },
    });
    cleanups.push(t.stop);
    const c = await t.as(t.run.id);
    const { data } = await call(c, 'attachment_url', { id: t.a.id });
    expect(data).toMatchObject({ url: `http://127.0.0.1:1/dl/${t.a.id}`, singleUse: true });
    expect(seen).toEqual([[t.a.id, 300]]);
  });

  it('says so when there is no way to make a link', async () => {
    const t = await build({ attachments: { delivery: 'reference' } });
    cleanups.push(t.stop);
    const c = await t.as(t.run.id);
    const r = await call(c, 'attachment_url', { id: t.a.id });
    expect(r.ok).toBe(false);
    expect(r.data['code']).toBe('not_found');
  });

  it('refuses a file that is not attached to the caller’s own run, however it is asked', async () => {
    let minted = 0;
    const t = await build({
      attachments: { delivery: 'reference' },
      downloadUrl: async (id) => {
        minted++;
        return `http://127.0.0.1:1/dl/${id}`;
      },
    });
    cleanups.push(t.stop);
    const c = await t.as(t.run.id);
    const r = await call(c, 'attachment_url', { id: t.other.id });
    expect(r.ok).toBe(false);
    expect(r.data['code']).toBe('out_of_scope');
    expect((await call(c, 'attachment_url', { id: 'art_nosuch' })).data['code']).toBe(
      'out_of_scope',
    );
    const w = await t.as(t.run.id, 'worker');
    expect((await call(w, 'attachment_url', { id: t.other.id })).data['code']).toBe('out_of_scope');
    expect(minted).toBe(0);
    // Another run's list shows only its own file.
    const o = await t.as(t.otherRun.id);
    expect(
      ((await call(o, 'attachments_list')).data['attachments'] as { id: string }[]).map(
        (x) => x.id,
      ),
    ).toEqual([t.other.id]);
  });

  it('opens only the file tools to a worker token', async () => {
    const t = await build({ attachments: { delivery: 'workspace' } });
    cleanups.push(t.stop);
    const w = await t.as(t.run.id, 'worker');
    expect((await w.listTools()).tools.map((x) => x.name).sort()).toEqual([
      'attachment_read',
      'attachment_url',
      'attachments_list',
    ]);
    expect((await call(w, 'attachments_list')).ok).toBe(true);
    const denied = await w.callTool({ name: 'get_run', arguments: {} }).then(
      (r) => r.isError === true,
      () => true,
    );
    expect(denied).toBe(true);
    const full = await t.as(t.run.id);
    expect((await full.listTools()).tools.map((x) => x.name)).toEqual(
      expect.arrayContaining(['get_run', 'attachments_list', 'attachment_url']),
    );
  });

  it('a new orchestrator token does not cut the workers’ tokens off', async () => {
    const t = await build();
    cleanups.push(t.stop);
    const w = t.mcp.tokens.issue(t.run.id, undefined, 'krama', 'worker');
    t.mcp.tokens.issue(t.run.id);
    t.mcp.tokens.revokeRun(t.run.id, 'orchestrator');
    expect(t.mcp.tokens.verify(w)).toMatchObject({ role: 'worker' });
    t.mcp.releaseRun(t.run.id);
    expect(t.mcp.tokens.verify(w)).toBeUndefined();
  });
});

describe('the runner and attached files', () => {
  const start = async (
    delivery: AttachmentSettings['delivery'],
    root = tmp(),
    shared?: Parameters<typeof system>[0],
  ) => {
    const s = await system(
      shared,
      {},
      [pack()],
      false,
      undefined,
      undefined,
      {},
      {
        attachments: { delivery, workspaceDir: () => root },
      },
    );
    live.push(s);
    return { s, root };
  };
  const withFiles = async (s: System) => {
    const a = await upload(s.p, 'brief.txt', 'the brief');
    const b = await upload(s.p, 'data.csv', 'x,y\n1,2\n', 'text/csv');
    const run = await s.engine.runs.create(
      {
        packId: 'pack_demo',
        input: { text: 'Use the files', attachments: [a.id, b.id] },
        budget: { max: 10 },
      },
      user,
    );
    return { run, a, b };
  };
  const orchestratorSpec = (s: System) =>
    [...(s.p.agents as FakeAgentRuntime).spawned]
      .reverse()
      .find((x) => x.definition.role === 'orchestrator')!;
  /** The orchestrator's turn: ends at once, or (`hold`) stays open until the runner aborts it, as a live turn does. */
  const finish = (s: System, hold = false) => {
    const state = { holding: false };
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(
        s,
        async (_c, m) => {
          if (!hold) return;
          state.holding = true;
          // An abort that came before this listener existed would never be heard, so look first.
          if (!m.signal?.aborted)
            await new Promise<void>((resolve) =>
              m.signal?.addEventListener('abort', () => resolve(), { once: true }),
            );
        },
        { state: 'input_required', text: 'waiting' },
      ),
    );
    return state;
  };

  it('puts the files in the workspace when the run starts and tells the orchestrator where they are', async () => {
    const { s, root } = await start('workspace');
    const { run } = await withFiles(s);
    finish(s);
    await s.runner.start(run.id);
    await until(() => s.p.gateway.sent.length > 0);
    expect(readFileSync(join(root, 'inputs', 'brief.txt'), 'utf8')).toBe('the brief');
    expect(existsSync(join(root, 'inputs', 'manifest.json'))).toBe(true);
    const spec = orchestratorSpec(s);
    expect(spec.systemPrompt).toContain('### Attached files');
    expect(spec.systemPrompt).toContain('in the workspace at `inputs/brief.txt`');
    expect(spec.systemPrompt).toContain('## Attached files'); // the guide section
    expect(spec.systemPrompt).toContain('`attachments_list`');
    expect(s.errors).toEqual([]);
  });

  it('copies nothing in reference mode, and says the files are fetched', async () => {
    const { s, root } = await start('reference');
    const { run } = await withFiles(s);
    finish(s);
    await s.runner.start(run.id);
    await until(() => s.p.gateway.sent.length > 0);
    expect(readdirSync(root)).toEqual([]);
    const spec = orchestratorSpec(s);
    expect(spec.systemPrompt).toContain('not on disk: read it with `attachment_read`');
    expect(spec.systemPrompt).not.toContain('inputs/brief.txt');
  });

  it('puts missing files back when the run is picked up again after a restart', async () => {
    const first = await start('workspace');
    const { run } = await withFiles(first.s);
    const firstTurn = finish(first.s, true);
    await first.s.runner.start(run.id);
    await until(() => firstTurn.holding);
    // The first process ends: its agents and its endpoint are gone, and only the stores survive.
    await first.s.runner.shutdown();
    await first.s.mcp.close();

    // The workspace folder was lost (a new machine, a cleaned disk); the store still has the files.
    rmSync(join(first.root, 'inputs'), { recursive: true, force: true });
    const second = await start('workspace', first.root, first.s.p);
    expect(await second.s.engine.runs.markInterrupted()).toEqual([run.id]);
    const secondTurn = finish(second.s, true);
    await second.s.runner.resume(run.id);
    await until(() => secondTurn.holding);
    expect(readFileSync(join(first.root, 'inputs', 'data.csv'), 'utf8')).toBe('x,y\n1,2\n');
    expect(existsSync(join(first.root, 'inputs', 'manifest.json'))).toBe(true);
  });

  it('gives a worker the file tools, a token that opens only them, and the files in its prompt', async () => {
    const { s, root } = await start('workspace');
    const { run, a } = await withFiles(s);
    let workerToken = '';
    s.p.gateway.queue('author', worker('Draft v1'));
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(
        s,
        async (c) => {
          await call(c, 'delegate_to_agent', { phaseId: 'draft', role: 'author', task: 'Write' });
          const spec = (s.p.agents as FakeAgentRuntime).spawned.find(
            (x) => x.definition.role === 'author',
          )!;
          workerToken = spec.env!['KRAMA_MCP_TOKEN']!;
          expect(spec.mcp).toHaveProperty('krama');
          expect(spec.allowedTools).toEqual(['mcp__krama']);
          expect(spec.systemPrompt).toContain('### Attached files');
          expect(spec.systemPrompt).toContain('## Attached files');
          expect(spec.systemPrompt).toContain('- `attachment_url`:');
          expect(spec.systemPrompt).toContain('- `attachment_read`:');
          expect(spec.systemPrompt).not.toContain('`record_phase_outcome`');
        },
        { state: 'input_required', text: 'waiting' },
      ),
    );
    await s.runner.start(run.id);
    await until(() => workerToken !== '');
    await until(() => s.p.gateway.sent.filter((x) => x.agent.role === 'orchestrator').length > 0);
    const w = await connect(s.url, workerToken);
    try {
      expect((await w.listTools()).tools.map((t) => t.name).sort()).toEqual([
        'attachment_read',
        'attachment_url',
        'attachments_list',
      ]);
      const list = await call(w, 'attachments_list');
      expect((list.data['attachments'] as { id: string }[])[0]!.id).toBe(a.id);
    } finally {
      await w.close();
    }
    expect(existsSync(join(root, 'inputs', 'brief.txt'))).toBe(true);
  });

  it('does not touch the workers of a run without attachments', async () => {
    const { s } = await start('workspace');
    const id = await newRun(s);
    s.p.gateway.queue('author', worker('Draft v1'));
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(
        s,
        async (c) => {
          await call(c, 'delegate_to_agent', { phaseId: 'draft', role: 'author', task: 'Write' });
        },
        { state: 'input_required', text: 'waiting' },
      ),
    );
    await s.runner.start(id);
    await until(() => s.p.gateway.sent.filter((x) => x.agent.role === 'author').length > 0);
    const spec = (s.p.agents as FakeAgentRuntime).spawned.find(
      (x) => x.definition.role === 'author',
    )!;
    expect(spec.mcp).toBeUndefined();
    expect(spec.systemPrompt).not.toContain('Attached files');
  });
});

describe('attachment_read', () => {
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const setup = async (delivery: AttachmentSettings['delivery'] = 'reference') => {
    const p = createFakePorts([pack()]);
    const engine = createEngine(p, { defaultDelegation: 'krama' });
    const mcp = new OrchestratorMcp({
      engine,
      ports: p,
      directory: {
        definitions: () => [def('author', ['write'])],
        systemPrompt: () => '',
        backendUsable: () => true,
      },
      attachments: { delivery },
    });
    const url = await mcp.listen();
    const put = (name: string, bytes: Uint8Array, mediaType: string) =>
      p.artifacts.put({ name, type: 'input', mediaType, producer: user, bytes });
    const png = await put('pixel.png', PNG, 'image/png');
    const bigPng = await put('big.png', new Uint8Array(4 * 1024 * 1024 + 1), 'image/png');
    const text = await put('t.txt', enc('héllo wörld ✓ end'), 'text/plain');
    const long = await put('long.log', enc('é'.repeat(300_000)), 'application/octet-stream');
    const bin = await put(
      'blob.bin',
      Uint8Array.from([1, 2, 0, 3, 255, 254]),
      'application/octet-stream',
    );
    const pdf = await put(
      'd.pdf',
      Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0, 0xff]),
      'application/pdf',
    );
    const other = await put('other.txt', enc('not yours'), 'text/plain');
    const run = await engine.runs.create(
      {
        packId: 'pack_demo',
        input: {
          text: 'x',
          attachments: [png, bigPng, text, long, bin, pdf].map((a) => a.id),
        },
      },
      user,
    );
    const otherRun = await engine.runs.create(
      { packId: 'pack_demo', input: { text: 'y', attachments: [other.id] } },
      user,
    );
    const clients: Awaited<ReturnType<typeof connect>>[] = [];
    const as = async (runId: string, role: 'orchestrator' | 'worker' = 'orchestrator') => {
      const c = await connect(url, mcp.tokens.issue(runId, undefined, 'krama', role));
      clients.push(c);
      return c;
    };
    cleanups.push(async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
      await mcp.close();
    });
    return { run, otherRun, as, png, bigPng, text, long, bin, pdf, other };
  };
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    await Promise.allSettled(cleanups.splice(0).map((f) => f()));
  });
  const raw = (c: Awaited<ReturnType<typeof connect>>, args: Record<string, unknown>) =>
    c.callTool({ name: 'attachment_read', arguments: args });

  it('returns a small image as an MCP image block with a text line', async () => {
    const t = await setup();
    const r = await raw(await t.as(t.run.id), { id: t.png.id });
    const blocks = r.content as { type: string; data?: string; mimeType?: string; text?: string }[];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(Buffer.from(blocks[0]!.data!, 'base64').equals(PNG)).toBe(true);
    expect(blocks[1]).toMatchObject({
      type: 'text',
      text: `pixel.png (image/png, ${PNG.length} bytes)`,
    });
    expect(r.structuredContent).toMatchObject({ readable: true, kind: 'image', name: 'pixel.png' });
  });

  it('pages text by bytes and never cuts a multi-byte character', async () => {
    const t = await setup();
    const c = await t.as(t.run.id);
    // "héllo wörld ✓ end": h(1) é(2) l l o ' ' w ö(2) r l d ' ' ✓(3) ' ' e n d
    const whole = (await call(c, 'attachment_read', { id: t.text.id })).data;
    expect(whole).toMatchObject({
      readable: true,
      offset: 0,
      more: false,
      text: 'héllo wörld ✓ end',
    });
    expect(whole['returned']).toBe(Buffer.byteLength('héllo wörld ✓ end'));
    // Length 2 ends in the middle of é: the cut backs up to before it.
    const a = (await call(c, 'attachment_read', { id: t.text.id, length: 2 })).data;
    expect(a).toMatchObject({ text: 'h', returned: 1, more: true, offset: 0 });
    // Resuming at the byte after the cut gives the whole character.
    const b = (await call(c, 'attachment_read', { id: t.text.id, offset: 1, length: 2 })).data;
    expect(b).toMatchObject({ text: 'é', returned: 2, offset: 1, more: true });
    // An offset in the middle of a character skips to the next one.
    const mid = (await call(c, 'attachment_read', { id: t.text.id, offset: 2, length: 3 })).data;
    expect(mid['offset']).toBe(3);
    expect(mid['text']).toBe('llo');
    // A length smaller than one character still moves forward by that character.
    const tiny = (await call(c, 'attachment_read', { id: t.text.id, offset: 14, length: 1 })).data;
    expect(tiny).toMatchObject({ text: '✓', returned: 3 });
    // Paging the whole file in 5-byte pieces rebuilds it exactly.
    let text = '';
    let offset = 0;
    for (let i = 0; i < 50; i++) {
      const d = (await call(c, 'attachment_read', { id: t.text.id, offset, length: 5 })).data;
      text += d['text'];
      offset = d['offset'] + d['returned'];
      if (!d['more']) break;
    }
    expect(text).toBe('héllo wörld ✓ end');
    // Past the end: nothing, and no more.
    expect((await call(c, 'attachment_read', { id: t.text.id, offset: 999 })).data).toMatchObject({
      returned: 0,
      more: false,
      text: '',
    });
  });

  it('caps a call at 256 KB and says there is more, also for a file with no text type (it decodes as UTF-8)', async () => {
    const t = await setup();
    const c = await t.as(t.run.id);
    const d = (await call(c, 'attachment_read', { id: t.long.id, length: 10_000_000 })).data;
    expect(d['returned']).toBeLessThanOrEqual(256 * 1024);
    expect(d['returned']).toBeGreaterThan(256 * 1024 - 2);
    expect(d['more']).toBe(true);
    expect(d['size']).toBe(600_000);
    expect(d['text']).toBe('é'.repeat(d['returned'] / 2));
  });

  it('gives no bytes for binary files, big images and other types, and says what to do instead', async () => {
    const t = await setup();
    const c = await t.as(t.run.id);
    for (const [id, why] of [
      [t.bin.id, 'not a text or image'],
      [t.pdf.id, 'not a text or image'],
      [t.bigPng.id, 'images up to 4194304'],
    ] as const) {
      const r = await raw(c, { id });
      expect(r.isError).toBeFalsy();
      const body = r.structuredContent as Record<string, unknown>;
      expect(body).toMatchObject({ readable: false });
      expect(body['reason']).toContain(why);
      expect(body['instead']).toContain('attachment_url');
      expect(body['text']).toBeUndefined();
      expect((r.content as { type: string }[]).every((b) => b.type === 'text')).toBe(true);
    }
  });

  it('points to inputs/<name> when the file is on disk', async () => {
    const t = await setup('both');
    const c = await t.as(t.run.id);
    const body = (await call(c, 'attachment_read', { id: t.bin.id })).data;
    expect(body['instead']).toContain('inputs/blob.bin');
  });

  it('refuses a file of another run, and works with a worker token', async () => {
    const t = await setup();
    const c = await t.as(t.run.id);
    const refused = await call(c, 'attachment_read', { id: t.other.id });
    expect(refused.ok).toBe(false);
    expect(refused.data['code']).toBe('out_of_scope');
    const w = await t.as(t.run.id, 'worker');
    expect((await call(w, 'attachment_read', { id: t.other.id })).data['code']).toBe(
      'out_of_scope',
    );
    expect((await call(w, 'attachment_read', { id: t.text.id })).data).toMatchObject({
      readable: true,
    });
    const img = await raw(w, { id: t.png.id });
    expect((img.content as { type: string }[])[0]!.type).toBe('image');
  });

  it('is on every allow-list that carries the other file tools', async () => {
    expect(ATTACHMENT_TOOL_NAMES).toEqual([
      'attachments_list',
      'attachment_url',
      'attachment_read',
    ]);
    // Workers and graph agents are allowed the whole `krama` MCP server (`mcp__krama`), which holds all three.
    const { s } = await (async () => {
      const s = await system(
        undefined,
        {},
        [pack()],
        false,
        undefined,
        undefined,
        {},
        {
          attachments: { delivery: 'reference', workspaceDir: () => tmp() },
        },
      );
      live.push(s);
      return { s };
    })();
    const a = await upload(s.p, 'brief.txt', 'the brief');
    const run = await s.engine.runs.create(
      { packId: 'pack_demo', input: { text: 'x', attachments: [a.id] }, budget: { max: 10 } },
      user,
    );
    let ok = false;
    s.p.gateway.queue('author', worker('Draft v1'));
    s.p.gateway.queue(
      'orchestrator',
      playOrchestrator(
        s,
        async (c) => {
          await call(c, 'delegate_to_agent', { phaseId: 'draft', role: 'author', task: 'Write' });
          const spec = (s.p.agents as FakeAgentRuntime).spawned.find(
            (x) => x.definition.role === 'author',
          )!;
          expect(spec.allowedTools).toEqual(['mcp__krama']);
          expect(spec.systemPrompt).toContain('- `attachment_read`:');
          ok = true;
        },
        { state: 'input_required', text: 'waiting' },
      ),
    );
    await s.runner.start(run.id);
    await until(() => ok);
  });

  it('says in the prompt and guide how to read a file, per delivery mode', () => {
    const disk = {
      id: 'art_1',
      name: 'a.txt',
      mediaType: 'text/plain',
      size: 5,
      sha256: 'x',
      path: 'inputs/a.txt',
    };
    const ref = { ...disk, id: 'art_2', name: 'b.txt', path: undefined } as never;
    const onDisk = attachedFilesBlock([disk]);
    expect(onDisk).toContain('in the workspace at `inputs/a.txt`');
    expect(onDisk).not.toContain('attachment_read');
    expect(onDisk).not.toContain('attachment_url');
    const reference = attachedFilesBlock([ref]);
    expect(reference).toContain('not on disk: read it with `attachment_read`');
    expect(reference.indexOf('attachment_read')).toBeLessThan(reference.indexOf('attachment_url'));
    expect(reference).toContain('large or binary');
    const both = attachedFilesBlock([disk, ref]);
    expect(both.indexOf('inputs/a.txt')).toBeLessThan(both.indexOf('attachment_read'));
    const guide = kramaGuide({
      role: 'worker',
      delegation: 'krama',
      tools: [],
      callees: [],
      canSleep: false,
      canSchedule: false,
      sharedWorkspace: true,
      asksPeople: true,
      attachments: true,
    });
    const section = guide.split('## Attached files\n')[1]!.split('\n\n')[0]!;
    expect(section.indexOf('`inputs/`')).toBeLessThan(section.indexOf('`attachment_read`'));
    expect(section.indexOf('`attachment_read`')).toBeLessThan(section.indexOf('`attachment_url`'));
    expect(section).toContain('only for large or binary files');
  });
});
