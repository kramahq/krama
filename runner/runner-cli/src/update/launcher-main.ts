import { chmod, copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { EXIT_FAILED } from '../exit.js';
import type { Host } from '../host.js';
import { createPrinter, type Printer } from '../output.js';
import { files } from '../paths.js';
import { readState } from '../state.js';
import { RUNNER_VERSION } from '../version.js';
import { launch } from './launch.js';
import { releaseClientFor } from './client.js';
import { downloadExecutable, fetchManifest, ReleaseError } from './release.js';
import { versionStoreAt, type VersionStore } from './versions.js';

/** Where this machine keeps its runner versions. */
export const versionStoreOf = (host: Pick<Host, 'dirs' | 'platform'>): VersionStore =>
  versionStoreAt(host.dirs.config, host.platform);

/** The environment variable that tells a version where its launcher is (a JSON array: the command that starts it). */
export const LAUNCHER_CMD_ENV = 'KRAMA_LAUNCHER_CMD';

/**
 * Puts the first version in place when there is none: this program's own copy when it is the single executable, otherwise
 * (an npm or Homebrew route that installed only the launcher) the release of the version this launcher belongs to,
 * downloaded and checked like any update. Returns the version to start, or `undefined` with a message said to the person.
 */
export async function ensureFirstVersion(
  host: Host,
  store: VersionStore,
  p: Printer,
): Promise<string | undefined> {
  const current = await store.current();
  if (current && (await store.has(current))) return current;
  const previous = await store.previous();
  if (previous && (await store.has(previous))) {
    await store.setCurrent(previous);
    return previous;
  }
  const version = RUNNER_VERSION;
  const staged = await store.stage();
  try {
    const program = join(staged, host.platform === 'win32' ? 'krama.exe' : 'krama');
    if (host.isSea()) {
      p.detail(`Setting up version ${version} from this program.`);
      await copyFile(host.execPath, program);
      await chmod(program, 0o755);
    } else {
      p.say(`Fetching the Krama runner ${version}...`);
      const client = await releaseClientFor(host);
      const { manifest } = await fetchManifest(client, version, undefined);
      await downloadExecutable(client, manifest, program);
    }
    await store.adopt(staged, version);
    await store.setCurrent(version);
    return version;
  } catch (e) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    p.problem(
      e instanceof ReleaseError
        ? `Could not set up the runner: ${e.message}`
        : `Could not set up the runner: ${(e as Error).message}`,
    );
    return undefined;
  }
}

/** The command that starts this launcher, handed to the versions it starts, so they write it into the start-at-login entry. */
const launcherCmd = (host: Host): string => JSON.stringify(host.program());

/**
 * `krama runner ...` when this program is the launcher (a small program that rarely changes): `start` runs the loop that
 * starts the current version, switches versions and rolls back; every other command is handed to the current version, so
 * all behaviour comes from the newest runner.
 */
export async function launcherMain(args: readonly string[], host: Host): Promise<number> {
  const [cmd, ...rest] = args;
  const store = versionStoreOf(host);
  const p = createPrinter(host, rest.includes('--verbose') || rest.includes('-v'));
  const version = await ensureFirstVersion(host, store, p);
  if (!version) return EXIT_FAILED;
  const env = { ...host.env, [LAUNCHER_CMD_ENV]: launcherCmd(host) };

  if (cmd !== 'start') {
    // `--help`, `connect`, `status`, ...: the current version answers.
    return host.forward(store.programOf(version), ['runner', ...args], env);
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    return host.forward(store.programOf(version), ['runner', ...args], env);
  }
  const paths = files(host.dirs);
  const ac = new AbortController();
  const off = host.onStopSignal(() => ac.abort());
  const childArgs = ['runner', 'run', ...rest];
  const logFile = host.interactive ? undefined : paths.log;
  try {
    return await launch({
      store,
      start: (program) => host.spawnChild(program, childArgs, logFile, env),
      healthy: async (v, pid) => {
        const s = await readState(paths.state);
        return s !== undefined && s.version === v && s.connection === 'connected' && s.pid === pid;
      },
      signal: ac.signal,
      sleep: (ms, s) => host.sleep(ms, s),
      now: () => host.now().getTime(),
      log: (l) => p.say(l),
    });
  } finally {
    off();
  }
}
