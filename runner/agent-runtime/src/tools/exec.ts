import { spawn } from 'node:child_process';

export interface CommandResult {
  /** The exit code; 127 when the program is not there. */
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs a program and waits for it. It never throws for a failing program: the caller reads `code`. `input` goes to its standard
 * input, which is how secrets reach the OS tools (never on a command line, where other users could read them).
 */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: { input?: string; timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise<CommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (r: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn(command, [...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    const timer = setTimeout(() => {
      child.kill();
      done({ code: 124, stdout, stderr: `${stderr}timed out` });
    }, options.timeoutMs ?? 30_000);
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.once('error', (e: NodeJS.ErrnoException) =>
      done({ code: e.code === 'ENOENT' ? 127 : 126, stdout, stderr: e.message }),
    );
    child.once('close', (code) => done({ code: code ?? 1, stdout, stderr }));
    // A program that exits before reading its input closes the pipe: that is its answer, not our error.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
