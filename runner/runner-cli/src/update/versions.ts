import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseVersion } from '@kramahq/runner-protocol';

/**
 * The runner versions on this machine, side by side: `<root>/<version>/krama[.exe]`, with the version in use named by a plain
 * file `current` (no symlinks: they need a privilege on Windows). The launcher owns `current`, `previous`, `probation.json`,
 * `bad.json` and `rollback.json`; the running runner writes `pending.json` and reads the others. Every file is replaced
 * atomically, and a version read from a file is checked to be a version before it becomes part of a path.
 */

export interface Pending {
  /** The version the runner unpacked and wants to be started next. */
  to: string;
  from: string;
  at: string;
  reason?: string;
}
export interface Probation {
  /** The version just switched to: it must connect and pass its health check, or the launcher goes back. */
  to: string;
  from: string;
  since: string;
}
export interface RollbackReport {
  /** The version that did not work. */
  failed: string;
  /** The version the launcher went back to. */
  restored: string;
  reason: string;
  at: string;
}

/** The versions kept under a runner folder (`<config>/versions`). */
export const versionStoreAt = (configDir: string, platform: NodeJS.Platform): VersionStore =>
  new VersionStore(join(configDir, 'versions'), platform);

export class VersionStore {
  constructor(
    /** `<runner config>/versions` */
    readonly root: string,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  private file = (name: string) => join(this.root, name);
  readonly dirOf = (version: string): string => {
    if (!parseVersion(version)) throw new Error(`"${version}" is not a version`);
    return join(this.root, version);
  };
  readonly programOf = (version: string): string =>
    join(this.dirOf(version), this.platform === 'win32' ? 'krama.exe' : 'krama');

  private async readJson<T>(name: string): Promise<T | undefined> {
    try {
      return JSON.parse(await readFile(this.file(name), 'utf8')) as T;
    } catch {
      return undefined;
    }
  }
  private async writeJson(name: string, value: unknown): Promise<void> {
    await this.writeText(name, JSON.stringify(value));
  }
  private async writeText(name: string, text: string): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const tmp = join(this.root, `.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
      await rename(tmp, this.file(name));
    } finally {
      await rm(tmp, { force: true });
    }
  }
  private async readVersion(name: string): Promise<string | undefined> {
    try {
      const v = (await readFile(this.file(name), 'utf8')).trim();
      return parseVersion(v) ? v : undefined;
    } catch {
      return undefined;
    }
  }
  private validVersions<T extends object>(v: T | undefined, keys: (keyof T)[]): T | undefined {
    const text = (k: keyof T): unknown => (v as Record<keyof T, unknown> | undefined)?.[k];
    return v &&
      keys.every(
        (k) => typeof text(k) === 'string' && parseVersion(text(k) as string) !== undefined,
      )
      ? v
      : undefined;
  }

  private checked(v: string): string {
    this.dirOf(v); // throws when it is not a version
    return v;
  }
  current = () => this.readVersion('current');
  setCurrent = (v: string) => this.writeText('current', `${this.checked(v)}\n`);
  previous = () => this.readVersion('previous');
  setPrevious = (v: string) => this.writeText('previous', `${this.checked(v)}\n`);

  async has(version: string): Promise<boolean> {
    try {
      await access(this.programOf(version));
      return true;
    } catch {
      return false;
    }
  }

  async pending(): Promise<Pending | undefined> {
    return this.validVersions(await this.readJson<Pending>('pending.json'), ['to', 'from']);
  }
  setPending = (p: Pending) => this.writeJson('pending.json', p);
  clearPending = () => rm(this.file('pending.json'), { force: true });

  async probation(): Promise<Probation | undefined> {
    return this.validVersions(await this.readJson<Probation>('probation.json'), ['to', 'from']);
  }
  setProbation = (p: Probation) => this.writeJson('probation.json', p);
  clearProbation = () => rm(this.file('probation.json'), { force: true });

  /** Versions that failed their health check: the runner does not fetch them again until the server names a newer one. */
  async bad(): Promise<string[]> {
    const v = await this.readJson<string[]>('bad.json');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && parseVersion(x)) : [];
  }
  async markBad(version: string): Promise<void> {
    const held = await this.bad();
    if (!held.includes(version)) await this.writeJson('bad.json', [...held, version].slice(-20));
  }

  async rollbackReport(): Promise<RollbackReport | undefined> {
    return this.validVersions(await this.readJson<RollbackReport>('rollback.json'), [
      'failed',
      'restored',
    ]);
  }
  setRollbackReport = (r: RollbackReport) => this.writeJson('rollback.json', r);
  clearRollbackReport = () => rm(this.file('rollback.json'), { force: true });

  async list(): Promise<string[]> {
    try {
      return (await readdir(this.root, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && parseVersion(e.name))
        .map((e) => e.name);
    } catch {
      return [];
    }
  }

  /** A fresh folder to unpack into: next to the versions, so the final move is a rename on the same disk. */
  async stage(): Promise<string> {
    const dir = join(this.root, `.staging-${randomBytes(6).toString('hex')}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Moves an unpacked folder into place as `version`. A version that is already there stays (the move is refused). */
  async adopt(staged: string, version: string): Promise<void> {
    const dest = this.dirOf(version);
    if (await this.has(version)) {
      await rm(staged, { recursive: true, force: true });
      return;
    }
    await rm(dest, { recursive: true, force: true });
    await mkdir(dirname(dest), { recursive: true });
    await rename(staged, dest);
  }

  /** Removes every version but the ones named, and leftovers of an update that did not finish. Never throws. */
  async prune(keep: readonly (string | undefined)[]): Promise<void> {
    const keepSet = new Set(keep.filter((k): k is string => !!k));
    try {
      for (const e of await readdir(this.root, { withFileTypes: true })) {
        const stale =
          (e.isDirectory() && parseVersion(e.name) && !keepSet.has(e.name)) ||
          (e.isDirectory() && e.name.startsWith('.staging-'));
        if (stale)
          await rm(join(this.root, e.name), { recursive: true, force: true }).catch(
            () => undefined,
          );
      }
    } catch {
      // nothing to prune
    }
  }
}
