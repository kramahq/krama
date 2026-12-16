import { mkdir, rm, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CommandRunner } from '../exec.js';
import {
  LAUNCH_AGENT_LABEL,
  SYSTEMD_UNIT,
  WINDOWS_RUN_KEY,
  WINDOWS_RUN_VALUE,
  launchAgentPlist,
  systemdUserUnit,
  windowsRunCommand,
} from './content.js';

export * from './content.js';

/** What to start at login: the program and its arguments (`krama runner start`), and where a background runner logs. */
export interface StartSpec {
  command: readonly string[];
  logFile: string;
}

export interface LoginItem {
  /** What it is called on this system, for sentences: "a LaunchAgent". */
  readonly description: string;
  /** Sets it up to start at login, and starts it now. Returns things the person should know. */
  install(spec: StartSpec): Promise<{ notes: string[] }>;
  remove(): Promise<void>;
  installed(): Promise<boolean>;
  /** Where the entry is, for `status --verbose`. */
  readonly location: string;
}

export interface LoginItemEnv {
  platform: NodeJS.Platform;
  run: CommandRunner;
  home: string;
  /** The numeric user id (`process.getuid()`); macOS only. */
  uid?: number;
  /** The login name, for `loginctl`. */
  user: string;
  /** Starts a program that outlives this one (Windows has no service manager to ask). */
  spawnDetached(command: string, args: readonly string[]): void;
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

class LaunchAgent implements LoginItem {
  readonly description = 'a LaunchAgent';
  readonly location: string;
  constructor(private readonly e: LoginItemEnv) {
    this.location = join(e.home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
  }
  private get domain() {
    return `gui/${this.e.uid ?? 501}`;
  }
  async install(spec: StartSpec) {
    await mkdir(dirname(this.location), { recursive: true });
    await mkdir(dirname(spec.logFile), { recursive: true, mode: 0o700 });
    // Replacing a loaded agent: unload the old one first (this fails harmlessly when it was not loaded).
    await this.e.run('launchctl', ['bootout', `${this.domain}/${LAUNCH_AGENT_LABEL}`]);
    await writeFile(
      this.location,
      launchAgentPlist({ command: spec.command, logFile: spec.logFile }),
      {
        mode: 0o644,
      },
    );
    const r = await this.e.run('launchctl', ['bootstrap', this.domain, this.location]);
    if (r.code !== 0)
      return {
        notes: [
          `It will start at your next sign-in (launchctl said: ${r.stderr.trim() || r.code}).`,
        ],
      };
    return { notes: [] };
  }
  async remove() {
    await this.e.run('launchctl', ['bootout', `${this.domain}/${LAUNCH_AGENT_LABEL}`]);
    await rm(this.location, { force: true });
  }
  installed = () => exists(this.location);
}

class SystemdUserUnit implements LoginItem {
  readonly description = 'a systemd user service';
  readonly location: string;
  constructor(private readonly e: LoginItemEnv) {
    this.location = join(e.home, '.config', 'systemd', 'user', SYSTEMD_UNIT);
  }
  private systemctl = (...args: string[]) => this.e.run('systemctl', ['--user', ...args]);
  async install(spec: StartSpec) {
    const notes: string[] = [];
    await mkdir(dirname(this.location), { recursive: true });
    await writeFile(this.location, systemdUserUnit({ command: spec.command }), { mode: 0o644 });
    await this.systemctl('daemon-reload');
    const r = await this.systemctl('enable', '--now', SYSTEMD_UNIT);
    if (r.code !== 0)
      notes.push(
        `Could not start it with systemd (${r.stderr.trim() || r.code}). Start it yourself with: krama runner start`,
      );
    // Without linger the user's services stop when the last session ends and start only at the first login.
    const shown = await this.e.run('loginctl', ['show-user', this.e.user, '--property=Linger']);
    if (!/Linger=yes/.test(shown.stdout)) {
      const l = await this.e.run('loginctl', ['enable-linger', this.e.user]);
      if (l.code !== 0)
        notes.push(
          `To keep the runner going when you are signed out, ask an administrator to run: sudo loginctl enable-linger ${this.e.user}`,
        );
    }
    return { notes };
  }
  async remove() {
    await this.systemctl('disable', '--now', SYSTEMD_UNIT);
    await rm(this.location, { force: true });
    await this.systemctl('daemon-reload');
  }
  installed = () => exists(this.location);
}

class WindowsRunEntry implements LoginItem {
  readonly description = 'a per-user start-up entry';
  readonly location: string;
  constructor(
    private readonly e: LoginItemEnv,
    private readonly value = WINDOWS_RUN_VALUE,
  ) {
    this.location = `${WINDOWS_RUN_KEY}\\${value}`;
  }
  async install(spec: StartSpec) {
    const r = await this.e.run('reg.exe', [
      'add',
      WINDOWS_RUN_KEY,
      '/v',
      this.value,
      '/t',
      'REG_SZ',
      '/d',
      windowsRunCommand({ command: spec.command }),
      '/f',
    ]);
    if (r.code !== 0)
      throw new Error(`Could not add the start-up entry: ${r.stderr.trim() || r.code}`);
    const [exe, ...args] = spec.command;
    // The entry takes effect at the next sign-in: start it for this one too.
    this.e.spawnDetached(exe ?? '', args);
    return { notes: [] };
  }
  async remove() {
    await this.e.run('reg.exe', ['delete', WINDOWS_RUN_KEY, '/v', this.value, '/f']);
  }
  async installed() {
    return (await this.e.run('reg.exe', ['query', WINDOWS_RUN_KEY, '/v', this.value])).code === 0;
  }
}

/** The start-at-login entry of this system: always the user's own, never a system service (ADR-0035). */
export function createLoginItem(
  env: LoginItemEnv,
  options: { windowsValue?: string } = {},
): LoginItem {
  if (env.platform === 'darwin') return new LaunchAgent(env);
  if (env.platform === 'win32') return new WindowsRunEntry(env, options.windowsValue);
  return new SystemdUserUnit(env);
}
