import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  KeepAwake,
  inhibitorCommand,
  linuxOnMains,
  startInhibitor,
  windowsInhibitScript,
  type InhibitorCommand,
  type InhibitorProcess,
  type KeepAwakeStatus,
} from '../src/keep-awake.js';

/** A helper that never really starts: it records what was asked and lets a test end it. */
function fakeStart() {
  const started: { cmd: InhibitorCommand; killed: boolean; end: (why: string) => void }[] = [];
  const start = (cmd: InhibitorCommand): InhibitorProcess => {
    let cb: ((why: string) => void) | undefined;
    const rec = { cmd, killed: false, end: (why: string) => cb?.(why) };
    started.push(rec);
    return {
      onExit: (f) => (cb = f),
      kill: () => (rec.killed = true),
    };
  };
  return { started, start };
}

describe('the sleep inhibitor command, per operating system', () => {
  it('uses caffeinate tied to the runner on macOS', () => {
    expect(inhibitorCommand('darwin', 4242)).toEqual({
      command: 'caffeinate',
      args: ['-i', '-w', '4242'],
      method: 'caffeinate',
    });
  });

  it('uses systemd-inhibit around a loop that ends with the runner on Linux', () => {
    const c = inhibitorCommand('linux', 4242)!;
    expect(c.command).toBe('systemd-inhibit');
    expect(c.args).toContain('--what=idle:sleep');
    expect(c.args).toContain('--mode=block');
    // The pid is a separate argument, never spliced into the script text.
    expect(c.args.slice(-2)).toEqual(['sh', '4242']);
    expect(c.args.join(' ')).toContain('kill -0 "$1"');
  });

  it('uses PowerShell and SetThreadExecutionState without administrator rights on Windows', () => {
    const c = inhibitorCommand('win32', 4242)!;
    expect(c.command).toBe('powershell.exe');
    expect(c.args).toEqual(
      expect.arrayContaining(['-NoProfile', '-NonInteractive', '-EncodedCommand']),
    );
    const script = Buffer.from(c.args.at(-1)!, 'base64').toString('utf16le');
    expect(script).toBe(windowsInhibitScript(4242));
    expect(script).toContain('SetThreadExecutionState(0x80000001)');
    expect(script).toContain('Get-Process -Id 4242');
    expect(c.method).toBe('SetThreadExecutionState');
  });

  it('has nothing for other systems or a bad pid', () => {
    expect(inhibitorCommand('freebsd', 1)).toBeUndefined();
    expect(inhibitorCommand('linux', 0)).toBeUndefined();
    expect(inhibitorCommand('linux', Number.NaN)).toBeUndefined();
  });
});

describe('KeepAwake', () => {
  const make = (
    o: Partial<ConstructorParameters<typeof KeepAwake>[0]> = {},
    f = fakeStart(),
    changes: KeepAwakeStatus[] = [],
  ) => ({
    f,
    changes,
    awake: new KeepAwake({
      mode: 'while-running',
      platform: 'linux',
      pid: 7,
      start: f.start,
      onChange: (s) => changes.push(s),
      ...o,
    }),
  });

  it('holds it while an agent runs and releases it when none does', async () => {
    const { awake, f, changes } = make();
    expect(awake.status().state).toBe('idle');
    await awake.update(true);
    expect(awake.status()).toMatchObject({ state: 'holding', method: 'systemd-inhibit' });
    expect(f.started).toHaveLength(1);
    await awake.update(true); // again: still one helper
    expect(f.started).toHaveLength(1);
    await awake.update(false);
    expect(f.started[0]!.killed).toBe(true);
    expect(awake.status().state).toBe('idle');
    expect(changes.map((c) => c.state)).toEqual(['holding', 'idle']);
  });

  it('never holds it when the policy says never, and always holds it when it says always', async () => {
    const never = make({ mode: 'never' });
    await never.awake.update(true);
    expect(never.f.started).toHaveLength(0);
    expect(never.awake.status().state).toBe('off');

    const always = make({ mode: 'always' });
    await always.awake.update(false);
    expect(always.awake.status().state).toBe('holding');
    always.awake.close();
    expect(always.f.started[0]!.killed).toBe(true);
  });

  it('follows a change of the policy at once', async () => {
    const { awake, f } = make();
    await awake.update(true);
    awake.setPolicy('never', false);
    await Promise.resolve();
    expect(f.started[0]!.killed).toBe(true);
    expect(awake.status().state).toBe('off');
  });

  it('says so when the machine cannot do it, and tries again later', async () => {
    let t = 1_000;
    const { awake, f } = make({ now: () => t, retryAfterMs: 30_000 });
    await awake.update(true);
    f.started[0]!.end('systemd-inhibit is not installed');
    expect(awake.status()).toMatchObject({
      state: 'unavailable',
      reason: 'systemd-inhibit is not installed',
    });
    t += 5_000;
    await awake.update(true); // too soon: no new helper, no spin
    expect(f.started).toHaveLength(1);
    t += 30_000;
    await awake.update(true);
    expect(f.started).toHaveLength(2);
    expect(awake.status().state).toBe('holding');
  });

  it('says so on a system with no way to do it', async () => {
    const { awake, f } = make({ platform: 'freebsd' });
    await awake.update(true);
    expect(f.started).toHaveLength(0);
    expect(awake.status().state).toBe('unavailable');
  });

  it('holds only on mains power when asked, and lets go on battery', async () => {
    let mains: boolean | undefined = true;
    const { awake, f } = make({ onlyOnMains: true, mainsProbe: async () => mains });
    await awake.update(true);
    expect(awake.status().state).toBe('holding');
    mains = false;
    await awake.update(true);
    expect(f.started[0]!.killed).toBe(true);
    expect(awake.status().state).toBe('on-battery');
    mains = true;
    await awake.update(true);
    expect(awake.status().state).toBe('holding');
    expect(f.started).toHaveLength(2);
    awake.close();
  });

  it('treats a machine that cannot tell its power source as being on mains', async () => {
    const { awake } = make({ onlyOnMains: true, mainsProbe: async () => undefined });
    await awake.update(true);
    expect(awake.status().state).toBe('holding');
    awake.close();
  });
});

describe('reading the power source on Linux', () => {
  it('finds a mains supply that is online, and one that is not', () => {
    const root = mkdtempSync(join(tmpdir(), 'krama-power-'));
    try {
      const supply = (name: string, type: string, online: string) => {
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, 'type'), `${type}\n`);
        writeFileSync(join(root, name, 'online'), `${online}\n`);
      };
      expect(linuxOnMains(join(root, 'none'))).toBeUndefined();
      supply('BAT0', 'Battery', '0');
      expect(linuxOnMains(root)).toBeUndefined(); // no mains supply listed: a desktop or unknown
      supply('AC', 'Mains', '0');
      expect(linuxOnMains(root)).toBe(false);
      supply('ACAD', 'Mains', '1');
      expect(linuxOnMains(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// The real operating-system inhibitor: it starts the helper that this machine has and checks it ends with its owner. It
// needs the OS tool (caffeinate, systemd-inhibit with a session bus, Windows PowerShell), so it is opt-in.
describe.skipIf(process.env['KRAMA_SLOW_TESTS'] !== '1')(
  'the real inhibitor (KRAMA_SLOW_TESTS=1)',
  () => {
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    it('starts, is released on request, and ends by itself when its owner process ends', async () => {
      const platform = process.platform;
      if (!inhibitorCommand(platform, process.pid)) return;
      // A stand-in "runner" that we can end: the helper must follow it.
      const owner = spawnSync(process.execPath, [
        '-e',
        'process.stdout.write(String(process.pid))',
      ]);
      const ownerPid = Number(owner.stdout.toString());
      expect(ownerPid).toBeGreaterThan(0);

      // 1. Released on request.
      const awake = new KeepAwake({ mode: 'always' });
      await awake.update(false);
      const s = awake.status();
      expect(['holding', 'unavailable']).toContain(s.state);
      if (s.state === 'unavailable') {
        // e.g. a CI container with no systemd session: say why, and do not fail the machine's tests.
        expect(s.reason).toBeTruthy();
        return;
      }
      awake.close();

      // 2. Tied to its owner: a helper for a process that is already gone ends on its own.
      const cmd = inhibitorCommand(platform, ownerPid)!;
      const done = new Promise<string>((resolve) => startInhibitor(cmd).onExit(resolve));
      const why = await Promise.race([
        done,
        new Promise<string>((r) => setTimeout(() => r('still running'), 20_000)),
      ]);
      expect(why).not.toBe('still running');
      expect(alive(ownerPid)).toBe(false);
    }, 40_000);
  },
);
