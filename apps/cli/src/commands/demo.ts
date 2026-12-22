import { parseArgs } from 'node:util';
import { runDemo, type DemoOptions } from '@kramahq/server';
import type { Io } from '../cli.js';

export const DEMO_USAGE = `krama demo [--mode native|krama] [--yes] [--home <dir>]

Runs one Krama run end to end on scripted agents, in this terminal: no agent to install, no model, no account,
nothing spent. It shows the run's activity, asks you the run's question (or approves it with --yes) and prints
the usage totals. Exits 0 when the run completes.

  --mode native|krama   how the orchestrator delegates (default native)
  --yes                 approve the run's question without asking (also when the input is not a terminal)
  --home <dir>          keep the demo's data here (default: a temporary folder, removed afterwards)
`;

/** Runs the built-in demo and resolves with the exit code. */
export async function demoCommand(argv: string[], io: Io): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      options: {
        mode: { type: 'string' },
        yes: { type: 'boolean' },
        home: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\n\n${DEMO_USAGE}`);
    return 2;
  }
  if (args.values.help) {
    io.out(DEMO_USAGE);
    return 0;
  }
  const mode = args.values.mode ?? 'native';
  if (mode !== 'native' && mode !== 'krama') {
    io.err(`--mode is native or krama, not "${mode}"\n\n${DEMO_USAGE}`);
    return 2;
  }
  const options: DemoOptions = {
    mode,
    approve: args.values.yes || io.isTTY !== true ? 'auto' : 'prompt',
    out: (line) => io.out(`${line}\n`),
    ...(args.values.home ? { home: args.values.home } : {}),
  };
  try {
    const r = await (io.demo ?? runDemo)(options);
    return r.status === 'completed' ? 0 : 1;
  } catch (e) {
    io.err(`The demo failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
