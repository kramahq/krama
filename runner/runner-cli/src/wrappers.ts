import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackendDescriptor } from '@kramahq/agent-runtime';
import { compareVersions, parseVersion } from '@kramahq/runner-protocol';
import type { CommandRunner } from './exec.js';

/**
 * Wrappers on this machine (spec 5a.6): the A2A wrapper of a backend is an npm package the descriptor pins to one exact
 * version. The runner installs it into its own folder, `<root>/wrappers/<package>@<version>`, the first time an agent needs
 * it, and starts it from there; it never touches the user's global packages. A newer runner (or a pack) that pins another
 * version installs that beside it, and the older one is removed after.
 *
 * npm and Node: the wrapper is a Node program and the descriptor already needs the user's Node (version 20 or newer) to run
 * it, so the install uses the npm that comes with it. Bundling npm into the runner would add tens of megabytes and a second
 * copy of the registry client to keep patched for no gain, since the runtime must exist on the machine anyway. When Node or
 * npm is missing the first use fails with the one thing to do about it.
 */

const NAME = /^(@[a-z0-9][a-z0-9._~-]{0,213}\/)?[a-z0-9][a-z0-9._~-]{0,213}$/;
const EXACT = /^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/;
const SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;

export interface PinnedWrapper {
  name: string;
  version: string;
  bin: string;
  integrity?: string;
}

/** The package a descriptor pins, or `undefined` when it names no exact version (it is then taken from the machine's PATH). */
export function pinnedWrapper(d: BackendDescriptor): PinnedWrapper | undefined {
  const version = d.package.version ?? d.package.minVersion;
  if (!version || !EXACT.test(version) || !NAME.test(d.package.name)) return undefined;
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(d.package.bin)) return undefined;
  const integrity = d.package.integrity;
  return {
    name: d.package.name,
    version,
    bin: d.package.bin,
    ...(integrity && SRI.test(integrity) ? { integrity } : {}),
  };
}

export class WrapperError extends Error {
  override name = 'WrapperError';
}

export interface WrappersOptions {
  /** `<root>/wrappers` */
  root: string;
  platform: NodeJS.Platform;
  run: CommandRunner;
  log?: (line: string) => void;
  /** Longest an install may take. Default 5 minutes. */
  timeoutMs?: number;
  /** How many versions of one package are kept (the newest). Default 2: the one in use and the one before. */
  keep?: number;
}

const folderName = (p: { name: string; version: string }) =>
  `${p.name.replace('/', '__')}@${p.version}`;

export class Wrappers {
  private readonly installing = new Map<string, Promise<void>>();

  constructor(private readonly o: WrappersOptions) {}

  dirOf(p: PinnedWrapper): string {
    return join(this.o.root, folderName(p));
  }

  /** The wrapper's executable inside its folder (`.cmd` on Windows, where npm makes a shim). */
  binOf(p: PinnedWrapper): string {
    return join(
      this.dirOf(p),
      'node_modules',
      '.bin',
      this.o.platform === 'win32' ? `${p.bin}.cmd` : p.bin,
    );
  }

  async isInstalled(p: PinnedWrapper): Promise<boolean> {
    try {
      await access(this.binOf(p));
      await access(join(this.dirOf(p), '.krama-wrapper.json'));
      return true;
    } catch {
      return false;
    }
  }

  /** Whether the pinned wrapper is already in place (a quick look, for deciding what to start). */
  installedSync(p: PinnedWrapper): boolean {
    return existsSync(this.binOf(p)) && existsSync(join(this.dirOf(p), '.krama-wrapper.json'));
  }

  /** Installs the pinned wrapper if it is not there. Many agents asking at once share one install. */
  ensure(p: PinnedWrapper): Promise<void> {
    const key = folderName(p);
    let job = this.installing.get(key);
    if (!job) {
      job = this.install(p).finally(() => this.installing.delete(key));
      this.installing.set(key, job);
    }
    return job;
  }

  private async install(p: PinnedWrapper): Promise<void> {
    if (await this.isInstalled(p)) return;
    const log = this.o.log ?? (() => undefined);
    await mkdir(this.o.root, { recursive: true, mode: 0o700 });
    const tmp = join(this.o.root, `.installing-${randomBytes(6).toString('hex')}`);
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    try {
      await writeFile(
        join(tmp, 'package.json'),
        JSON.stringify({ name: 'krama-wrapper', private: true }),
      );
      log(`Installing ${p.name} ${p.version} (once, into the runner's own folder)...`);
      // Scripts of the package and of what it depends on are not run: a wrapper needs none, and an install must not run code.
      const args = [
        'install',
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '--no-save',
        '--loglevel=error',
        `${p.name}@${p.version}`,
      ];
      const [command, argv] =
        this.o.platform === 'win32'
          ? ['cmd.exe', ['/d', '/s', '/c', 'npm', ...args]]
          : ['npm', args];
      const r = await this.o.run(command, argv, {
        cwd: tmp,
        timeoutMs: this.o.timeoutMs ?? 300_000,
      });
      if (r.code === 127)
        throw new WrapperError(
          'Node.js with npm is needed to install the agent wrapper, and it was not found. Install Node.js 20 or newer from https://nodejs.org and try again.',
        );
      if (r.code !== 0)
        throw new WrapperError(
          `npm could not install ${p.name}@${p.version}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ') || `exit ${r.code}`}`,
        );
      if (p.integrity) {
        const lock = JSON.parse(
          await readFile(join(tmp, 'node_modules', '.package-lock.json'), 'utf8'),
        ) as { packages?: Record<string, { integrity?: string; version?: string }> };
        const got = lock.packages?.[`node_modules/${p.name}`];
        if (got?.version !== p.version || got.integrity !== p.integrity)
          throw new WrapperError(
            `${p.name}@${p.version} is not the package the descriptor pins (its integrity differs); it was not installed`,
          );
      }
      await access(
        join(tmp, 'node_modules', '.bin', this.o.platform === 'win32' ? `${p.bin}.cmd` : p.bin),
      );
      await writeFile(
        join(tmp, '.krama-wrapper.json'),
        JSON.stringify({ name: p.name, version: p.version, installedAt: new Date().toISOString() }),
      );
      await rm(this.dirOf(p), { recursive: true, force: true });
      await rename(tmp, this.dirOf(p));
    } catch (e) {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
    await this.prune(p.name).catch(() => undefined);
  }

  /** Keeps the newest versions of one package and removes the rest. */
  async prune(name: string): Promise<void> {
    const prefix = `${name.replace('/', '__')}@`;
    const mine = (await readdir(this.o.root).catch(() => [] as string[]))
      .filter((n) => n.startsWith(prefix) && parseVersion(n.slice(prefix.length)))
      .sort((a, b) => compareVersions(b.slice(prefix.length), a.slice(prefix.length)));
    for (const old of mine.slice(this.o.keep ?? 2))
      await rm(join(this.o.root, old), { recursive: true, force: true });
  }
}
