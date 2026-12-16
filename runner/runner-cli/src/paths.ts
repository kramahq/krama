import { join } from 'node:path';

/** Where the runner keeps its files, all inside the user's own profile. */
export interface Dirs {
  /** The program: `krama` (the launcher of M13.3i will live here and the versions next to it). */
  bin: string;
  /** Settings the control plane cannot change: the local policy, the settings file, the state of the running runner. */
  config: string;
  /** Logs of the runner started at login. */
  logs: string;
  /** Agent configurations, workspaces and the process ledger. */
  data: string;
}

export interface PathsInput {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
}

/**
 * `~/.krama` on macOS and Linux and `%LOCALAPPDATA%\Krama` on Windows, or the folder named by `KRAMA_HOME`. The same folders
 * the install scripts use, so `bin` is where `install.sh` and `install.ps1` put the program.
 */
export function defaultDirs({ platform, env, home }: PathsInput): Dirs {
  const root =
    env['KRAMA_HOME']?.trim() ||
    (platform === 'win32'
      ? join(env['LOCALAPPDATA'] || join(home, 'AppData', 'Local'), 'Krama')
      : join(home, '.krama'));
  return {
    bin: join(root, 'bin'),
    config: join(root, 'runner'),
    logs: join(root, 'runner', 'logs'),
    data: join(root, 'runner', 'data'),
  };
}

export const files = (d: Dirs) => ({
  /** Not secret: which server, and the runner's name. */
  settings: join(d.config, 'settings.json'),
  /** The local policy (see `policy-file.ts`). */
  policy: join(d.config, 'policy.json'),
  /** What the running runner says about itself, for `status`. */
  state: join(d.config, 'state.json'),
  /** The identity where no OS store is available (0600), and the Windows DPAPI-protected copy. */
  identityFile: join(d.config, 'identity.json'),
  identityDpapi: join(d.config, 'identity.dpapi'),
  log: join(d.logs, 'runner.log'),
});
