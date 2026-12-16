import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createLoginItem,
  launchAgentPlist,
  systemdUserUnit,
  windowsRunCommand,
} from '../src/login/index.js';
import { runCommand } from '../src/exec.js';
import { fakeOs } from './helpers.js';

const command = ['/Users/a b/.krama/bin/krama', 'runner', 'start'];

describe('start-at-login content', () => {
  it('LaunchAgent: a user agent that runs at load, with escaped paths and a log', () => {
    const x = launchAgentPlist({
      command: ['/Users/a&b/krama', 'runner', 'start'],
      logFile: '/l/runner.log',
    });
    expect(x).toContain('<string>com.krama.runner</string>');
    expect(x).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(x).toContain('<string>/Users/a&amp;b/krama</string>');
    expect(x).toContain('<string>runner</string>');
    expect(x).toContain('/l/runner.log');
  });

  it('systemd user unit: quoted exec, restart on failure but not when it must be attached again', () => {
    const x = systemdUserUnit({ command });
    expect(x).toContain('ExecStart="/Users/a b/.krama/bin/krama" runner start');
    expect(x).toContain('Restart=on-failure');
    expect(x).toContain('RestartPreventExitStatus=10');
    expect(x).toContain('WantedBy=default.target');
    expect(systemdUserUnit({ command: ['/p/100%/k$x', 'a'] })).toContain('/p/100%%/k$$x a');
  });

  it('Windows: a hidden PowerShell start of the program, with quotes doubled', () => {
    const v = windowsRunCommand({
      command: ["C:\\Users\\O'Neil\\Krama\\bin\\krama.exe", 'runner', 'start'],
    });
    expect(v).toContain('-WindowStyle Hidden');
    expect(v).toContain("-FilePath 'C:\\Users\\O''Neil\\Krama\\bin\\krama.exe'");
    expect(v).toContain("-ArgumentList 'runner','start'");
  });
});

const env = (platform: NodeJS.Platform, os: ReturnType<typeof fakeOs>, spawned: string[] = []) => ({
  platform,
  run: os.run,
  home: mkdtempSync(join(tmpdir(), 'krama-login-')),
  uid: 501,
  user: 'tester',
  spawnDetached: (c: string, a: readonly string[]) => void spawned.push([c, ...a].join(' ')),
});

describe('installing and removing', () => {
  it('macOS: writes the plist and loads it into the user session (gui/<uid>), never a system domain', async () => {
    const os = fakeOs('darwin');
    const e = env('darwin', os);
    const item = createLoginItem(e);
    await item.install({ command, logFile: join(e.home, 'l', 'r.log') });
    expect(readFileSync(item.location, 'utf8')).toContain('com.krama.runner');
    expect(item.location).toContain(join('Library', 'LaunchAgents'));
    expect(os.calls.at(-1)).toMatchObject({
      command: 'launchctl',
      args: ['bootstrap', 'gui/501', item.location],
    });
    expect(await item.installed()).toBe(true);
    await item.remove();
    expect(await item.installed()).toBe(false);
    expect(os.calls.at(-1)!.args[0]).toBe('bootout');
  });

  it('Linux: writes the user unit, enables it with --user and tries to enable linger', async () => {
    const os = fakeOs('linux');
    const e = env('linux', os);
    const item = createLoginItem(e);
    await item.install({ command, logFile: '/x' });
    expect(item.location).toContain(join('.config', 'systemd', 'user', 'krama-runner.service'));
    const lines = os.calls.map((c) => `${c.command} ${c.args.join(' ')}`);
    expect(lines).toContain('systemctl --user enable --now krama-runner.service');
    expect(lines).toContain('loginctl enable-linger tester');
    expect(lines.some((l) => l.startsWith('sudo'))).toBe(false);
  });

  it('Linux: tells the person what to ask for when linger is refused', async () => {
    const os = fakeOs('linux');
    const run: typeof os.run = async (c, a, o) =>
      c === 'loginctl' && a[0] === 'enable-linger'
        ? { code: 1, stdout: '', stderr: 'denied' }
        : os.run(c, a, o);
    const item = createLoginItem({ ...env('linux', os), run });
    const { notes } = await item.install({ command, logFile: '/x' });
    expect(notes.join()).toContain('sudo loginctl enable-linger tester');
  });

  it('Windows: a per-user Run entry in HKCU, started now for this sign-in', async () => {
    const os = fakeOs('win32');
    const spawned: string[] = [];
    const item = createLoginItem(env('win32', os, spawned));
    await item.install({ command: ['C:\\k\\krama.exe', 'runner', 'start'], logFile: '/x' });
    const add = os.calls[0]!.args;
    expect(add.slice(0, 4)).toEqual([
      'add',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v',
      'KramaRunner',
    ]);
    expect(add).toContain('/f');
    expect(spawned).toEqual(['C:\\k\\krama.exe runner start']);
    expect(await item.installed()).toBe(true);
    await item.remove();
    expect(await item.installed()).toBe(false);
  });
});

// The real per-user Run key, under a test-only value name, removed afterwards.
describe.skipIf(process.platform !== 'win32' || process.env['KRAMA_SLOW_TESTS'] !== '1')(
  'Windows Run entry (real)',
  () => {
    it('adds, finds and removes a value in HKCU, and the stored command is what we wrote', async () => {
      const item = createLoginItem(
        {
          platform: 'win32',
          run: runCommand,
          home: '/h',
          user: 'u',
          spawnDetached: () => undefined,
        },
        { windowsValue: 'KramaRunnerTest' },
      );
      try {
        // `spawnDetached` is a no-op here; the entry is real.
        await item.install({
          command: ['C:\\Program Files\\Krama\\krama.exe', 'runner', 'start'],
          logFile: '/x',
        });
        expect(await item.installed()).toBe(true);
        const q = await runCommand('reg.exe', [
          'query',
          'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
          '/v',
          'KramaRunnerTest',
        ]);
        expect(q.stdout).toContain("-FilePath 'C:\\Program Files\\Krama\\krama.exe'");
      } finally {
        await item.remove();
      }
      expect(await item.installed()).toBe(false);
    });
  },
);
