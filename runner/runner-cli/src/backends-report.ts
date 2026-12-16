import type { BackendDescriptor } from '@kramahq/agent-runtime';
import type { CommandRunner } from './exec.js';
import { pinnedWrapper, type Wrappers } from './wrappers.js';

/** What a backend looks like in the runner's capabilities (`hello` and `runner.capabilities`). */
export interface BackendReport {
  id: string;
  installed: boolean;
  version?: string;
  signedIn: boolean | 'unknown';
  detail?: string;
  cli?: { name: string; version?: string; minimum?: string };
}

const VERSION_IN_TEXT = /\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.]*)?/;

/** The version a command line tool says it is, or `undefined` when it is not there or says nothing readable. */
export async function cliVersion(
  d: BackendDescriptor,
  run: CommandRunner,
  platform: NodeJS.Platform,
): Promise<{ found: boolean; version?: string }> {
  const cli = d.providerCli;
  if (!cli || !/^[A-Za-z0-9._-]{1,64}$/.test(cli.bin)) return { found: false };
  const args = cli.versionArgs ?? ['--version'];
  if (!args.every((a) => /^[A-Za-z0-9._=-]{1,32}$/.test(a))) return { found: false };
  // A tool installed with npm is a `.cmd` shim on Windows, which only the command interpreter starts.
  const [command, argv] =
    platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', cli.bin, ...args]] : [cli.bin, args];
  const r = await run(command, argv, { timeoutMs: 10_000 });
  if (r.code === 127) return { found: false };
  const m = VERSION_IN_TEXT.exec(`${r.stdout}\n${r.stderr}`);
  return { found: true, ...(r.code === 0 && m ? { version: m[0] } : {}) };
}

/**
 * What the runner says about each backend: the wrapper it manages (installed, which version) and the provider's own tool,
 * which stays the user's (its version, so the web app can warn when a pack needs a newer one). Probing the tools runs a
 * `--version` of each, so it is done once the runner is connected and again when a backend is prepared.
 */
export async function describeBackends(o: {
  catalog: readonly BackendDescriptor[];
  wrappers: Wrappers | undefined;
  run: CommandRunner;
  platform: NodeJS.Platform;
  /** Whether to run the tools to read their versions. Default true. */
  probe?: boolean;
}): Promise<BackendReport[]> {
  return Promise.all(
    o.catalog.map(async (d) => {
      const pinned = o.wrappers ? pinnedWrapper(d) : undefined;
      const installed = pinned ? o.wrappers!.installedSync(pinned) : true;
      const cli = d.providerCli;
      const probed = cli && o.probe !== false ? await cliVersion(d, o.run, o.platform) : undefined;
      return {
        id: d.id,
        installed,
        ...(pinned && installed ? { version: pinned.version } : {}),
        signedIn: 'unknown' as const,
        ...(!installed ? { detail: 'Installed the first time an agent uses it' } : {}),
        ...(cli
          ? {
              cli: {
                name: cli.name,
                ...(probed?.version ? { version: probed.version } : {}),
                ...(cli.minVersion ? { minimum: cli.minVersion } : {}),
              },
            }
          : {}),
        ...(cli && probed && !probed.found
          ? { detail: `${cli.name} was not found on this computer` }
          : {}),
      };
    }),
  );
}
