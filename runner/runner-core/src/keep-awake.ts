import { spawn as spawnProcess } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { platform as osPlatform } from 'node:os';

/**
 * Keeping a machine awake while a run is active (ADR-0035, OD6). A laptop that sleeps pauses its agents, so a runner whose
 * owner asked for it holds the operating system's own sleep inhibitor for as long as an agent runs.
 *
 * There are no native modules (ADR-0002), so the inhibitor is a small helper process that the OS already ships:
 *
 * - macOS: `caffeinate -i -w <runner pid>`. `-i` stops idle sleep; `-w` ends it when the runner's process ends.
 * - Linux: `systemd-inhibit --what=idle:sleep` around a shell loop that ends when the runner's process ends.
 * - Windows: Windows PowerShell 5.1 (on every supported install) declares `kernel32!SetThreadExecutionState` with
 *   `Add-Type` and keeps its own thread in `ES_CONTINUOUS | ES_SYSTEM_REQUIRED` until the runner's process ends. This needs
 *   no administrator rights (`powercfg /requestsoverride` does) and no extra download, and the request disappears with
 *   the helper's thread, so nothing is left behind. It stops idle sleep; it cannot stop a closed lid or a low battery.
 *
 * Every helper is tied to the runner's own pid, so a runner that is killed or crashes does not leave an inhibitor behind
 * (the helper notices within a couple of seconds, and the OS drops the request when the helper exits).
 */

export type KeepAwakeMode = 'while-running' | 'always' | 'never';

/** What the runner says of it, to the control plane (`capabilities.keepAwake`) and to its owner. */
export type KeepAwakeState =
  /** Not asked for: the policy says `never`. */
  | 'off'
  /** Nothing needs the machine awake right now. */
  | 'idle'
  /** The inhibitor is held: the machine will not sleep on its own. */
  | 'holding'
  /** An agent runs, but the machine is on battery and the policy says to keep awake only on mains power. */
  | 'on-battery'
  /** It was asked for but this machine could not do it (no helper, or it stopped). The run may be paused by sleep. */
  | 'unavailable';

export interface KeepAwakeStatus {
  mode: KeepAwakeMode;
  /** Whether it is held only while the machine is on mains power. */
  onlyOnMains: boolean;
  state: KeepAwakeState;
  /** How it is done on this machine, for an administrator (`caffeinate`, `systemd-inhibit`, `SetThreadExecutionState`). */
  method?: string;
  /** Why it is `unavailable`, in words a person can read. */
  reason?: string;
}

export interface InhibitorCommand {
  command: string;
  args: string[];
  /** The name of the mechanism. */
  method: string;
}

/** The PowerShell the Windows helper runs: it holds the execution state until `pid` is gone. */
export function windowsInhibitScript(pid: number): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -Namespace Krama -Name Power -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);\'',
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED: stay awake until this thread ends or says otherwise.
    '[void][Krama.Power]::SetThreadExecutionState(0x80000001)',
    `while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 2 }`,
  ].join('\n');
}

/**
 * The helper to start so that `pid` keeps the machine awake, or `undefined` where there is no way to do it. Pure: it only
 * builds the command.
 */
export function inhibitorCommand(
  platform: NodeJS.Platform,
  pid: number,
  why = 'A Krama agent is running',
): InhibitorCommand | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  switch (platform) {
    case 'darwin':
      return { command: 'caffeinate', args: ['-i', '-w', String(pid)], method: 'caffeinate' };
    case 'linux':
      return {
        command: 'systemd-inhibit',
        args: [
          '--what=idle:sleep',
          '--who=Krama runner',
          `--why=${why}`,
          '--mode=block',
          'sh',
          '-c',
          'while kill -0 "$1" 2>/dev/null; do sleep 2; done',
          'sh',
          String(pid),
        ],
        method: 'systemd-inhibit',
      };
    case 'win32':
      return {
        command: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-EncodedCommand',
          Buffer.from(windowsInhibitScript(pid), 'utf16le').toString('base64'),
        ],
        method: 'SetThreadExecutionState',
      };
    default:
      return undefined;
  }
}

/** A started helper. */
export interface InhibitorProcess {
  /** Called once when the helper ends, with what is known of why (`spawn` errors included). */
  onExit(cb: (why: string) => void): void;
  kill(): void;
}

export type StartInhibitor = (c: InhibitorCommand) => InhibitorProcess;

/** Starts the helper as a hidden child of the runner with no input or output. */
export const startInhibitor: StartInhibitor = (c) => {
  const child = spawnProcess(c.command, c.args, { stdio: 'ignore', windowsHide: true });
  let done: ((why: string) => void) | undefined;
  let ended: string | undefined;
  const end = (why: string) => {
    if (ended !== undefined) return;
    ended = why;
    done?.(why);
  };
  child.once('error', (e: NodeJS.ErrnoException) =>
    end(e.code === 'ENOENT' ? `${c.command} is not installed` : e.message),
  );
  child.once('exit', (code, signal) => end(`${c.command} stopped (${signal ?? `code ${code}`})`));
  child.unref();
  return {
    onExit: (cb) => {
      done = cb;
      if (ended !== undefined) cb(ended);
    },
    kill: () => {
      done = undefined;
      try {
        child.kill();
      } catch {
        // already gone
      }
    },
  };
};

/** Whether the machine is on mains power. `undefined`: this machine cannot say (a desktop, or no tool), taken as yes. */
export type MainsProbe = () => Promise<boolean | undefined>;

/** Linux: any mains supply that reports `online`; read from sysfs, no process. */
export function linuxOnMains(root = '/sys/class/power_supply'): boolean | undefined {
  try {
    const supplies = readdirSync(root);
    let known = false;
    for (const name of supplies) {
      let type: string;
      try {
        type = readFileSync(`${root}/${name}/type`, 'utf8').trim();
      } catch {
        continue;
      }
      if (type !== 'Mains' && type !== 'USB') continue;
      known = true;
      try {
        if (readFileSync(`${root}/${name}/online`, 'utf8').trim() === '1') return true;
      } catch {
        // not readable: look at the next one
      }
    }
    return known ? false : undefined;
  } catch {
    return undefined;
  }
}

/** The probe for this machine: sysfs on Linux, `pmset` on macOS, a CIM query on Windows. Slow ones run rarely. */
export function defaultMainsProbe(platform: NodeJS.Platform = osPlatform()): MainsProbe {
  const run = (cmd: string, args: string[]): Promise<string | undefined> =>
    new Promise((resolve) => {
      let out = '';
      try {
        const c = spawnProcess(cmd, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const t = setTimeout(() => {
          c.kill();
          resolve(undefined);
        }, 10_000);
        t.unref();
        c.stdout.on('data', (d: Buffer) => (out += d.toString()));
        c.once('error', () => resolve(undefined));
        c.once('close', () => {
          clearTimeout(t);
          resolve(out);
        });
      } catch {
        resolve(undefined);
      }
    });
  if (platform === 'linux') return () => Promise.resolve(linuxOnMains());
  if (platform === 'darwin')
    return async () => {
      const out = await run('pmset', ['-g', 'batt']);
      if (!out) return undefined;
      return /AC Power/i.test(out) ? true : /Battery Power/i.test(out) ? false : undefined;
    };
  if (platform === 'win32')
    return async () => {
      const out = await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-CimInstance Win32_Battery | Select-Object -First 1).BatteryStatus',
      ]);
      const status = out?.trim();
      // No battery at all: a desktop. 1 is "discharging"; anything else is on mains.
      if (status === undefined || status === '') return out === undefined ? undefined : true;
      return status !== '1';
    };
  return () => Promise.resolve(undefined);
}

export interface KeepAwakeOptions {
  mode: KeepAwakeMode;
  onlyOnMains?: boolean;
  /** The runner's own pid, which the helper is tied to. Default: this process. */
  pid?: number;
  platform?: NodeJS.Platform;
  start?: StartInhibitor;
  mainsProbe?: MainsProbe;
  /** How often the power source is looked at while the machine is held awake only on mains. Default one minute. */
  mainsEveryMs?: number;
  /** After a helper stopped by itself, how long before it is started again. Default 30 seconds. */
  retryAfterMs?: number;
  now?: () => number;
  /** The status changed. Must not throw. */
  onChange?: (s: KeepAwakeStatus) => void;
}

/**
 * Holds the OS sleep inhibitor while the runner needs the machine awake. `update(active)` says whether an agent runs; the
 * policy mode decides what that means: `while-running` holds it only then, `always` holds it from the first update to
 * `close()`, `never` never does. A machine that cannot do it says so in `status()`, and the run carries on (a sleep then
 * pauses it, which the owner was told).
 */
export class KeepAwake {
  private mode: KeepAwakeMode;
  private onlyOnMains: boolean;
  private active = false;
  private proc: InhibitorProcess | undefined;
  private held = false;
  private failed: { why: string; at: number } | undefined;
  private onBattery = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private last: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly cmd: InhibitorCommand | undefined;
  private readonly probe: MainsProbe;

  constructor(private readonly o: KeepAwakeOptions) {
    this.mode = o.mode;
    this.onlyOnMains = o.onlyOnMains ?? false;
    this.platform = o.platform ?? osPlatform();
    this.cmd = inhibitorCommand(this.platform, o.pid ?? process.pid);
    this.probe = o.mainsProbe ?? defaultMainsProbe(this.platform);
  }

  status(): KeepAwakeStatus {
    const base = { mode: this.mode, onlyOnMains: this.onlyOnMains };
    const method = this.cmd?.method;
    if (this.mode === 'never') return { ...base, state: 'off' };
    if (!this.wanted()) return { ...base, state: 'idle', ...(method ? { method } : {}) };
    if (!this.cmd)
      return {
        ...base,
        state: 'unavailable',
        reason: 'This kind of machine has no way to be kept awake from here.',
      };
    if (this.failed)
      return {
        ...base,
        state: 'unavailable',
        method: this.cmd.method,
        reason: this.failed.why,
      };
    if (this.onBattery) return { ...base, state: 'on-battery', method: this.cmd.method };
    return { ...base, state: this.held ? 'holding' : 'idle', method: this.cmd.method };
  }

  /** The policy changed (the file was edited): the new mode applies at once. */
  setPolicy(mode: KeepAwakeMode, onlyOnMains: boolean): void {
    if (mode === this.mode && onlyOnMains === this.onlyOnMains) return;
    this.mode = mode;
    this.onlyOnMains = onlyOnMains;
    void this.apply();
  }

  /** Whether an agent is running now. Cheap to call often. */
  update(active: boolean): Promise<void> {
    this.active = active;
    return this.apply();
  }

  /** Releases the inhibitor and stops looking at the power source. */
  close(): void {
    this.closed = true;
    this.release();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private wanted(): boolean {
    if (this.closed || this.mode === 'never') return false;
    return this.mode === 'always' || this.active;
  }

  private async apply(): Promise<void> {
    if (!this.wanted()) {
      this.release();
      this.onBattery = false;
      this.stopWatching();
      this.failed = undefined;
      return this.emit();
    }
    if (this.onlyOnMains) {
      this.watchPower();
      const mains = await this.probe().catch(() => undefined);
      // Another call may have ended the need while the machine was asked.
      if (!this.wanted()) return this.apply();
      this.onBattery = mains === false;
      if (this.onBattery) {
        this.release();
        return this.emit();
      }
    } else {
      this.onBattery = false;
      this.stopWatching();
    }
    this.acquire();
    this.emit();
  }

  private acquire(): void {
    if (this.proc || !this.cmd) return;
    const now = (this.o.now ?? Date.now)();
    if (this.failed && now - this.failed.at < (this.o.retryAfterMs ?? 30_000)) return;
    this.failed = undefined;
    const p = (this.o.start ?? startInhibitor)(this.cmd);
    this.proc = p;
    this.held = true;
    p.onExit((why) => {
      if (this.proc !== p) return;
      this.proc = undefined;
      this.held = false;
      if (this.wanted()) this.failed = { why, at: (this.o.now ?? Date.now)() };
      this.emit();
    });
  }

  private release(): void {
    const p = this.proc;
    this.proc = undefined;
    this.held = false;
    p?.kill();
  }

  private watchPower(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.apply(), this.o.mainsEveryMs ?? 60_000);
    this.timer.unref();
  }

  private stopWatching(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private emit(): void {
    const s = this.status();
    const key = JSON.stringify(s);
    if (key === this.last) return;
    this.last = key;
    this.o.onChange?.(s);
  }
}
