import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, statSync, truncateSync } from 'node:fs';
import { arch, homedir, hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { isSea } from 'node:sea';
import { runCommand, type CommandRunner } from './exec.js';
import { isLauncherProcess, runnerProgram } from './launcher.js';
import type { ChildLike } from './supervisor.js';
import { defaultDirs, files, type Dirs } from './paths.js';
import { createKeyStore } from './keystore/index.js';
import type { ProtectedKeyStore } from './keystore/vault.js';
import { terminalPrompter, type Prompter } from './prompts.js';
import type { RunnerHandle, CreateRunnerOptions } from './runner-factory.js';
import { createLinkedRunnerHandle } from './runner-factory.js';
import { RUNNER_VERSION } from './version.js';

/**
 * Everything outside the process that the commands touch: the OS, the terminal, the network, the clock. A command gets
 * one `Host`, so tests give it a fake and the real thing is built once in `systemHost`.
 */
export interface Host {
  platform: NodeJS.Platform;
  arch: string;
  env: NodeJS.ProcessEnv;
  home: string;
  hostname: string;
  user: string;
  uid?: number;
  dirs: Dirs;
  version: string;
  out(text: string): void;
  err(text: string): void;
  /** A person is at the terminal: ask questions. Otherwise every question takes its default. */
  interactive: boolean;
  prompter: Prompter;
  run: CommandRunner;
  fetch?: typeof fetch;
  now(): Date;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Opens an address in the person's browser. Rejects when it cannot. */
  openUrl(url: string): Promise<void>;
  /** The key store of this system (the OS's protected store, or the owner-only file). */
  keyStore(onFallback?: (why: string) => void): ProtectedKeyStore;
  /** The command that starts the runner: the launcher (see `launcher.ts`). */
  program(): string[];
  /** This program's own executable. */
  execPath: string;
  /** Running as the single executable. */
  isSea(): boolean;
  /** This process is the launcher, not a version it keeps (see `isLauncherProcess`). */
  isLauncher(): boolean;
  /** Runs a command with this terminal and waits for it: the exit code. For handing a command to the current version. */
  forward(command: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<number>;
  /** Starts a program that outlives this one. */
  spawnDetached(command: string, args: readonly string[]): void;
  /** Starts the runner as a child process of the supervisor, logging to a file when there is no terminal. */
  spawnChild(
    command: string,
    args: readonly string[],
    logFile?: string,
    env?: NodeJS.ProcessEnv,
  ): ChildLike & { pid?: number | undefined };
  isProcessAlive(pid: number): boolean;
  stopProcess(pid: number): void;
  /** Builds the runner. Tests give a fake. */
  createRunner(o: CreateRunnerOptions): RunnerHandle;
  /** Signals that ask the runner to stop. */
  onStopSignal(fn: () => void): () => void;
  /** Whether a graphical session is there to open a browser in. */
  hasDisplay(): boolean;
}

export function systemHost(overrides: Partial<Host> = {}): Host {
  const env = overrides.env ?? process.env;
  const platform = overrides.platform ?? process.platform;
  const home = overrides.home ?? homedir();
  const dirs = overrides.dirs ?? defaultDirs({ platform, env, home });
  const run = overrides.run ?? runCommand;
  const host: Host = {
    platform,
    arch: arch(),
    env,
    home,
    hostname: hostname(),
    user: (() => {
      try {
        return env['USER'] || env['USERNAME'] || userInfo().username;
      } catch {
        return 'user';
      }
    })(),
    ...(typeof process.getuid === 'function' ? { uid: process.getuid() } : {}),
    dirs,
    version: RUNNER_VERSION,
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    prompter: terminalPrompter(),
    run,
    now: () => new Date(),
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      }),
    async openUrl(url) {
      // An address is never given to a shell: `rundll32` and `open` and `xdg-open` take it as one argument.
      const [cmd, args]: [string, string[]] =
        platform === 'win32'
          ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
          : platform === 'darwin'
            ? ['open', [url]]
            : ['xdg-open', [url]];
      const r = await run(cmd, args, { timeoutMs: 10_000 });
      if (r.code !== 0) throw new Error(`Could not open a browser (${cmd} exited ${r.code})`);
    },
    keyStore: (onFallback) =>
      createKeyStore({ platform, run, dirs, ...(onFallback ? { onFallback } : {}) }),
    execPath: process.execPath,
    isSea: () => isSea(),
    isLauncher: () =>
      isLauncherProcess({
        isSea: isSea(),
        execPath: process.execPath,
        versionsDir: join(dirs.config, 'versions'),
        env,
      }),
    program: () =>
      runnerProgram({
        isSea: isSea(),
        execPath: process.execPath,
        script: process.argv[1],
        launcherCmd: env['KRAMA_LAUNCHER_CMD'],
      }),
    forward: (command, args, childEnv) =>
      new Promise<number>((resolve) => {
        const child = spawn(command, [...args], {
          stdio: 'inherit',
          windowsHide: true,
          ...(childEnv ? { env: childEnv } : {}),
        });
        child.once('error', (e) => {
          process.stderr.write(`Could not start ${command}: ${e.message}\n`);
          resolve(1);
        });
        child.once('exit', (code) => resolve(code ?? 1));
      }),
    spawnDetached(command, args) {
      const child = spawn(command, [...args], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => undefined);
      child.unref();
    },
    spawnChild(command, args, logFile, childEnv) {
      let out: number | 'inherit' = 'inherit';
      if (logFile) {
        mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
        try {
          if (statSync(logFile).size > 5 * 1024 * 1024) truncateSync(logFile, 0);
        } catch {
          // no log yet
        }
        out = openSync(logFile, 'a', 0o600);
      }
      const child = spawn(command, [...args], {
        stdio: ['ignore', out, out],
        windowsHide: true,
        ...(childEnv ? { env: childEnv } : {}),
      });
      if (typeof out === 'number') child.once('close', () => closeSync(out));
      return child;
    },
    isProcessAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    stopProcess(pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    },
    createRunner: createLinkedRunnerHandle,
    onStopSignal(fn) {
      process.once('SIGINT', fn);
      process.once('SIGTERM', fn);
      return () => {
        process.off('SIGINT', fn);
        process.off('SIGTERM', fn);
      };
    },
    hasDisplay: () =>
      platform !== 'linux' || Boolean(host.env['DISPLAY'] || host.env['WAYLAND_DISPLAY']),
    ...overrides,
  };
  return host;
}

export { files };
