import { spawn } from 'node:child_process';
import { killTree } from '../runtime/process-tree.js';

export interface CommandResult {
  /** The exit code; 127 when the program is not there, 124 when it took too long, 125 when `signal` ended it. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  input?: string;
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Ends the program, and what it started, before it is done. */
  signal?: AbortSignal;
  /**
   * The program runs in a process group of its own (not Windows, where a hidden program has no console to share). Ctrl+C in
   * the terminal then reaches Krama alone, which ends the program in its own time.
   */
  ownGroup?: boolean;
}

/**
 * Runs a program and waits for it. It never throws for a failing program: the caller reads `code`. `input` goes to its standard
 * input, which is how secrets reach the OS tools (never on a command line, where other users could read them).
 */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise<CommandResult>((resolve) => {
    if (options.signal?.aborted) return resolve({ code: 125, stdout: '', stderr: 'stopped' });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let ending = false;
    const done = (r: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const child = spawn(command, [...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(options.ownGroup && process.platform !== 'win32' ? { detached: true } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    // On Windows npm runs under cmd.exe, and ending only that would leave npm at work in the folder.
    const end = async (code: number, why: string) => {
      ending = true;
      if (child.pid) await killTree(child.pid);
      child.stdout.destroy();
      child.stderr.destroy();
      done({ code, stdout, stderr: `${stderr}${why}` });
    };
    const onAbort = () => void end(125, 'stopped');
    const timer = setTimeout(() => void end(124, 'timed out'), options.timeoutMs ?? 30_000);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.once('error', (e: NodeJS.ErrnoException) =>
      done({ code: e.code === 'ENOENT' ? 127 : 126, stdout, stderr: e.message }),
    );
    child.once('close', (code) => {
      if (!ending) done({ code: code ?? 1, stdout, stderr });
    });
    // A program that exits before reading its input closes the pipe: that is its answer, not our error.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
