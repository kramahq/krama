import { parseArgs } from 'node:util';
import { PACK_FILE } from '@kramahq/pack';
import { runnerMain, systemHost } from '@kramahq/runner-cli';
import type { RunningServer, runDemo, serve } from '@kramahq/server';
import { auditCommand } from './commands/audit.js';
import { demoCommand } from './commands/demo.js';
import { findPacks, formatReports, validatePacks } from './commands/pack-validate.js';
import { isRemoteCommand, remoteCommand, remoteSummaries } from './commands/remote.js';
import { serveCommand } from './commands/serve.js';

const PACK_USAGE = `krama pack validate [dir] [--online] [--allowed-backends a,b] [--json]

Checks the pack in <dir> (default: the current directory), or each pack in its folders, against the
backends Krama knows: the graph, each agent's config, files, secrets and variables. Exits 0 when every
pack is valid, 1 when one is not, 2 when it could not run.

  --online   fetch the agents a pack takes from git, at their pinned commits, and check those too
  --json     print the report as JSON
`;

const SUMMARIES: [string, string][] = [
  ['serve', 'Start the Krama server in this terminal'],
  ['demo', 'Watch one run on scripted agents: nothing to install or sign in to'],
  ...remoteSummaries(),
  ['runner', 'Run agents on this computer for a Krama server (connect, status, ...)'],
  ['pack validate', 'Check a pack before you install it'],
  ['audit verify', 'Check an exported audit bundle, without a server'],
];

const HELP = `krama: run teams of AI agents under one control plane

Usage: krama <command> [flags]

Commands:
${SUMMARIES.map(([n, s]) => `  ${n.padEnd(14)}${s}`).join('\n')}

Example: krama pack validate ./my-pack
Run "krama <command> --help" for a command's flags.
Exit codes: 0 ok, 1 failed, 2 usage error, 3 (run --watch) a run needs a decision.
`;

/** Everything outside the process that a command touches, so tests can swap it. All optional except the output. */
export interface Io {
  out(text: string): void;
  err(text: string): void;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Reads a text file; undefined when it is not there. Used for the token file. */
  readFile?: (path: string) => string | undefined;
  /** Waits between polls of `run --watch`. */
  sleep?: (ms: number) => Promise<void>;
  /** Starts the server for `krama serve`. */
  serve?: (input: Parameters<typeof serve>[0]) => Promise<RunningServer>;
  /** Resolves when `krama serve` should stop (default: Ctrl-C or SIGTERM). */
  /** Whether the output is a terminal (decides if `krama serve` prints the sign-in link with the token). */
  isTTY?: boolean;
  /** Where the built web app is, when no flag or variable says (default: looked up next to the CLI's code). */
  uiDir?: string | undefined;
  untilStopped?: () => Promise<void>;
  /** Runs the built-in demo for `krama demo`. */
  demo?: typeof runDemo;
}

/** Runs the command line and returns the exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    io.out(HELP);
    return 0;
  }
  if (cmd === 'serve') return serveCommand(rest, io);
  if (cmd === 'demo') return demoCommand(rest, io);
  if (cmd === 'runner')
    return runnerMain(
      rest,
      systemHost({
        out: (t) => io.out(t),
        err: (t) => io.err(t),
        ...(io.env ? { env: io.env } : {}),
      }),
    );
  if (isRemoteCommand(cmd)) return remoteCommand(cmd, rest, io);
  if (cmd === 'pack') return packCommand(rest, io);
  if (cmd === 'audit') return auditCommand(rest, io);
  io.err(`Unknown command "${cmd}"\n\n${HELP}`);
  return 2;
}

async function packCommand(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === '--help' || sub === '-h') {
    io.out(PACK_USAGE);
    return 0;
  }
  if (sub !== 'validate') {
    io.err(PACK_USAGE);
    return 2;
  }
  let args;
  try {
    args = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        online: { type: 'boolean' },
        json: { type: 'boolean' },
        'allowed-backends': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\n\n${PACK_USAGE}`);
    return 2;
  }
  if (args.values.help) {
    io.out(PACK_USAGE);
    return 0;
  }
  const dir = args.positionals[0] ?? '.';
  if (findPacks(dir).length === 0) {
    io.err(`No ${PACK_FILE} in ${dir} or in its folders\n`);
    return 2;
  }
  const allowed = args.values['allowed-backends']?.split(',').map((s) => s.trim());
  const reports = await validatePacks(dir, {
    ...(args.values.online ? { online: true } : {}),
    ...(allowed ? { allowedBackends: allowed } : {}),
  });
  io.out(`${args.values.json ? JSON.stringify(reports, null, 2) : formatReports(reports)}\n`);
  return reports.every((r) => r.ok) ? 0 : 1;
}
