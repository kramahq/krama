import { describe, expect, it } from 'vitest';
import { resolveConnection } from '../src/commands/remote.js';
import { table } from '../src/commands/format.js';
import { cli, fakeFetch, type Call } from './helpers.js';

const TOKEN = 'secret-token-0123456789';
const env = { KRAMA_TOKEN: TOKEN };

const run = (over: Record<string, unknown> = {}) => ({
  id: 'run_1',
  title: 'Write notes',
  status: 'running',
  pack: { id: 'pack_demo', version: '0.1.0', sha: 'x' },
  mode: 'autopilot',
  budget: { max: { amount: 5, currency: 'USD' }, spent: { amount: 1.5, currency: 'USD' } },
  pendingDecisions: 0,
  createdAt: '2026-01-01T00:00:00Z',
  ...over,
});
const decision = {
  id: 'dec_1',
  kind: 'approval',
  status: 'pending',
  runId: 'run_1',
  title: 'Approve the notes',
  options: [],
};

describe('connection', () => {
  const files = (map: Record<string, string>) => (p: string) =>
    Object.entries(map).find(([k]) => p.replace(/\\/g, '/').endsWith(k))?.[1];

  it('prefers the flag, then the environment, then the token file', () => {
    const read = files({ 'h/token': 'from-file\n' });
    expect(
      resolveConnection({ token: 'flag', home: 'h' }, { KRAMA_TOKEN: 'env' }, read).token,
    ).toBe('flag');
    expect(resolveConnection({ home: 'h' }, { KRAMA_TOKEN: 'env' }, read).token).toBe('env');
    expect(resolveConnection({ home: 'h' }, {}, read).token).toBe('from-file');
    expect(resolveConnection({}, { KRAMA_HOME: 'h' }, read).token).toBe('from-file');
  });
  it('takes the url from the flag, then KRAMA_URL, then the default, without a trailing slash', () => {
    const read = () => 'tok';
    expect(resolveConnection({ url: 'http://a:1/' }, { KRAMA_URL: 'http://b' }, read).url).toBe(
      'http://a:1',
    );
    expect(resolveConnection({}, { KRAMA_URL: 'http://b' }, read).url).toBe('http://b');
    expect(resolveConnection({}, {}, read).url).toBe('http://127.0.0.1:4747');
  });
  it('says what to do when there is no token', async () => {
    const r = await cli(['packs', '--home', 'nowhere-at-all'], {
      env: {},
      readFile: () => undefined,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain('No access token');
  });
});

describe('krama sandbox', () => {
  const view = (setting: string) => ({
    packId: 'pack_sdlc',
    setting,
    canChange: true,
    resolves: [{ where: 'this_server', sandboxed: setting !== 'off', reason: 'Because.' }],
  });

  it('shows the setting of a pack and what it comes to', async () => {
    const { fetch } = fakeFetch(() => ({ body: view('auto') }));
    const r = await cli(['sandbox', 'pack_sdlc'], { env, fetch });
    expect(r.code).toBe(0);
    expect(r.out).toContain('Sandbox of pack_sdlc: automatic');
    expect(r.out).toContain('Because.');
  });
  it('changes it, and warns in plain words when it is off', async () => {
    const calls: Call[] = [];
    const { fetch } = fakeFetch((c) => {
      calls.push(c);
      return { body: view('off') };
    });
    const r = await cli(['sandbox', 'pack_sdlc', 'off'], { env, fetch });
    expect(r.code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0])).toContain('/packs/pack_sdlc/sandbox');
    expect(JSON.stringify(calls[0])).toContain('PUT');
    expect(r.out).toContain('can use this computer and your logins like you can');
  });
  it('refuses a setting that does not exist without calling the server', async () => {
    const { fetch } = fakeFetch(() => {
      throw new Error('not called');
    });
    expect((await cli(['sandbox', 'pack_sdlc', 'maybe'], { env, fetch })).code).toBe(2);
    expect((await cli(['sandbox'], { env, fetch })).code).toBe(2);
  });
});

describe('help and usage', () => {
  it('prints help with no command and lists every command', async () => {
    const r = await cli([]);
    expect(r.code).toBe(0);
    for (const c of [
      'serve',
      'status',
      'packs',
      'run',
      'runs',
      'stop',
      'pause',
      'resume',
      'inbox',
      'decide',
      'pack validate',
    ])
      expect(r.out).toContain(`  ${c}`);
  });
  it('shows a command its flags', async () => {
    const r = await cli(['run', '--help']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('--param');
    expect(r.out).toContain('--watch');
  });
  it('exits 2 for an unknown command, flag or missing argument', async () => {
    const { fetch } = fakeFetch(() => ({ body: {} }));
    expect((await cli(['nope'])).code).toBe(2);
    expect((await cli(['packs', '--bogus'], { env, fetch })).code).toBe(2);
    expect((await cli(['run'], { env, fetch })).code).toBe(2);
    expect((await cli(['run', 'p', '--mode', 'wild'], { env, fetch })).code).toBe(2);
    expect((await cli(['run', 'p', '--param', 'novalue'], { env, fetch })).code).toBe(2);
    expect((await cli(['run', 'p', '--budget', 'lots'], { env, fetch })).code).toBe(2);
    expect((await cli(['decide', 'dec_1'], { env, fetch })).code).toBe(2);
    expect((await cli(['stop'], { env, fetch })).code).toBe(2);
  });
});

describe('errors', () => {
  it('reports an unreachable server on one line, exit 1', async () => {
    const fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof globalThis.fetch;
    const r = await cli(['status', '--url', 'http://127.0.0.1:1'], { env, fetch });
    expect(r.code).toBe(1);
    expect(r.err.trim().split('\n')).toHaveLength(1);
    expect(r.err).toContain('Cannot reach the Krama server at http://127.0.0.1:1');
  });
  it('reports a wrong token, exit 1, without printing it', async () => {
    const { fetch } = fakeFetch(() => ({ status: 401, body: { title: 'Unauthorized' } }));
    const r = await cli(['packs'], { env, fetch });
    expect(r.code).toBe(1);
    expect(r.err).toContain('rejected the access token');
    expect(r.err).not.toContain(TOKEN);
  });
});

describe('commands', () => {
  it('sends the bearer token and counts active runs and pending decisions', async () => {
    const { fetch, calls } = fakeFetch((c) => {
      if (c.path === '/health') return { body: { status: 'ok', version: '1.2.3', components: {} } };
      if (c.path.startsWith('/runs'))
        return { body: { items: [run(), run({ id: 'run_2', status: 'completed' })] } };
      if (c.path.startsWith('/decisions')) return { body: { items: [decision], total: 1 } };
    });
    const r = await cli(['status'], { env, fetch });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Server:\s+ok \(version 1\.2\.3\)/);
    expect(r.out).toMatch(/Active runs:\s+1/);
    expect(r.out).toMatch(/Pending decisions:\s+1/);
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('lists packs aligned, and as raw JSON with --json', async () => {
    const page = {
      items: [
        { id: 'pack_a', name: 'Alpha', version: '1.0.0' },
        { id: 'pack_long_id', name: 'B', version: '0.2.0' },
      ],
    };
    const { fetch } = fakeFetch(() => ({ body: page }));
    const text = await cli(['packs'], { env, fetch });
    expect(text.out.split('\n')[0]).toBe('ID            NAME   VERSION');
    expect(text.out).toContain('pack_a        Alpha  1.0.0');
    expect(JSON.parse((await cli(['packs', '--json'], { env, fetch })).out)).toEqual(page);
  });

  it('lists only installed packs, and says how many official ones could be installed', async () => {
    const page = {
      items: [
        { id: 'pack_a', name: 'Alpha', version: '1.0.0', status: 'installed' },
        { id: 'pack_deck', name: 'deck', version: '0.1.0', status: 'available' },
        { id: 'pack_sdlc', name: 'sdlc', version: '0.1.0', status: 'available' },
      ],
    };
    const { fetch } = fakeFetch(() => ({ body: page }));
    const text = await cli(['packs'], { env, fetch });
    expect(text.out).toContain('pack_a');
    expect(text.out).not.toContain('pack_deck');
    expect(text.out).toContain('2 official packs are available to install from the Packs page.');
  });

  it('creates a run with the body the contract expects', async () => {
    const { fetch, calls } = fakeFetch(() => ({ body: run({ status: 'planning' }) }));
    const r = await cli(
      [
        'run',
        'pack_demo',
        '--input',
        'hello',
        '--param',
        'a=1',
        '--param',
        'b=x=y',
        '--project',
        'proj_1',
        '--budget',
        '2.5',
        '--mode',
        'review',
      ],
      { env, fetch },
    );
    expect(r.code).toBe(0);
    expect(r.out).toBe('Run run_1 planning\n');
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/runs',
      body: {
        packId: 'pack_demo',
        projectId: 'proj_1',
        input: { text: 'hello', params: { a: '1', b: 'x=y' } },
        budget: { max: 2.5 },
        mode: 'review',
      },
    });
  });

  it('lists runs with a status filter, and shows one', async () => {
    const { fetch, calls } = fakeFetch((c) =>
      c.path.startsWith('/runs/run_1')
        ? { body: run({ pendingDecisions: 1 }) }
        : { body: { items: [run()] } },
    );
    const list = await cli(['runs', '--status', 'running,paused'], { env, fetch });
    expect(list.out).toContain('run_1');
    expect(calls[0]?.path).toContain('status=running%2Cpaused');
    const show = await cli(['runs', 'show', 'run_1'], { env, fetch });
    expect(show.out).toMatch(/Status:\s+running/);
    expect(show.out).toMatch(/Budget:\s+\$1\.50 of \$5\.00/);
    expect((await cli(['runs', 'show'], { env, fetch })).code).toBe(2);
  });

  it('stops, pauses and resumes through the run endpoints', async () => {
    const { fetch, calls } = fakeFetch(() => ({ body: run({ status: 'stopped' }) }));
    for (const c of ['stop', 'pause', 'resume'])
      expect((await cli([c, 'run_1'], { env, fetch })).code).toBe(0);
    expect(calls.map((c: Call) => `${c.method} ${c.path}`)).toEqual([
      'POST /runs/run_1/stop',
      'POST /runs/run_1/pause',
      'POST /runs/run_1/resume',
    ]);
  });

  it('shows the inbox and resolves a decision with a note', async () => {
    const { fetch, calls } = fakeFetch((c) =>
      c.method === 'POST'
        ? { body: { ...decision, status: 'resolved' } }
        : { body: { items: [decision] } },
    );
    const inbox = await cli(['inbox'], { env, fetch });
    expect(inbox.out).toContain('dec_1');
    expect(inbox.out).toContain('Approve the notes');
    expect(calls[0]?.path).toContain('status=pending');
    const d = await cli(['decide', 'dec_1', 'approve', '--note', 'looks good'], { env, fetch });
    expect(d.out).toBe('Decision dec_1 resolved\n');
    expect(calls[1]).toMatchObject({
      path: '/decisions/dec_1/resolve',
      body: { optionId: 'approve', input: 'looks good' },
    });
  });
});

describe('run --watch', () => {
  const watch = async (statuses: string[]) => {
    let i = 0;
    const sleeps: number[] = [];
    const { fetch } = fakeFetch((c) =>
      c.method === 'POST'
        ? { body: run({ status: 'planning' }) }
        : {
            body: run({
              status: statuses[Math.min(i++, statuses.length - 1)],
              statusReason: 'boom',
            }),
          },
    );
    const r = await cli(['run', 'pack_demo', '--watch'], {
      env,
      fetch,
      sleep: async (ms) => void sleeps.push(ms),
    });
    return { ...r, sleeps };
  };
  it('exits 0 when the run completes, printing each change once, polling every 2 s', async () => {
    const r = await watch(['running', 'running', 'completed']);
    expect(r.code).toBe(0);
    expect(r.out).toBe('Run run_1 planning\nRun run_1 running\nRun run_1 completed\n');
    expect(r.sleeps).toEqual([2000, 2000, 2000]);
  });
  it('exits 3 when a decision is needed', async () => {
    const r = await watch(['running', 'awaiting_decision']);
    expect(r.code).toBe(3);
    expect(r.out).toContain('krama inbox');
  });
  it('exits 1 when the run fails or is stopped', async () => {
    const failed = await watch(['failed']);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('boom');
    expect((await watch(['stopped'])).code).toBe(1);
  });
});

describe('table', () => {
  it('pads every column but the last and trims line ends', () => {
    expect(table(['A', 'BB'], [['xxx', 'y']])).toBe('A    BB\nxxx  y');
  });
});
