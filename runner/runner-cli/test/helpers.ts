import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandResult, CommandRunner } from '../src/exec.js';
import { systemHost, type Host } from '../src/host.js';
import { defaultDirs } from '../src/paths.js';
import type { Prompter } from '../src/prompts.js';

export interface Call {
  command: string;
  args: readonly string[];
  input?: string;
}

/** A fake of the OS tools the runner calls, with an in-memory secret store. Records every call. */
export function fakeOs(platform: 'linux' | 'darwin' | 'win32' = 'linux') {
  const calls: Call[] = [];
  let secret: string | undefined;
  let registry: string | undefined;
  const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
  const run: CommandRunner = async (command, args, options) => {
    calls.push({
      command,
      args,
      ...(options?.input !== undefined ? { input: options.input } : {}),
    });
    if (command === 'secret-tool') {
      if (args[0] === 'store') return ((secret = options?.input), ok());
      if (args[0] === 'lookup') return secret ? ok(secret) : { code: 1, stdout: '', stderr: '' };
      if (args[0] === 'clear') return ((secret = undefined), ok());
    }
    if (command === 'security') {
      if (args[0] === '-i') {
        secret = /-w (\S+)/.exec(options?.input ?? '')?.[1];
        return ok();
      }
      if (args[0] === 'find-generic-password')
        return secret ? ok(`${secret}\n`) : { code: 44, stdout: '', stderr: 'not found' };
      if (args[0] === 'delete-generic-password') return ((secret = undefined), ok());
    }
    if (command === 'loginctl' && args[0] === 'show-user') return ok('Linger=no\n');
    if (command === 'reg.exe') {
      if (args[0] === 'add') return ((registry = args[args.indexOf('/d') + 1]), ok());
      if (args[0] === 'delete') return ((registry = undefined), ok());
      if (args[0] === 'query') return registry ? ok() : { code: 1, stdout: '', stderr: '' };
    }
    return ok();
  };
  return {
    run,
    calls,
    platform,
    get secret() {
      return secret;
    },
    get registry() {
      return registry;
    },
  };
}

export function scriptedPrompter(answers: (string | boolean)[]): Prompter & { asked: string[] } {
  const asked: string[] = [];
  const next = () => answers.shift();
  return {
    asked,
    async ask(q, d) {
      asked.push(q);
      const a = next();
      return typeof a === 'string' && a !== '' ? a : (d ?? '');
    },
    async confirm(q, d) {
      asked.push(q);
      const a = next();
      return typeof a === 'boolean' ? a : d;
    },
  };
}

export function testHost(over: Partial<Host> & { os?: ReturnType<typeof fakeOs> } = {}) {
  const os = over.os ?? fakeOs('linux');
  const home = mkdtempSync(join(tmpdir(), 'krama-cli-'));
  const out: string[] = [];
  const err: string[] = [];
  const { os: _unused, ...rest } = over;
  void _unused;
  const env = { DISPLAY: ':0' } as NodeJS.ProcessEnv;
  const host = systemHost({
    platform: os.platform,
    env,
    home,
    dirs: defaultDirs({ platform: os.platform, env, home }),
    hostname: 'test-box',
    user: 'tester',
    interactive: false,
    run: os.run,
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    program: () => ['/home/tester/.krama/bin/krama'],
    spawnDetached: () => undefined,
    onStopSignal: () => () => undefined,
    isProcessAlive: () => false,
    ...rest,
  });
  return { host, os, out, err, home, text: () => out.join(''), errText: () => err.join('') };
}
