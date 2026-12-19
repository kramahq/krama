import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { API_BASE_PATH, type Run, type Schedule } from '@kramahq/contract';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { DEMO_PACK, loadConfig, serve, type RunningServer } from '../src/index.js';

const run = promisify(execFile);
const TOKEN = 'test-token-0123456789abcdef';
const V1 = API_BASE_PATH;

const scratch = mkdtempSync(join(tmpdir(), 'krama serve '));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const packText = (name: string, extra = '') => `
name: ${name}
version: 0.1.0
description: Drafts release notes.
engine: ">=0.1.0"
orchestrator: planner
agents:
  planner:
    config:
      agentCard: { name: planner, description: Plans the work }
      claude: { model: claude-sonnet-5-5 }
${extra}`;

let n = 0;
const packDir = (text: string, file = 'krama-pack.yaml'): string => {
  const d = join(scratch, `pack-${++n}`);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, file), text);
  return d;
};

const open: RunningServer[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

async function start(packs: string[], extra: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(scratch, 'home-'));
  const problems: [string, string][] = [];
  const s = await serve({
    argv: ['--home', home, '--token', TOKEN, '--port', '0', ...packs.flatMap((p) => ['--pack', p])],
    // The official packs come from the network; these tests are about packs on disk.
    env: { KRAMA_OFFICIAL_SOURCE: 'off' },
    onError: (e, where) => void problems.push([where, (e as Error).message]),
    krama: { engineVersion: '0.3.0', tickMs: 3_600_000, ...extra },
  });
  open.push(s);
  return { s, problems, home };
}
const get = (s: RunningServer, path: string) =>
  s.app.inject({
    method: 'GET',
    url: `${V1}${path}`,
    headers: { authorization: `Bearer ${TOKEN}` },
  });

// Each test starts a whole server; with every package's tests running at once that can take longer than the default.
vi.setConfig({ testTimeout: 60_000 });

/** Real clocks, timers and a server that exits by itself take seconds: they run with KRAMA_SLOW_TESTS=1, as CI and releases do. */
const slow = process.env.KRAMA_SLOW_TESTS === '1';
const slowIt = it.skipIf(!slow);

describe('packs at start-up', () => {
  it('loads the pack directories named with --pack, and lists them like any other pack', async () => {
    const a = packDir(packText('notes'));
    const b = packDir(packText('plans'));
    const { s, problems } = await start([a, b]);
    expect(problems).toEqual([]);
    const ids = ((await get(s, '/packs')).json() as { items: { id: string }[] }).items.map(
      (p) => p.id,
    );
    expect(ids).toEqual(expect.arrayContaining(['pack_notes', 'pack_plans']));
    // a run can be created on it
    const res = await s.app.inject({
      method: 'POST',
      url: `${V1}/runs`,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { packId: 'pack_notes', input: { text: 'x' } },
    });
    expect(res.statusCode).toBe(201);
    expect((res.json() as Run).pack.id).toBe('pack_notes');
  });

  it('skips a pack that does not load, with one line each, and starts anyway', async () => {
    const good = packDir(packText('notes'));
    const noFile = join(scratch, 'does-not-exist');
    const badYaml = packDir('name: [oops');
    const unknownKey = packDir(packText('weird', 'surprise: true'));
    const tooNew = packDir(packText('future').replace('>=0.1.0', '>=9.0.0'));
    const dup = packDir(packText('notes'));
    const { s, problems } = await start([noFile, badYaml, unknownKey, tooNew, good, dup]);
    expect(problems).toHaveLength(5);
    for (const [where, message] of problems) {
      expect(where).toBe('pack');
      expect(message).toMatch(/^skipped /);
      expect(message).not.toContain('\n');
    }
    expect(problems[3]![1]).toContain('needs Krama >=9.0.0');
    expect(problems[4]![1]).toContain('already available');
    const ids = ((await get(s, '/packs')).json() as { items: { id: string }[] }).items.map(
      (p) => p.id,
    );
    expect(ids).toEqual(['pack_notes']);
    expect((await get(s, '/health')).statusCode).toBe(200);
  });

  it('reads KRAMA_PACKS as a path list, after the flags, once each', () => {
    const a = packDir(packText('a'));
    const b = packDir(packText('b'));
    const c = loadConfig({
      argv: ['--home', scratch, '--token', TOKEN, '--pack', a],
      env: { KRAMA_PACKS: [b, a, ''].join(delimiter) },
    });
    expect(c.packs).toEqual([a, b]);
    expect(loadConfig({ argv: ['--home', scratch, '--token', TOKEN], env: {} }).packs).toEqual([]);
  });

  slowIt(
    'runs on what the caller passes in too, and exports the demo pack for other packages',
    async () => {
      const { s } = await start([], { packs: [DEMO_PACK] });
      const ids = ((await get(s, '/packs')).json() as { items: { id: string }[] }).items.map(
        (p) => p.id,
      );
      expect(ids).toEqual([DEMO_PACK.id]);
    },
  );
});

describe('serve with the timer loop running', () => {
  slowIt(
    'starts a run from a schedule by the real clock and timer',
    async () => {
      const started: string[] = [];
      const fast = await start([], { packs: [DEMO_PACK], tickMs: 40 });
      vi.spyOn(fast.s.krama.runner, 'start').mockImplementation(
        async (id) => void started.push(id),
      );
      const created = await fast.s.app.inject({
        method: 'POST',
        url: `${V1}/schedules`,
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: {
          name: 'Quick',
          pack: { id: DEMO_PACK.id, pin: 'latest' },
          trigger: { type: 'interval', everySeconds: 0.2 },
          input: { text: 'go' },
          policies: { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1 },
          budget: { perRun: { amount: 1, currency: 'USD' } },
        },
      });
      expect(created.statusCode).toBe(201);
      const id = (created.json() as Schedule).id;
      const deadline = Date.now() + 15_000;
      let runs: Run[] = [];
      while (Date.now() < deadline && runs.length === 0) {
        await new Promise((r) => setTimeout(r, 50));
        runs = ((await get(fast.s, `/schedules/${id}/runs`)).json() as { items: Run[] }).items;
      }
      expect(runs).toHaveLength(1);
      expect(runs[0]!.trigger).toEqual({ type: 'schedule', scheduleId: id });
      expect(started).toContain(runs[0]!.id);
    },
    30_000,
  );

  slowIt(
    'closes cleanly: a process with the loop running, a pack and a schedule exits by itself',
    async () => {
      const dist = fileURLToPath(new URL('../dist/index.js', import.meta.url));
      const home = mkdtempSync(join(scratch, 'child-'));
      const script = `
      import { serve, DEMO_PACK, DEMO_DEFINITIONS } from ${JSON.stringify('file:///' + dist.replace(/\\/g, '/'))};
      const s = await serve({
        argv: ['--home', ${JSON.stringify(home)}, '--token', ${JSON.stringify(TOKEN)}, '--port', '0'],
        env: {},
        krama: { packs: [DEMO_PACK], definitions: DEMO_DEFINITIONS, tickMs: 20 },
      });
      const r = await s.app.inject({ method: 'POST', url: '/api/v1/schedules',
        headers: { authorization: 'Bearer ' + ${JSON.stringify(TOKEN)} },
        payload: { name: 'Hourly', pack: { id: DEMO_PACK.id, pin: 'latest' },
          trigger: { type: 'interval', everySeconds: 3600 }, input: {},
          policies: { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1 },
          budget: { perRun: { amount: 1, currency: 'USD' } } } });
      if (r.statusCode !== 201) throw new Error('create failed ' + r.statusCode);
      await new Promise((r) => setTimeout(r, 300)); // the loop looks a few times
      await s.close();
      await s.close(); // safe twice
      console.log('closed');
    `;
      // No process.exit in the script: if a timer or socket is left open, this does not finish.
      const out = await run(process.execPath, ['--input-type=module', '-e', script], {
        timeout: 60_000,
      });
      expect(out.stdout.trim()).toBe('closed');
    },
    90_000,
  );
});
