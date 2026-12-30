import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareVersions, parseVersion } from '@kramahq/runner-protocol';
import { resolveDirectLaunch } from '../runtime/direct-launch.js';
import type { BackendDescriptor } from '../types.js';
import type { CommandRunner } from './exec.js';

/**
 * Wrappers on this machine (spec 5a.6): the A2A wrapper of a backend is an npm package the descriptor pins to one exact
 * version. The runner (the server's own included) installs it into its own folder, `<root>/wrappers/<package>@<version>`, the
 * first time an agent needs it, and starts it from there; it never touches the user's global packages. A newer runner (or a pack) that pins another
 * version installs that beside it, and the older one is removed after.
 *
 * npm and Node: the wrapper is a Node program and the descriptor already needs the user's Node (version 20 or newer) to run
 * it, so the install uses the npm that comes with it. Bundling npm into the runner would add tens of megabytes and a second
 * copy of the registry client to keep patched for no gain, since the runtime must exist on the machine anyway. When Node or
 * npm is missing the first use fails with the one thing to do about it.
 */

const NAME = /^(@[a-z0-9][a-z0-9._~-]{0,213}\/)?[a-z0-9][a-z0-9._~-]{0,213}$/;
const EXACT = /^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/;
/** Written in a wrapper's folder once npm put it there, and once its own setup (when it has one) succeeded. */
const INSTALLED = '.krama-wrapper.json';
const SET_UP = '.krama-setup.json';
const SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;

export interface PinnedWrapper {
  name: string;
  version: string;
  bin: string;
  integrity?: string;
  /** What its own command is run with once after the install (see `package.setup` of the descriptor). */
  setup?: readonly string[];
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
    ...(d.package.setup?.length ? { setup: d.package.setup } : {}),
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
  /** The environment the setup command of a wrapper is run with. Default: this process's. */
  env?: NodeJS.ProcessEnv;
  /** Longest an install may take. Default 5 minutes. */
  timeoutMs?: number;
  /** How many versions of one package are kept (the newest). Default 2: the one in use and the one before. */
  keep?: number;
}

const folderName = (p: { name: string; version: string }) =>
  `${p.name.replace('/', '__')}@${p.version}`;

/** The end of what a failing program said, on one line. */
const lastWords = (r: { stdout: string; stderr: string }): string =>
  (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 400);

/** What npm says went wrong, without its line marks and its advice: the code, and the first line that explains it. */
function npmSaid(r: { code: number; stdout: string; stderr: string }): string {
  const lines = (r.stderr || r.stdout)
    .split('\n')
    .map((l) => l.replace(/^npm (error|ERR!) ?/, '').trim())
    .filter(Boolean);
  const code = lines.find((l) => /^code [A-Z0-9_]+$/.test(l))?.slice(5);
  const text = lines.find((l) => !/^(code|syscall|errno|path|dest) /.test(l));
  const offline = /^(ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ERR_SOCKET)/.test(code ?? '');
  return [
    [code, text].filter(Boolean).join(': ').slice(0, 300) || `exit ${r.code}`,
    ...(offline ? ['The npm registry cannot be reached from this machine'] : []),
  ].join('. ');
}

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

  /** Whether npm put the pinned wrapper in place (its own setup may still be to do). */
  private present(p: PinnedWrapper): boolean {
    return existsSync(this.binOf(p)) && existsSync(join(this.dirOf(p), INSTALLED));
  }

  /** Whether the pinned wrapper is in place and set up (a quick look, for deciding what to start). */
  installedSync(p: PinnedWrapper): boolean {
    return this.present(p) && (!p.setup || existsSync(join(this.dirOf(p), SET_UP)));
  }

  /** Whether it is being installed right now, by this process. */
  installingNow(p: PinnedWrapper): boolean {
    return this.installing.has(folderName(p));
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

  /** Resolves when no install is under way any more, however each ended. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.installing.values()]);
  }

  private async install(p: PinnedWrapper): Promise<void> {
    if (!this.present(p)) await this.fetch(p);
    if (p.setup && !this.installedSync(p)) await this.setUp(p, p.setup);
  }

  /** Runs the wrapper's own setup. A failure leaves the wrapper in place, so the next try starts from here. */
  private async setUp(p: PinnedWrapper, args: readonly string[]): Promise<void> {
    const env = this.o.env ?? process.env;
    this.o.log?.(`Setting up ${p.name} ${p.version} (once)...`);
    const cmd = resolveDirectLaunch(
      { command: this.binOf(p), args: [...args] },
      { platform: this.o.platform, env, execPath: 'node' },
    );
    const r = await this.o.run(cmd.command, cmd.args, {
      env,
      ownGroup: true,
      timeoutMs: this.o.timeoutMs ?? 300_000,
    });
    if (r.code !== 0)
      throw new WrapperError(`${p.name} could not be set up: ${lastWords(r) || `exit ${r.code}`}`);
    await writeFile(
      join(this.dirOf(p), SET_UP),
      JSON.stringify({ args, setUpAt: new Date().toISOString() }),
    );
    this.o.log?.(`Set up ${p.name} ${p.version}.`);
  }

  private async fetch(p: PinnedWrapper): Promise<void> {
    const log = this.o.log ?? (() => undefined);
    await mkdir(this.o.root, { recursive: true, mode: 0o700 });
    const tmp = join(this.o.root, `.installing-${randomBytes(6).toString('hex')}`);
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    try {
      await writeFile(
        join(tmp, 'package.json'),
        JSON.stringify({ name: 'krama-wrapper', private: true }),
      );
      log(
        `Installing ${p.name} ${p.version} (once, into Krama's own folder). This can take a few minutes; Krama can be used meanwhile.`,
      );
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
        ownGroup: true,
        timeoutMs: this.o.timeoutMs ?? 300_000,
      });
      if (r.code === 127)
        throw new WrapperError(
          'Node.js with npm is needed to install the agent wrapper, and it was not found. Install Node.js 20 or newer from https://nodejs.org and try again.',
        );
      if (r.code !== 0)
        throw new WrapperError(`npm could not install ${p.name}@${p.version}: ${npmSaid(r)}`);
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
        join(tmp, INSTALLED),
        JSON.stringify({ name: p.name, version: p.version, installedAt: new Date().toISOString() }),
      );
      // Another Krama on this machine (a server and a connected runner share the folder) may have been quicker.
      if (this.present(p)) await rm(tmp, { recursive: true, force: true });
      else {
        await rm(this.dirOf(p), { recursive: true, force: true });
        await rename(tmp, this.dirOf(p)).catch((e: unknown) => {
          if (!this.present(p)) throw e;
        });
        await rm(tmp, { recursive: true, force: true });
      }
      // Without it the line above stays the last one on the screen, and looks like an install that hangs.
      log(`Installed ${p.name} ${p.version}.`);
    } catch (e) {
      // Windows lets go of the files of a program that was ended only a moment after.
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
        () => undefined,
      );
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
