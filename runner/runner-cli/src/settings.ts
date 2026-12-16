import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Settings that are not secret: which server this machine was attached to, and how to reach it. `connect` writes them;
 * the runner started at login reads them, so a proxy or a company CA given once keeps working.
 */
export interface RunnerSettings {
  version: 1;
  server: string;
  caFile?: string;
  /** `false` means "no proxy, whatever the environment says". */
  proxy?: string | false;
}

export async function readSettings(path: string): Promise<RunnerSettings | undefined> {
  try {
    const v = JSON.parse(await readFile(path, 'utf8')) as RunnerSettings;
    return v.version === 1 && typeof v.server === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}

export async function writeSettings(path: string, s: RunnerSettings): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
