import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry, type BackendDescriptor } from '@kramahq/agent-runtime';
import { describe, expect, it } from 'vitest';
import { describeBackends, cliVersion } from '../src/backends-report.js';
import type { CommandRunner } from '../src/exec.js';
import { Wrappers, pinnedWrapper } from '../src/wrappers.js';

const codex = BackendRegistry.withBuiltins().get('a2a-codex')!;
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
      version: '2.2.0',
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
      expect.arrayContaining(['--ignore-scripts', 'a2a-codex@2.2.0']),
    );
    expect(w.installedSync(p)).toBe(true);
    expect(w.binOf(p)).toBe(join(root, 'a2a-codex@2.2.0', 'node_modules', '.bin', 'a2a-codex'));
    expect(readdirSync(root)).toEqual(['a2a-codex@2.2.0']);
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

  it('checks the integrity the descriptor pins', async () => {
    const good = `sha512-${'A'.repeat(86)}==`;
    const d = withPackage({ integrity: good });
    const ok = make(fakeNpm({ lockIntegrity: good }).run);
    await ok.w.ensure(pinnedWrapper(d)!);
    const bad = make(fakeNpm({ lockIntegrity: `sha512-${'B'.repeat(86)}==` }).run);
    await expect(bad.w.ensure(pinnedWrapper(d)!)).rejects.toThrow(/integrity differs/);
    expect(existsSync(join(bad.root, 'a2a-codex@2.2.0'))).toBe(false);
  });

  it('keeps the two newest versions of a package', async () => {
    const { root, w } = make(fakeNpm().run);
    for (const v of ['2.0.0', '2.1.0', '2.2.0', '2.10.0'])
      await w.ensure(pinnedWrapper(withPackage({ version: v, minVersion: v }))!);
    expect(readdirSync(root).sort()).toEqual(['a2a-codex@2.10.0', 'a2a-codex@2.2.0']);
  });
});

describe('what the runner reports about backends', () => {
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

  it('says installed or not, with versions, and where a tool is missing', async () => {
    const npm = fakeNpm();
    const { w } = make(npm.run);
    await w.ensure(pinnedWrapper(codex)!);
    const claude = BackendRegistry.withBuiltins().get('a2a-claude')!;
    const list = await describeBackends({
      catalog: [codex, claude],
      wrappers: w,
      run: async (c) =>
        c === 'codex'
          ? { code: 0, stdout: 'codex 0.30.0', stderr: '' }
          : { code: 127, stdout: '', stderr: '' },
      platform: 'linux',
    });
    expect(list[0]).toMatchObject({
      id: 'a2a-codex',
      installed: true,
      version: '2.2.0',
      cli: { name: 'Codex', version: '0.30.0' },
    });
    expect(list[1]).toMatchObject({
      id: 'a2a-claude',
      installed: false,
      detail: expect.stringMatching(/was not found/),
    });
  });

  it('carries the minimum a pack asks for', async () => {
    const strict = { ...codex, providerCli: { name: 'Codex', bin: 'codex', minVersion: '0.40.0' } };
    const [b] = await describeBackends({
      catalog: [strict],
      wrappers: undefined,
      run: async () => ({ code: 0, stdout: '0.30.0', stderr: '' }),
      platform: 'linux',
    });
    expect(b!.cli).toEqual({ name: 'Codex', version: '0.30.0', minimum: '0.40.0' });
  });
});
