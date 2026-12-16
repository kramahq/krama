import { parseDevArgs, USAGE as DEV_USAGE } from './args.js';
import { connectCommand, CONNECT_USAGE } from './connect.js';
import {
  consentCommand,
  logoutCommand,
  runCommand,
  statusCommand,
  uninstallCommand,
} from './commands.js';
import { createDevRunner } from './dev-runner.js';
import { EXIT_USAGE } from './exit.js';
import { systemHost, type Host } from './host.js';
import { launcherMain } from './update/launcher-main.js';
import { verifyReleaseCommand } from './update/verify-command.js';

export const RUNNER_HELP = `krama runner: run agents on this computer for your Krama server

Usage: krama runner <command> [options]

Commands:
  connect      Attach this computer to your Krama server and start the runner
  status       Show whether it is attached and running
  start        Run the runner here (it also starts whenever you sign in)
  pending      Show what is waiting for your approval on this computer
  approve      Allow something to run on this computer
  deny         Refuse something
  logout       Detach this computer
  uninstall    Remove the runner from this computer

Add --verbose to any command for the details an administrator needs.
Run "krama runner <command> --help" for its options.
`;

/** What the launcher answers itself, without setting up a version: it is also how the installers check a download. */
const LAUNCHER_OWN = new Set(['help', '--help', '-h', 'version', '--version', 'verify-release']);

/**
 * `krama runner ...` (the program's name does not matter: a leading `runner` is optional). `connect --dev` is the development
 * path of M13.3a: an admin token instead of signing in.
 */
export async function runnerMain(
  argv: readonly string[],
  host: Host = systemHost(),
): Promise<number> {
  const args = argv[0] === 'runner' ? argv.slice(1) : argv;
  const [cmd, ...rest] = args;
  // The launcher (a small program that rarely changes) starts the current version and hands it every command but help.
  if (host.isLauncher() && cmd !== undefined && !LAUNCHER_OWN.has(cmd))
    return launcherMain(args, host);
  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      host.out(RUNNER_HELP);
      return 0;
    case '--version':
    case 'version':
      host.out(`krama-runner ${host.version}\n`);
      return 0;
    case 'verify-release':
      return verifyReleaseCommand(rest, host);
    case 'connect':
      return rest.includes('--dev') ? devConnect(rest, host) : connectCommand(rest, host);
    case 'start':
      return runCommand(rest, host, true);
    case 'run':
      return runCommand(rest, host, false);
    case 'status':
      return statusCommand(rest, host);
    case 'pending':
    case 'approve':
    case 'deny':
      return consentCommand(cmd, rest, host);
    case 'logout':
      return logoutCommand(rest, host);
    case 'uninstall':
      return uninstallCommand(rest, host);
    default:
      host.err(`Unknown command "${cmd}"\n\n${RUNNER_HELP}`);
      return EXIT_USAGE;
  }
}

async function devConnect(rest: readonly string[], host: Host): Promise<number> {
  if (rest.includes('--help') || rest.includes('-h')) {
    host.out(`${DEV_USAGE}\n\n${CONNECT_USAGE}`);
    return 0;
  }
  try {
    const { options } = parseDevArgs(rest, host.env);
    host.out(
      'DEVELOPMENT ONLY: this runner connects with an admin token and has no local policy.\n',
    );
    const runner = createDevRunner({ ...options, log: (line) => host.out(`${line}\n`) });
    const done = new Promise<void>((resolve) => {
      host.onStopSignal(() => void runner.stop().finally(resolve));
    });
    await runner.start();
    await done;
    return 0;
  } catch (e) {
    host.err(`${(e as Error).message}\n`);
    return EXIT_USAGE;
  }
}
