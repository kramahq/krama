import { join } from 'node:path';
import type { Dirs } from './paths.js';

/**
 * SEAM for the self-update task (M13.3i). Everything that starts the runner (the start-at-login entries, the
 * supervisor's child) asks this one function for the command line, so the launcher can take its place later:
 *
 *   - Today the command is this program: the single executable (`<bin>/krama`), or `node <script>` in a source checkout.
 *   - M13.3i installs a small launcher at `<bin>/krama` that picks the current version from `<bin>/../versions/<v>/krama`,
 *     keeps versions side by side and rolls back; then `runnerProgram` returns the launcher and nothing else changes.
 *
 * The login entries are written once at attach and never name a version, so an update never has to rewrite them.
 */
export function runnerProgram(o: {
  /** `node:sea`'s `isSea()`: running as the single executable. */
  isSea: boolean;
  execPath: string;
  /** `process.argv[1]`: the script, when not a single executable. */
  script: string | undefined;
}): string[] {
  return o.isSea || !o.script ? [o.execPath] : [o.execPath, o.script];
}

/** Where the installed program is, by default. */
export const installedProgram = (dirs: Dirs, platform: NodeJS.Platform): string =>
  join(dirs.bin, platform === 'win32' ? 'krama.exe' : 'krama');
