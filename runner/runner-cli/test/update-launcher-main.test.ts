import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runnerMain } from '../src/cli.js';
import { isLauncherProcess, parseLauncherCmd, runnerProgram } from '../src/launcher.js';
import { RUNNER_VERSION } from '../src/version.js';
import { systemHost } from '../src/host.js';
import { defaultDirs } from '../src/paths.js';

describe('which program is the launcher', () => {
  const versionsDir = join('/home/u/.krama/runner', 'versions');
  it('is the single executable outside the versions it keeps', () => {
    const env = {};
    expect(
      isLauncherProcess({ isSea: true, execPath: '/home/u/.krama/bin/krama', versionsDir, env }),
    ).toBe(true);
    expect(
      isLauncherProcess({
        isSea: true,
        execPath: join(versionsDir, '1.4.0', 'krama'),
        versionsDir,
        env,
      }),
    ).toBe(false);
    expect(isLauncherProcess({ isSea: false, execPath: '/usr/bin/node', versionsDir, env })).toBe(
      false,
    );
    expect(
      isLauncherProcess({
        isSea: false,
        execPath: '/usr/bin/node',
        versionsDir,
        env: { KRAMA_LAUNCHER: '1' },
      }),
    ).toBe(true);
  });

  it('starts the runner through the launcher, whichever version asks', () => {
    const cmd = JSON.stringify(['/home/u/.krama/bin/krama']);
    expect(
      runnerProgram({
        isSea: true,
        execPath: '/v/1.4.0/krama',
        script: undefined,
        launcherCmd: cmd,
      }),
    ).toEqual(['/home/u/.krama/bin/krama']);
    expect(runnerProgram({ isSea: true, execPath: '/bin/krama', script: undefined })).toEqual([
      '/bin/krama',
    ]);
    expect(runnerProgram({ isSea: false, execPath: '/usr/bin/node', script: '/x/bin.js' })).toEqual(
      ['/usr/bin/node', '/x/bin.js'],
    );
    expect(parseLauncherCmd('not json')).toBeUndefined();
    expect(parseLauncherCmd('[1]')).toBeUndefined();
    expect(parseLauncherCmd('[]')).toBeUndefined();
  });
});

describe('the launcher program', () => {
  function launcherHost() {
    const home = mkdtempSync(join(tmpdir(), 'krama-launcher-'));
    const exe = join(home, 'krama-self');
    writeFileSync(exe, 'self');
    const out: string[] = [];
    const forwarded: { command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }[] = [];
    const host = systemHost({
      env: { KRAMA_HOME: join(home, 'k') },
      platform: 'linux',
      home,
      dirs: defaultDirs({ platform: 'linux', env: { KRAMA_HOME: join(home, 'k') }, home }),
      execPath: exe,
      isSea: () => true,
      isLauncher: () => true,
      out: (t) => void out.push(t),
      err: (t) => void out.push(t),
      forward: async (command, args, env) => (
        forwarded.push({ command, args, ...(env ? { env } : {}) }),
        7
      ),
    });
    return { host, out, forwarded, exe };
  }

  it('puts its own copy in place as the first version, and hands every command to it', async () => {
    const h = launcherHost();
    const code = await runnerMain(['runner', 'status', '--verbose'], h.host);
    expect(code).toBe(7);
    const program = join(h.host.dirs.config, 'versions', RUNNER_VERSION, 'krama');
    expect(readFileSync(program, 'utf8')).toBe('self');
    expect(readFileSync(join(h.host.dirs.config, 'versions', 'current'), 'utf8').trim()).toBe(
      RUNNER_VERSION,
    );
    expect(h.forwarded).toHaveLength(1);
    expect(h.forwarded[0]).toMatchObject({
      command: program,
      args: ['runner', 'status', '--verbose'],
    });
    // The version is told where its launcher is, so it writes that into the start-at-login entry.
    expect(parseLauncherCmd(h.forwarded[0]!.env!['KRAMA_LAUNCHER_CMD'])).toEqual(h.host.program());
  });

  it('answers help and version itself, without setting anything up', async () => {
    const h = launcherHost();
    expect(await runnerMain(['runner', '--version'], h.host)).toBe(0);
    expect(await runnerMain(['runner', 'help'], h.host)).toBe(0);
    expect(h.forwarded).toEqual([]);
    expect(existsSync(join(h.host.dirs.config, 'versions'))).toBe(false);
  });
});
