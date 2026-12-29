import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentStartError,
  AgentTools,
  BackendRegistry,
  Wrappers,
  cliVersion,
  pinnedWrapper,
  type BackendDescriptor,
  type CommandRunner,
  type RuntimeSpawnSpec,
} from '../src/index.js';

const builtins = BackendRegistry.withBuiltins();
const codex = builtins.get('a2a-codex')!;
const claude = builtins.get('a2a-claude')!;
const withPackage = (p: Partial<BackendDescriptor['package']>): BackendDescriptor => ({
  ...codex,
  package: { ...codex.package, ...p },
});

/** npm in a fake: it makes the folders a real install makes, or fails. */
function fakeNpm(o: { code?: number; stderr?: string; lockIntegrity?: string } = {}) {
  const calls: { command: string; args: readonly string[]; cwd?: string }[] = [];
  const run: CommandRunner = async (command, args, options) => {
    calls.push({ command, args, ...(options?.cwd ? { cwd: options.cwd } : {}) });
    if (o.code) return { code: o.code, stdout: '', stderr: o.stderr ?? '' };
    const spec = args.at(-1)!;
    const at = spec.lastIndexOf('@');
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    mkdirSync(join(options!.cwd!, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(options!.cwd!, 'node_modules', '.bin', 'a2a-codex'), '#!/bin/sh');
    writeFileSync(
      join(options!.cwd!, 'node_modules', '.package-lock.json'),
      JSON.stringify({
        packages: { [`node_modules/${name}`]: { version, integrity: o.lockIntegrity } },
      }),
    );
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}
const make = (run: CommandRunner, platform: NodeJS.Platform = 'linux') => {
  const root = mkdtempSync(join(tmpdir(), 'krama-wrap-'));
  return { root, w: new Wrappers({ root, platform, run }) };
};

describe('wrappers the runner installs for itself', () => {
  it('pins the version the descriptor names, and nothing it does not', () => {
    expect(pinnedWrapper(codex)).toMatchObject({
      name: 'a2a-codex',
      version: '2.3.0',
      bin: 'a2a-codex',
    });
    expect(
      pinnedWrapper(withPackage({ version: '^2.0.0', minVersion: undefined })),
    ).toBeUndefined();
    expect(pinnedWrapper(withPackage({ name: 'a2a-codex; rm -rf ~' }))).toBeUndefined();
    expect(pinnedWrapper(withPackage({ name: 'git+https://evil.test/x' }))).toBeUndefined();
    expect(pinnedWrapper(withPackage({ bin: '../../sh' }))).toBeUndefined();
  });

  it('installs into its own folder, once, the first time it is needed, with scripts off', async () => {
    const npm = fakeNpm();
    const { root, w } = make(npm.run);
    const p = pinnedWrapper(codex)!;
    expect(w.installedSync(p)).toBe(false);
    await Promise.all([w.ensure(p), w.ensure(p), w.ensure(p)]);
    await w.ensure(p);
    expect(npm.calls).toHaveLength(1);
    expect(npm.calls[0]!.command).toBe('npm');
    expect(npm.calls[0]!.args).toEqual(
      expect.arrayContaining(['--ignore-scripts', 'a2a-codex@2.3.0']),
    );
    expect(w.installedSync(p)).toBe(true);
    expect(w.binOf(p)).toBe(join(root, 'a2a-codex@2.3.0', 'node_modules', '.bin', 'a2a-codex'));
    expect(readdirSync(root)).toEqual(['a2a-codex@2.3.0']);
  });

  it('says that an install has started and that it is done, and not that a failed one is', async () => {
    const said = async (npm: CommandRunner) => {
      const lines: string[] = [];
      const root = mkdtempSync(join(tmpdir(), 'krama-wrap-'));
      const w = new Wrappers({ root, platform: 'linux', run: npm, log: (l) => lines.push(l) });
      await w.ensure(pinnedWrapper(codex)!).catch(() => undefined);
      return lines;
    };
    expect(await said(fakeNpm().run)).toEqual([
      expect.stringMatching(/^Installing a2a-codex 2\.3\.0 .*can be used meanwhile/),
      'Installed a2a-codex 2.3.0.',
    ]);
    expect(await said(fakeNpm({ code: 1, stderr: 'E404' }).run)).toHaveLength(1);
  });

  it('goes through the command interpreter on Windows, where npm is a .cmd file', async () => {
    const npm = fakeNpm();
    const { w } = make(npm.run, 'win32');
    await w.ensure(pinnedWrapper(codex)!).catch(() => undefined);
    expect(npm.calls[0]!.command).toBe('cmd.exe');
    expect(npm.calls[0]!.args.slice(0, 4)).toEqual(['/d', '/s', '/c', 'npm']);
  });

  it('says what to do when there is no npm, and when npm fails, and leaves nothing behind', async () => {
    const none = make(fakeNpm({ code: 127 }).run);
    await expect(none.w.ensure(pinnedWrapper(codex)!)).rejects.toThrow(
      /Install Node\.js 20 or newer/,
    );
    expect(readdirSync(none.root)).toEqual([]);
    const bad = make(fakeNpm({ code: 1, stderr: 'E404 not found' }).run);
    await expect(bad.w.ensure(pinnedWrapper(codex)!)).rejects.toThrow(/E404/);
    expect(readdirSync(bad.root)).toEqual([]);
  });

  it('passes on what npm says went wrong, and not its advice', async () => {
    const stderr = [
      'npm error code ECONNREFUSED',
      'npm error syscall connect',
      'npm error FetchError: request to https://registry.npmjs.org/a2a-codex failed',
      'npm error If you are behind a proxy, please make sure that the',
      'npm error A complete log of this run can be found in: /home/ana/.npm/_logs/x.log',
    ].join('\n');
    const m = make(fakeNpm({ code: 1, stderr }).run);
    await expect(m.w.ensure(pinnedWrapper(codex)!)).rejects.toThrow(
      /: ECONNREFUSED: FetchError: request to \S+ failed\. The npm registry cannot be reached from this machine$/,
    );
  });

  it('checks the integrity the descriptor pins', async () => {
    const good = `sha512-${'A'.repeat(86)}==`;
    const d = withPackage({ integrity: good });
    const ok = make(fakeNpm({ lockIntegrity: good }).run);
    await ok.w.ensure(pinnedWrapper(d)!);
    const bad = make(fakeNpm({ lockIntegrity: `sha512-${'B'.repeat(86)}==` }).run);
    await expect(bad.w.ensure(pinnedWrapper(d)!)).rejects.toThrow(/integrity differs/);
    expect(existsSync(join(bad.root, 'a2a-codex@2.3.0'))).toBe(false);
  });

  it('keeps the two newest versions of a package', async () => {
    const { root, w } = make(fakeNpm().run);
    for (const v of ['2.0.0', '2.1.0', '2.3.0', '2.10.0'])
      await w.ensure(pinnedWrapper(withPackage({ version: v, minVersion: v }))!);
    expect(readdirSync(root).sort()).toEqual(['a2a-codex@2.10.0', 'a2a-codex@2.3.0']);
  });
});

// ---- the machine in a fake ----------------------------------------------------------------

type Say = { code?: number; out?: string; err?: string };
/**
 * A machine: npm puts a wrapper (and the provider program that comes with it) in the folder it is run in, and every other
 * program answers what `says` has for it. A program that is not there answers 127.
 */
function machineOf(
  o: {
    npm?: 'missing' | 'offline' | 'hangs' | (() => Promise<void>);
    says?: (command: string, args: readonly string[]) => Say | undefined;
    onPath?: string[];
    env?: NodeJS.ProcessEnv;
    root?: string | false;
    get?: () => Promise<{ ok: boolean; output: string }>;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'krama-tools-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  for (const name of o.onPath ?? []) writeFileSync(join(bin, name), '');
  const root = join(home, 'wrappers');
  const installs: string[] = [];
  const setups: string[] = [];
  let npm = o.npm;
  const run: CommandRunner = async (command, args, options) => {
    const answer = (r: Say) => ({ code: r.code ?? 0, stdout: r.out ?? '', stderr: r.err ?? '' });
    if (command === 'npm') {
      if (options?.signal?.aborted) return answer({ code: 125, err: 'stopped' });
      if (npm === 'missing') return answer({ code: 127 });
      if (args[0] === '--version') return answer({ out: '11.0.0' });
      installs.push(args.at(-1)!);
      if (typeof npm === 'function') await npm();
      if (npm === 'hangs') {
        await new Promise((r) => options!.signal!.addEventListener('abort', r, { once: true }));
        return answer({ code: 125, err: 'stopped' });
      }
      if (npm === 'offline') return answer({ code: 1, err: 'ENOTFOUND registry.npmjs.org' });
      const spec = args.at(-1)!;
      const name = spec.slice(0, spec.lastIndexOf('@'));
      const dir = join(options!.cwd!, 'node_modules');
      mkdirSync(join(dir, '.bin'), { recursive: true });
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, '.bin', name), '');
      const d = builtins.list().find((x) => x.package.name === name);
      for (const t of d?.providerCli?.shipped ?? []) {
        const path = join(
          dir,
          ...t
            .replaceAll('{platform}', 'linux')
            .replaceAll('{arch}', 'x64')
            .replaceAll('{exe}', '')
            .split('/'),
        );
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, '');
      }
      return answer({});
    }
    if (command === 'node' && args[0] === '--version') return answer({ out: 'v24.1.0' });
    if (args.at(-1) === 'setup') {
      setups.push(command);
      return answer(o.says?.(command, args) ?? {});
    }
    return answer(o.says?.(command, args) ?? { code: 127 });
  };
  const logs: string[] = [];
  const changed: string[][] = [];
  const tools = new AgentTools({
    ...(o.root === false ? {} : { root }),
    env: { HOME: home, PATH: bin, ...o.env },
    platform: 'linux',
    arch: 'x64',
    run,
    get: o.get ?? (async () => ({ ok: false, output: 'fetch failed' })),
    log: (l) => logs.push(l),
    onChange: (ids) => changed.push(ids),
  });
  return {
    tools,
    home,
    root,
    installs,
    setups,
    logs,
    changed,
    setNpm: (n: typeof npm) => (npm = n),
  };
}

/** Claude's own program answering `auth status`, and a version for anything else. */
const claudeSays =
  (loggedIn: boolean) =>
  (_: string, args: readonly string[]): Say =>
    args.includes('status')
      ? { code: loggedIn ? 0 : 1, out: JSON.stringify({ loggedIn }, null, 2) }
      : { out: '2.1.337 (Claude Code)' };

const spec = (over: Partial<RuntimeSpawnSpec['definition']['backend']> = {}): RuntimeSpawnSpec =>
  ({ definition: { backend: { wrapper: 'a2a-claude', ...over } } }) as unknown as RuntimeSpawnSpec;

const checksOf = (r: { checks?: { id: string; state: string }[] }) =>
  Object.fromEntries((r.checks ?? []).map((c) => [c.id, c.state]));

describe('the agent tools of a machine: nothing is installed by hand', () => {
  it.each(builtins.list().map((d) => [d.id, d] as const))(
    'puts the wrapper of %s in place the first time an agent needs it, and starts that one',
    async (_, d) => {
      const m = machineOf({ says: () => ({ out: '1.0.0' }) });
      expect(m.tools.quick([d])[0]).toMatchObject({ installed: false, onDemand: true });
      await m.tools.prepare(d);
      await m.tools.prepare(d);
      expect(m.installs).toEqual([`${d.package.name}@${d.package.version}`]);
      expect(m.tools.resolve(d).command).toBe(
        join(m.root, `${d.package.name}@${d.package.version}`, 'node_modules/.bin', d.package.bin),
      );
      expect(m.tools.quick([d])[0]).toMatchObject({ installed: true, version: d.package.version });
      expect(m.changed).toEqual([[d.id]]);
      expect(m.setups).toHaveLength(d.package.setup ? 1 : 0);
    },
  );

  it('uses the wrapper on the PATH when npm cannot fetch it, and says why when there is none', async () => {
    const has = machineOf({ npm: 'offline', onPath: ['a2a-claude'] });
    await has.tools.prepare(claude);
    expect(has.tools.resolve(claude)).toEqual({ command: 'a2a-claude', args: [] });
    expect(has.logs.join('\n')).toMatch(/ENOTFOUND.*Using the a2a-claude on this machine's PATH/s);

    const none = machineOf({ npm: 'offline' });
    await expect(none.tools.prepare(claude)).rejects.toThrow(/could not install.*ENOTFOUND/);
    const [r] = await none.tools.report([claude]);
    expect(r).toMatchObject({ installed: false, onDemand: true });
    expect(checksOf(r!)['wrapper']).toBe('problem');
    // The next agent tries again, and a success clears what was wrong.
    none.setNpm(undefined);
    await none.tools.prepare(claude);
    expect(checksOf((await none.tools.report([claude]))[0]!)['wrapper']).toBe('ok');
  });

  it('says that Node.js is what is missing where there is no npm, and does not promise an install', async () => {
    const m = machineOf({ npm: 'missing' });
    const [r] = await m.tools.report([claude]);
    expect(r).toMatchObject({
      installed: false,
      detail: expect.stringMatching(/npm was not found/),
    });
    expect(r!.onDemand).toBeUndefined();
    await expect(m.tools.prepare(claude)).rejects.toThrow(/Install Node\.js 20 or newer/);
  });

  it('leaves the machine’s own wrappers alone when told to use the PATH', async () => {
    const m = machineOf({ env: { KRAMA_WRAPPERS: 'path' }, says: () => ({ out: '1.1.0' }) });
    await m.tools.prepare(claude);
    expect(m.installs).toEqual([]);
    expect(m.tools.resolve(claude)).toEqual({ command: 'a2a-claude', args: [] });
    const [r] = await m.tools.report([claude]);
    expect(r).toMatchObject({ installed: true, version: '1.1.0' });
    expect(r!.checks![0]!.detail).toMatch(/PATH.*was tested with 1\.4\.0/);
  });

  it('says that a wrapper is being installed while it is', async () => {
    let finish!: () => void;
    const m = machineOf({ npm: () => new Promise<void>((r) => (finish = r)) });
    const job = m.tools.prepare(claude);
    await new Promise((r) => setTimeout(r, 50));
    expect((await m.tools.report([claude]))[0]).toMatchObject({ installing: true });
    finish();
    await job;
    expect((await m.tools.report([claude]))[0]!.installing).toBeUndefined();
  });

  it('stops an install when Krama closes, leaves nothing half done, and does not turn to the PATH', async () => {
    const m = machineOf({ npm: 'hangs', onPath: ['a2a-claude'] });
    const job = m.tools.prepare(claude);
    const said = expect(job).rejects.toThrow(/Krama is closing/);
    await vi.waitFor(() => expect(m.installs).toHaveLength(1));
    await m.tools.close();
    await said;
    expect(readdirSync(m.root)).toEqual([]);
    expect(m.changed).toEqual([]);
    await expect(m.tools.prepare(claude)).rejects.toThrow(/Krama is closing/);
    expect(m.installs).toHaveLength(1);
  });

  it('keeps a wrapper whose setup failed, and runs only the setup again', async () => {
    const antigravity = builtins.get('a2a-antigravity')!;
    let works = false;
    const m = machineOf({
      says: (_, args) =>
        args.at(-1) === 'setup' && !works ? { code: 1, err: 'no Python 3.10' } : {},
    });
    await expect(m.tools.prepare(antigravity)).rejects.toThrow(/could not be set up.*Python 3\.10/);
    expect(m.tools.quick([antigravity])[0]).toMatchObject({ installed: false });
    works = true;
    await m.tools.prepare(antigravity);
    expect(m.installs).toHaveLength(1);
    expect(m.setups).toHaveLength(2);
    expect(m.tools.quick([antigravity])[0]).toMatchObject({ installed: true });
  });
});

describe('an agent that would use a login nobody made', () => {
  it('is stopped with the way to sign in, for a machine that has no Claude Code of its own', async () => {
    const m = machineOf({ says: claudeSays(false) });
    const e = await m.tools.prepareFor(claude, spec()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AgentStartError);
    expect((e as AgentStartError).code).toBe('signed_out');
    expect((e as Error).message).toMatch(/Claude is installed but not signed in on this machine/);
    // The command is the program that came with the wrapper, with the home folder left as a variable.
    expect((e as Error).message).toMatch(
      /run this there: "\$HOME[\\/]wrappers[\\/].*[\\/]claude" auth login$/,
    );
    expect((e as Error).message).not.toContain(m.home);
  });

  it('names the person’s own command when they have one', async () => {
    const m = machineOf({ says: claudeSays(false), onPath: ['claude'] });
    await expect(m.tools.prepareFor(claude, spec())).rejects.toThrow(
      /run this there: claude auth login$/,
    );
  });

  it('starts when somebody is signed in, and does not ask again for every agent', async () => {
    let asked = 0;
    const m = machineOf({
      says: (c, args) => {
        if (args.includes('status')) asked++;
        return claudeSays(true)(c, args);
      },
    });
    await m.tools.prepareFor(claude, spec());
    await m.tools.prepareFor(claude, spec());
    expect(asked).toBe(1);
  });

  it('starts without asking when the agent brings a key, or the tool says nothing readable', async () => {
    const out = machineOf({ says: claudeSays(false) });
    await out.tools.prepareFor(claude, spec({ secrets: { ANTHROPIC_API_KEY: 'env:K' } }));
    await out.tools.prepareFor(claude, spec({ authMode: 'apiKey' }));
    const odd = machineOf({ says: () => ({ out: 'usage: claude [options]' }) });
    await odd.tools.prepareFor(claude, spec());
    const keyed = machineOf({ says: claudeSays(false), env: { ANTHROPIC_API_KEY: 'k' } });
    await keyed.tools.prepareFor(claude, spec());
  });
});

describe('what a machine says about its backends', () => {
  const run =
    (out: string, code = 0): CommandRunner =>
    async () => ({ code, stdout: out, stderr: '' });

  it('reads the version of the user`s provider tool from its own words', async () => {
    expect(await cliVersion(codex, run('codex-cli 0.46.1\n'), 'linux')).toEqual({
      found: true,
      version: '0.46.1',
    });
    expect(await cliVersion(codex, run('', 127), 'linux')).toEqual({ found: false });
    expect(await cliVersion(codex, run('hello'), 'linux')).toEqual({ found: true });
  });

  it('reports the wrapper, the provider program that came with it and the sign-in', async () => {
    const m = machineOf({ says: claudeSays(true) });
    await m.tools.prepare(claude);
    const [r] = await m.tools.report([claude]);
    expect(r).toMatchObject({
      id: 'a2a-claude',
      installed: true,
      version: '1.4.0',
      signedIn: true,
      cli: { name: 'Claude Code', version: '2.1.337' },
    });
    expect(checksOf(r!)).toEqual({ wrapper: 'ok', program: 'ok', 'sign-in': 'ok' });
    expect(Date.parse(r!.checkedAt!)).toBeGreaterThan(0);
  });

  it('says that a wrapper is fetched at first use, and claims nothing about the sign-in before that', async () => {
    const m = machineOf({});
    const [r] = await m.tools.report([claude]);
    expect(r).toMatchObject({ installed: false, onDemand: true, signedIn: 'unknown' });
    expect(checksOf(r!)).toEqual({ wrapper: 'pending', program: 'pending', 'sign-in': 'pending' });
  });

  it('counts a key on the machine as a way in, and says that it was not tried', async () => {
    const m = machineOf({ says: claudeSays(false), env: { ANTHROPIC_API_KEY: 'sk-secret' } });
    await m.tools.prepare(claude);
    const [r] = await m.tools.report([claude]);
    expect(r!.signedIn).toBe(true);
    const line = r!.checks!.find((c) => c.id === 'sign-in')!;
    expect(line.detail).toBe('ANTHROPIC_API_KEY is set on this machine. It was not tried');
    expect(JSON.stringify(r)).not.toContain('sk-secret');
  });

  it('says what OpenCode and Antigravity need besides', async () => {
    const m = machineOf({
      says: (c) => (c === 'python3' ? { out: 'Python 3.9.6' } : { out: '1.0.0' }),
    });
    const [open, anti] = await m.tools.report([
      builtins.get('a2a-opencode')!,
      builtins.get('a2a-antigravity')!,
    ]);
    const down = open!.checks!.find((c) => c.state === 'problem')!;
    expect(down.detail).toMatch(/Nothing answers at http:\/\/localhost:4096/);
    expect(anti!.checks!.some((c) => /python/i.test(c.label) && c.state === 'problem')).toBe(true);
    expect(anti!.signedIn).toBe(false);
  });

  it('carries the minimum a pack asks for', async () => {
    const strict = { ...codex, providerCli: { name: 'Codex', bin: 'codex', minVersion: '0.40.0' } };
    const m = machineOf({ root: false, onPath: ['codex'], says: () => ({ out: '0.30.0' }) });
    const [b] = await m.tools.report([strict]);
    expect(b!.cli).toEqual({ name: 'Codex', version: '0.30.0', minimum: '0.40.0' });
  });
});
