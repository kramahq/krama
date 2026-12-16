import { join, relative, isAbsolute } from 'node:path';
import type { Dirs } from './paths.js';

/**
 * The command that starts the runner, for the start-at-login entries and anything else that must start it. It is always the
 * launcher (M13.3i): a small program, installed at `<bin>/krama`, that rarely changes. It starts the current version from
 * `<runner folder>/versions/<v>/krama`, switches versions and goes back when a new one does not come up. The login entries
 * are written once and never name a version, so an update never has to rewrite them.
 *
 *   - In the launcher itself the command is this program: the single executable, or `node <script>` (the npm route).
 *   - In a version the launcher started, it is the launcher: the launcher hands its own command down in the environment.
 *   - In a source checkout it is `node <script>`.
 */
export function runnerProgram(o: {
  /** `node:sea`'s `isSea()`: running as the single executable. */
  isSea: boolean;
  execPath: string;
  /** `process.argv[1]`: the script, when not a single executable. */
  script: string | undefined;
  /** What the launcher handed down (`KRAMA_LAUNCHER_CMD`): the command that starts it, as JSON. */
  launcherCmd?: string | undefined;
}): string[] {
  const handed = parseLauncherCmd(o.launcherCmd);
  if (handed) return handed;
  return o.isSea || !o.script ? [o.execPath] : [o.execPath, o.script];
}

/** The command a launcher handed down, or `undefined` when there is none or it is not a list of words. */
export function parseLauncherCmd(text: string | undefined): string[] | undefined {
  if (!text) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x.length > 0)
      ? (v as string[])
      : undefined;
  } catch {
    return undefined;
  }
}

const inside = (child: string, folder: string): boolean => {
  const r = relative(folder, child);
  return r !== '' && !r.startsWith('..') && !isAbsolute(r);
};

/**
 * Whether this process is the launcher: the single executable that is not one of the versions the launcher keeps (it was
 * installed at `<bin>/krama`, or by a package manager), or the npm route's launcher entry (`KRAMA_LAUNCHER=1`). A source
 * checkout is neither: it runs the runner itself.
 */
export function isLauncherProcess(o: {
  isSea: boolean;
  execPath: string;
  versionsDir: string;
  env: NodeJS.ProcessEnv;
}): boolean {
  if (o.env['KRAMA_LAUNCHER'] === '1') return true;
  return o.isSea && !inside(o.execPath, o.versionsDir);
}

/** Where the installed program is, by default. */
export const installedProgram = (dirs: Dirs, platform: NodeJS.Platform): string =>
  join(dirs.bin, platform === 'win32' ? 'krama.exe' : 'krama');
