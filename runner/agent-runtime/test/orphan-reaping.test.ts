import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import spawn from 'cross-spawn';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Ledger,
  commandLineHasConfig,
  defaultKillOps,
  defaultListenerOps,
  isLoopback,
  killTree,
  parseLsof,
  parseNetstat,
  resolveDirectLaunch,
  scriptFromShim,
  type Listener,
  type OrphanOps,
  type ShimFs,
} from '../src/index.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama orphan '));
  dirs.push(d);
  return d;
};
const pids: number[] = [];

afterEach(async () => {
  // Whatever a test left running, even after a failure.
  for (const p of pids.splice(0)) {
    if (defaultKillOps.isAlive(p)) await killTree(p, { graceMs: 200 });
  }
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* a just-killed child can hold the folder for a moment on Windows */
    }
  }
});

// ---- shim files as npm and pnpm write them --------------------------------------------------------

const NPM_SHIM = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\a2a-claude\\dist\\cli.js" %*',
  '',
].join('\r\n');

const PNPM_SHIM = [
  '@SETLOCAL',
  '@IF NOT DEFINED NODE_PATH (',
  '  @SET "NODE_PATH=C:\\x\\node_modules\\.pnpm\\node_modules"',
  ')',
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\..\\a2a-claude\\dist\\cli.js" %*',
  ') ELSE (',
  '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
  '  node  "%~dp0\\..\\a2a-claude\\dist\\cli.js" %*',
  ')',
  '',
].join('\r\n');

/** A fake file system keyed by Windows paths. */
const fakeFs = (files: Record<string, string>): ShimFs => {
  const m = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    exists: (p) => m.has(p.toLowerCase()),
    read: (p) => m.get(p.toLowerCase()),
  };
};
const BIN = 'C:\\proj\\node_modules\\.bin';
const CLI = 'C:\\proj\\node_modules\\a2a-claude\\dist\\cli.js';
const NODE = 'C:\\node\\node.exe';
const launch = (
  files: Record<string, string>,
  command = 'a2a-claude',
  over: { platform?: NodeJS.Platform; path?: string } = {},
) =>
  resolveDirectLaunch(
    { command, args: ['x'] },
    {
      platform: over.platform ?? 'win32',
      env: { Path: over.path ?? `C:\\other;${BIN}` },
      execPath: NODE,
      fs: fakeFs(files),
    },
  );

describe('resolving a .cmd shim to the script behind it', () => {
  it('reads the script path out of an npm shim', () => {
    expect(scriptFromShim(NPM_SHIM)).toBe('..\\a2a-claude\\dist\\cli.js');
  });
  it('reads the script path out of a pnpm shim', () => {
    expect(scriptFromShim(PNPM_SHIM)).toBe('..\\a2a-claude\\dist\\cli.js');
  });
  it('ignores a shim that does not run a js file', () => {
    expect(scriptFromShim('@ECHO off\r\n"%dp0%\\tool.exe" %*\r\n')).toBeUndefined();
  });

  it('starts node on the script, keeping the caller arguments', () => {
    const r = launch({ [`${BIN}\\a2a-claude.cmd`]: NPM_SHIM, [CLI]: '' });
    expect(r).toEqual({ command: NODE, args: [CLI, 'x'] });
  });
  it('works for a pnpm shim and an absolute .cmd path', () => {
    const files = { [`${BIN}\\a2a-claude.cmd`]: PNPM_SHIM, [CLI]: '' };
    expect(launch(files, `${BIN}\\a2a-claude.cmd`)).toEqual({ command: NODE, args: [CLI, 'x'] });
    expect(launch(files, `${BIN}\\a2a-claude`)).toEqual({ command: NODE, args: [CLI, 'x'] });
  });
  it('prefers a node.exe that sits next to the shim, as the shim does', () => {
    const local = `${BIN}\\node.exe`;
    const r = launch({ [`${BIN}\\a2a-claude.cmd`]: NPM_SHIM, [CLI]: '', [local]: '' });
    expect(r.command).toBe(local);
  });
  it('runs a bare JS bin with node', () => {
    const js = 'C:\\tools\\wrapper.mjs';
    expect(launch({ [js]: '' }, js)).toEqual({ command: NODE, args: [js, 'x'] });
  });
  it('falls back to the original command when the shim cannot be understood', () => {
    const orig = { command: 'a2a-claude', args: ['x'] };
    // Unreadable script reference.
    expect(launch({ [`${BIN}\\a2a-claude.cmd`]: '@ECHO off\r\nfoo.exe %*' })).toEqual(orig);
    // Script it names is missing.
    expect(launch({ [`${BIN}\\a2a-claude.cmd`]: NPM_SHIM })).toEqual(orig);
    // Not on PATH at all.
    expect(launch({})).toEqual(orig);
    // A real executable wins over a shim of the same name.
    const both = {
      [`${BIN}\\a2a-claude.exe`]: '',
      [`${BIN}\\a2a-claude.cmd`]: NPM_SHIM,
      [CLI]: '',
    };
    expect(launch(both)).toEqual(orig);
  });
  it('does nothing off Windows', () => {
    const files = { [`${BIN}\\a2a-claude.cmd`]: NPM_SHIM, [CLI]: '' };
    expect(launch(files, 'a2a-claude', { platform: 'linux' })).toEqual({
      command: 'a2a-claude',
      args: ['x'],
    });
  });
  it('uses win32 path rules even when tests run elsewhere', () => {
    expect(win32.resolve(BIN, '..\\a2a-claude\\dist\\cli.js')).toBe(CLI);
  });
});

// ---- ledger ---------------------------------------------------------------------------------------

const ledgerIn = () => new Ledger(join(tmp(), 'agents', 'ledger.json'));
const CFG = 'C:\\data\\agents\\agt_1\\config.json';
const listener = (over: Partial<Listener> = {}): Listener => ({
  pid: 500,
  address: '127.0.0.1',
  commandLine: `"node.exe" "C:\\x\\cli.js" --config ${CFG} --port 4100`,
  ...over,
});
const fakeOps = (o: Partial<OrphanOps> & { alive?: number[] } = {}) => {
  const killed: number[] = [];
  const ops: OrphanOps = {
    isAlive: (p) => (o.alive ?? []).includes(p),
    answers: async () => false,
    kill: async (p) => void killed.push(p),
    platform: 'win32',
    ...o,
  };
  return { ops, killed };
};

describe('ledger entries', () => {
  it('stores the config path and reads old files that lack it', async () => {
    const l = ledgerIn();
    await l.add({ id: 'a', pid: 1, port: 2, startedAt: 't', configPath: CFG });
    expect(l.entries()).toEqual([{ id: 'a', pid: 1, port: 2, startedAt: 't', configPath: CFG }]);
    await l.add({ id: 'b', pid: 1, port: 2, startedAt: 't', listenerPid: 7 });
    expect(l.entries()[1]?.listenerPid).toBe(7);

    const file = join(tmp(), 'old.json');
    writeFileSync(
      file,
      JSON.stringify([{ id: 'old', pid: 9, port: 8, startedAt: 't' }, 'junk', null, { id: 3 }]),
    );
    const old = new Ledger(file);
    expect(old.entries()).toEqual([{ id: 'old', pid: 9, port: 8, startedAt: 't' }]);
    await old.add({ id: 'new', pid: 1, port: 2, startedAt: 't', configPath: CFG });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(2);
  });
});

describe('reaping orphans', () => {
  it('kills by pid when it is alive and answers', async () => {
    const l = ledgerIn();
    await l.add({ id: 'a', pid: 10, port: 4100, startedAt: 't', configPath: CFG });
    const { ops, killed } = fakeOps({
      alive: [10],
      answers: async () => true,
      listeners: async () => {
        throw new Error('must not look up the port when the pid is good');
      },
    });
    expect(await l.reapOrphans(ops)).toEqual(['a']);
    expect(killed).toEqual([10]);
    expect(l.entries()).toEqual([]);
  });

  it('finds the real process by port and config path when the recorded pid is dead', async () => {
    const l = ledgerIn();
    await l.add({ id: 'a', pid: 10, port: 4100, startedAt: 't', configPath: CFG });
    const asked: number[] = [];
    const { ops, killed } = fakeOps({
      listeners: async (port) => (asked.push(port), [listener()]),
    });
    expect(await l.reapOrphans(ops)).toEqual(['a']);
    expect(asked).toEqual([4100]);
    expect(killed).toEqual([500]);
  });

  it('matches the config path ignoring case and slash direction on Windows', async () => {
    const l = ledgerIn();
    await l.add({ id: 'a', pid: 10, port: 4100, startedAt: 't', configPath: CFG });
    const cmd = `node cli.js --config ${CFG.replace(/\\/g, '/').toUpperCase()}`;
    const { ops, killed } = fakeOps({ listeners: async () => [listener({ commandLine: cmd })] });
    expect(await l.reapOrphans(ops)).toEqual(['a']);
    expect(killed).toEqual([500]);
  });

  it('kills the wrapper recorded at ready time without asking for command lines', async () => {
    const l = ledgerIn();
    await l.add({
      id: 'a',
      pid: 10,
      port: 4100,
      startedAt: 't',
      configPath: CFG,
      listenerPid: 500,
    });
    const { ops, killed } = fakeOps({
      answers: async () => true,
      owners: async () => [{ pid: 500, address: '127.0.0.1' }],
      listeners: async () => {
        throw new Error('must not run the slow command-line lookup');
      },
    });
    expect(await l.reapOrphans(ops)).toEqual(['a']);
    expect(killed).toEqual([500]);
  });

  it('refuses a recorded wrapper pid that no longer owns the port, is not loopback, or does not answer', async () => {
    const l = ledgerIn();
    await l.add({
      id: 'a',
      pid: 10,
      port: 4100,
      startedAt: 't',
      configPath: CFG,
      listenerPid: 500,
    });
    for (const [owners, answers] of [
      [[{ pid: 777, address: '127.0.0.1' }], true], // pid reused, someone else holds the port
      [[{ pid: 500, address: '0.0.0.0' }], true],
      [[{ pid: 500, address: '127.0.0.1' }], false],
    ] as const) {
      const { ops, killed } = fakeOps({
        answers: async () => answers,
        owners: async () => [...owners],
      });
      expect(await l.reapOrphans(ops)).toEqual([]);
      expect(killed).toEqual([]);
      await l.add({
        id: 'a',
        pid: 10,
        port: 4100,
        startedAt: 't',
        configPath: CFG,
        listenerPid: 500,
      });
    }
  });

  it('refuses a process that only matches the port', async () => {
    const l = ledgerIn();
    await l.add({ id: 'a', pid: 10, port: 4100, startedAt: 't', configPath: CFG });
    const { ops, killed } = fakeOps({
      listeners: async () => [listener({ commandLine: 'postgres.exe -p 4100' })],
    });
    expect(await l.reapOrphans(ops)).toEqual([]);
    expect(killed).toEqual([]);
  });

  it('refuses a config-path match that is not on loopback, and a different agent config', async () => {
    const l = ledgerIn();
    await l.add({ id: 'a', pid: 10, port: 4100, startedAt: 't', configPath: CFG });
    const { ops, killed } = fakeOps({
      listeners: async () => [
        listener({ address: '0.0.0.0' }),
        listener({ pid: 501, address: '192.168.1.5' }),
        listener({
          pid: 502,
          commandLine: 'node cli.js --config C:\\data\\agents\\agt_10\\config.json',
        }),
      ],
    });
    expect(await l.reapOrphans(ops)).toEqual([]);
    expect(killed).toEqual([]);
  });

  it('does not look up the port for an old entry with no config path', async () => {
    const l = ledgerIn();
    await l.add({ id: 'a', pid: 10, port: 4100, startedAt: 't' });
    const { ops, killed } = fakeOps({
      listeners: async () => {
        throw new Error('must not be called');
      },
    });
    expect(await l.reapOrphans(ops)).toEqual([]);
    expect(killed).toEqual([]);
  });

  it('survives a failing lookup and clears the ledger', async () => {
    const l = ledgerIn();
    await l.add({ id: 'a', pid: 10, port: 4100, startedAt: 't', configPath: CFG });
    const { ops } = fakeOps({
      listeners: async () => {
        throw new Error('powershell missing');
      },
    });
    expect(await l.reapOrphans(ops)).toEqual([]);
    expect(l.entries()).toEqual([]);
  });
});

describe('listener helpers', () => {
  it('knows loopback addresses', () => {
    for (const a of ['127.0.0.1', '127.1.2.3', '::1', '[::1]', '::ffff:127.0.0.1'])
      expect(isLoopback(a), a).toBe(true);
    for (const a of ['0.0.0.0', '::', '*', '10.0.0.1', '192.168.0.2'])
      expect(isLoopback(a), a).toBe(false);
  });
  it('compares command lines per platform', () => {
    expect(commandLineHasConfig('x --config /a/B/c.json', '/a/B/c.json', 'linux')).toBe(true);
    expect(commandLineHasConfig('x --config /a/b/c.json', '/a/B/c.json', 'linux')).toBe(false);
    expect(commandLineHasConfig('x', '', 'linux')).toBe(false);
  });
  it('parses lsof field output', () => {
    expect(parseLsof('p123\nn127.0.0.1:4100\np456\nn[::1]:4100\nn*:4100\n')).toEqual([
      { pid: 123, address: '127.0.0.1' },
      { pid: 456, address: '[::1]' },
      { pid: 456, address: '*' },
    ]);
  });
  it('parses netstat output for one port', () => {
    const out = [
      'Active Connections',
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:4100         0.0.0.0:0              LISTENING       123',
      '  TCP    0.0.0.0:41000          0.0.0.0:0              LISTENING       7',
      '  TCP    [::1]:4100             [::]:0                 LISTENING       456',
      '  TCP    127.0.0.1:4100         127.0.0.1:5000         ESTABLISHED     123',
    ].join('\r\n');
    expect(parseNetstat(out, 4100)).toEqual([
      { pid: 123, address: '127.0.0.1' },
      { pid: 456, address: '::1' },
    ]);
  });
});

// ---- the real thing -------------------------------------------------------------------------------

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
const until = async (cond: () => boolean | Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out waiting');
};
const answersOn = (port: number) =>
  fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }).then(
    (r) => r.ok,
    () => false,
  );

/** Starts a fake wrapper through a real .cmd shim (cmd.exe, then node). Returns the shim pid and what it listens on. */
async function startShimmedWrapper() {
  const dir = tmp();
  mkdirSync(join(dir, 'bin'));
  const server = join(dir, 'bin', 'server.js');
  writeFileSync(
    server,
    [
      "const http = require('node:http');",
      'const a = process.argv;',
      "const port = Number(a[a.indexOf('--port') + 1]);",
      "http.createServer((q, r) => r.end('ok')).listen(port, '127.0.0.1');",
    ].join('\n'),
  );
  // The shape npm writes: cmd.exe runs the shim, the shim runs node.
  const shim = join(dir, 'bin', 'fake-wrapper.cmd');
  writeFileSync(shim, '@ECHO off\r\nnode "%~dp0\\server.js" %*\r\n');
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, '{}');
  const port = await freePort();
  const child = spawn(shim, ['--config', configPath, '--port', String(port)], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const shimPid = child.pid!;
  pids.push(shimPid);
  await until(() => answersOn(port));
  return { dir, configPath, port, shimPid };
}

const realOps = {
  isAlive: (p: number) => defaultKillOps.isAlive(p),
  answers: answersOn,
  kill: (p: number) => killTree(p, { graceMs: 1000 }),
};

describe('a crash that leaves only the real process behind', () => {
  // A real process, found through a real shim: it runs with KRAMA_SLOW_TESTS=1, also on a hosted Windows runner
  // (ci.yml, job slow-windows). No command-line lookup is made, which is what was too slow there (#77).
  it.skipIf(process.platform !== 'win32' || process.env['KRAMA_SLOW_TESTS'] !== '1')(
    'is found by the pid recorded at ready time and killed, through a real .cmd shim',
    async () => {
      const { dir, configPath, port, shimPid } = await startShimmedWrapper();

      // What the runtime records once the agent answers.
      const owner = (await defaultListenerOps.owners(port)).find((o) => isLoopback(o.address));
      expect(owner, 'netstat should show the node process listening').toBeDefined();
      expect(owner!.pid).not.toBe(shimPid);
      pids.push(owner!.pid);
      const ledger = new Ledger(join(dir, 'ledger.json'));
      await ledger.add({
        id: 'agt_1',
        pid: shimPid,
        port,
        startedAt: 't',
        configPath,
        listenerPid: owner!.pid,
      });

      // The crash: only the intermediate process dies, with no tree kill.
      process.kill(shimPid);
      await until(() => !defaultKillOps.isAlive(shimPid));
      expect(defaultKillOps.isAlive(owner!.pid)).toBe(true);
      expect(await answersOn(port)).toBe(true);

      const reaped = await ledger.reapOrphans({
        ...realOps,
        owners: (p) => defaultListenerOps.owners(p),
        listeners: async () => {
          throw new Error('the slow command-line lookup must not be needed');
        },
      });
      expect(reaped).toEqual(['agt_1']);
      await until(() => !defaultKillOps.isAlive(owner!.pid));
      expect(await answersOn(port)).toBe(false);
    },
    180_000,
  );

  // The fallback for ledgers without a recorded wrapper pid asks Windows for command lines, which takes over a
  // minute on hosted Windows runners (kramahq/krama#77), so it is not run on CI.
  it.skipIf(
    process.platform !== 'win32' || !!process.env['CI'] || process.env['KRAMA_SLOW_TESTS'] !== '1',
  )(
    'is found by port and config path when no wrapper pid was recorded',
    async () => {
      const { dir, configPath, port, shimPid } = await startShimmedWrapper();
      const ledger = new Ledger(join(dir, 'ledger.json'));
      await ledger.add({ id: 'agt_1', pid: shimPid, port, startedAt: 't', configPath });

      const real = (await defaultListenerOps.listeners(port)).find((l) =>
        commandLineHasConfig(l.commandLine, configPath, 'win32'),
      );
      expect(real, 'the node process should be found by port and config').toBeDefined();
      expect(real!.pid).not.toBe(shimPid);
      pids.push(real!.pid);

      process.kill(shimPid);
      await until(() => !defaultKillOps.isAlive(shimPid));
      expect(defaultKillOps.isAlive(real!.pid)).toBe(true);

      const reaped = await ledger.reapOrphans({
        ...realOps,
        listeners: (p) => defaultListenerOps.listeners(p),
      });
      expect(reaped).toEqual(['agt_1']);
      await until(() => !defaultKillOps.isAlive(real!.pid));
      expect(await answersOn(port)).toBe(false);
    },
    180_000,
  );
});
