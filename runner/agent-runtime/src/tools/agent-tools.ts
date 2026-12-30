import { existsSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { checkBackend, nodeProber, type Prober } from '../doctor.js';
import { AgentStartError, agentEnv } from '../runtime/runtime.js';
import type { BackendDescriptor, RuntimeSpawnSpec } from '../types.js';
import { runCommand, type CommandRunner } from './exec.js';
import { ModelLists, type ModelCredentials, type ModelsReport } from './models.js';
import { pinnedWrapper, Wrappers, type PinnedWrapper } from './wrappers.js';

/**
 * One thing that was looked at to say whether a backend can run here. `ok`; `problem` (a person has something to do);
 * `pending` (nothing to do: Krama fetches it, or it cannot be looked at before that); `unknown` (it could not be told).
 */
export interface BackendCheck {
  id: string;
  label: string;
  state: 'ok' | 'problem' | 'pending' | 'unknown';
  detail?: string;
  /** What a person does about it, in a sentence. */
  fix?: string;
  /** The command that does it, to copy into a terminal on that machine. */
  command?: string;
}

/** What a backend looks like in the runner's capabilities (`hello` and `runner.capabilities`). */
export interface BackendReport {
  id: string;
  installed: boolean;
  /** Not installed, and the runner installs it by itself the first time an agent needs it. */
  onDemand?: boolean;
  /** Being installed right now. */
  installing?: boolean;
  version?: string;
  signedIn: boolean | 'unknown';
  detail?: string;
  cli?: { name: string; version?: string; minimum?: string };
  checks?: BackendCheck[];
  checkedAt?: string;
  /** The models its provider lists here. Absent: the wrapper is not there yet, or cannot list them. */
  models?: ModelsReport;
}

export interface ReportOptions {
  /** What an agent of the backend signs in with. Default: what the machine has. */
  credentials?: (d: BackendDescriptor) => Promise<ModelCredentials> | ModelCredentials;
  /** Ask the providers for their models again, whatever they said before. */
  freshModels?: boolean;
  /** Whose credentials they are (an organisation), when several share this machine. */
  scope?: string;
}

const VERSION_IN_TEXT = /\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.]*)?/;
const PROBE_MS = 10_000;
/** How long a sign-in that was found is taken for granted when agents start. */
const SIGNED_IN_MS = 60_000;

/** The version a command line tool says it is, or `undefined` when it is not there or says nothing readable. */
export async function cliVersion(
  d: BackendDescriptor,
  run: CommandRunner,
  platform: NodeJS.Platform,
): Promise<{ found: boolean; version?: string }> {
  const cli = d.providerCli;
  if (!cli || !/^[A-Za-z0-9._-]{1,64}$/.test(cli.bin)) return { found: false };
  return versionOf(cli.bin, cli.versionArgs ?? ['--version'], run, platform);
}

async function versionOf(
  bin: string,
  args: readonly string[],
  run: CommandRunner,
  platform: NodeJS.Platform,
): Promise<{ found: boolean; version?: string }> {
  if (!args.every((a) => /^[A-Za-z0-9._=-]{1,32}$/.test(a))) return { found: false };
  const r = await run(...onPathCommand(bin, args, platform), { timeoutMs: PROBE_MS });
  // 9009 is what the Windows command interpreter answers for a program it cannot find; 127 is the same elsewhere.
  if (r.code === 127 || r.code === 9009) return { found: false };
  const m = VERSION_IN_TEXT.exec(`${r.stdout}\n${r.stderr}`);
  // On Windows the interpreter always starts, so only a tool that answered counts as found.
  if (platform === 'win32' && r.code !== 0) return { found: false };
  return { found: true, ...(r.code === 0 && m ? { version: m[0] } : {}) };
}

/** A tool installed with npm is a `.cmd` shim on Windows, which only the command interpreter starts. */
const onPathCommand = (
  bin: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): [string, readonly string[]] =>
  platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', bin, ...args]] : [bin, args];

/** Asks the Copilot SDK of the wrapper who is signed in: it has no command for it. Prints one word. */
const COPILOT_PROBE = `
import { CopilotClient } from '@microsoft/copilot-sdk';
const c = new CopilotClient({ mode: 'coding-agent', logLevel: 'none' });
await c.start();
const s = await c.getAuthStatus();
console.log(s.isAuthenticated ? 'SIGNED_IN' : 'SIGNED_OUT');
await c.stop().catch(() => undefined);
process.exit(0);
`;

const CLOSING = 'Krama is closing, so nothing is installed any more';

export interface AgentToolsOptions {
  /** `<root>/wrappers`: where the wrappers Krama installs for itself live. Absent: the ones on this machine's PATH are used. */
  root?: string;
  /** The environment the agents of this machine start from. Default: this process's. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  run?: CommandRunner;
  /** Asks a local service whether it answers. */
  get?: Prober['get'];
  /** Something a person may like to know (a wrapper is being installed). */
  log?: (line: string) => void;
  now?: () => Date;
  /** How long a look at a backend waits for its models (tests). */
  modelsPatienceMs?: number;
  /** Told when what this machine can run changed without being asked: a wrapper was installed, or could not be. */
  onChange?: (ids: string[]) => void;
}

interface Program {
  command: string;
  args: string[];
  /** The copy that came with the wrapper, and not one the user installed. */
  shipped: boolean;
}

/**
 * The agent tools of one machine: the wrappers Krama installs by itself (spec 5a.6), and what it finds out about each
 * backend for a person who asks "can this machine run it?". Every runner on a machine uses it, the server's own one
 * included, so a first `krama serve` needs nothing installed by hand.
 */
export class AgentTools {
  readonly wrappers: Wrappers | undefined;
  private readonly run: CommandRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  /** Why the last install of a backend's wrapper failed, until one succeeds. */
  private readonly failed = new Map<string, string>();
  private readonly signedInUntil = new Map<string, number>();
  private readonly closing = new AbortController();
  private readonly models: ModelLists;

  constructor(private readonly o: AgentToolsOptions = {}) {
    this.env = o.env ?? process.env;
    this.platform = o.platform ?? process.platform;
    const run = o.run ?? runCommand;
    this.run = (command, args, options) =>
      run(command, args, { ...options, signal: this.closing.signal });
    this.models = new ModelLists({
      run: this.run,
      env: this.env,
      platform: this.platform,
      now: () => o.now?.() ?? new Date(),
      ...(o.modelsPatienceMs !== undefined ? { patienceMs: o.modelsPatienceMs } : {}),
    });
    // `KRAMA_WRAPPERS=path`: the wrappers are the ones on this machine's PATH (an image that carries them, no npm, a developer).
    this.wrappers =
      o.root && this.env['KRAMA_WRAPPERS'] !== 'path'
        ? new Wrappers({
            root: o.root,
            platform: this.platform,
            run: this.run,
            env: this.env,
            ...(o.log ? { log: o.log } : {}),
          })
        : undefined;
  }

  /**
   * Ends what is under way: an install can take minutes, and closing Krama must not wait for it. What was half installed is
   * removed; the next start begins it again.
   */
  async close(): Promise<void> {
    this.closing.abort();
    await this.wrappers?.settled();
  }

  private pinned(d: BackendDescriptor): PinnedWrapper | undefined {
    return this.wrappers ? pinnedWrapper(d) : undefined;
  }

  /**
   * Puts a backend's wrapper in place if it is not there (the runtime's `prepareBackend`). When that fails and the
   * machine has the wrapper on its PATH, that one is used: a machine without a way to the npm registry still works.
   */
  async prepare(d: BackendDescriptor): Promise<void> {
    const p = this.pinned(d);
    if (!p || this.wrappers!.installedSync(p)) return;
    if (this.closing.signal.aborted) throw new Error(CLOSING);
    try {
      await this.wrappers!.ensure(p);
      this.failed.delete(d.id);
    } catch (e) {
      if (this.closing.signal.aborted) throw new Error(CLOSING, { cause: e });
      const why = (e as Error).message;
      this.failed.set(d.id, why);
      if (!this.onPath(d.package.bin)) {
        this.o.onChange?.([d.id]);
        throw e;
      }
      this.o.log?.(`${why} Using the ${d.package.bin} on this machine's PATH.`);
    }
    this.o.onChange?.([d.id]);
  }

  /**
   * The runtime's `prepareBackend`: the wrapper is put in place, and an agent that would use this machine's login is
   * stopped here, with what to do, when the provider's own tool says nobody is signed in. Without this the agent starts
   * and its first call to the provider fails with whatever the provider says.
   */
  async prepareFor(d: BackendDescriptor, spec: RuntimeSpawnSpec): Promise<void> {
    await this.prepare(d);
    if (!usesLogin(d, spec)) return;
    if (await this.mayBeSignedIn(d)) return;
    const { check } = await this.login(d);
    if (check.state !== 'problem') return;
    this.o.onChange?.([d.id]);
    throw new AgentStartError(
      'signed_out',
      `${d.label} is installed but not signed in on this machine.` +
        (check.fix ? ` ${check.fix}` : '') +
        (check.command ? ` To sign in, run this there: ${check.command}` : ''),
    );
  }

  /** Whether the machine was found signed in a moment ago: a run starts many agents, and each would ask again. */
  private async mayBeSignedIn(d: BackendDescriptor): Promise<boolean> {
    return (this.signedInUntil.get(d.id) ?? 0) > Date.now();
  }

  private async login(d: BackendDescriptor) {
    const wrapper = await this.wrapperCheck(d);
    return this.signInCheck(d, this.program(d, wrapper.managed && wrapper.installed), wrapper);
  }

  /** What to start for a backend (the runtime's `resolveCommand`). */
  resolve(d: BackendDescriptor): { command: string; args: string[] } {
    const p = this.pinned(d);
    return p && this.wrappers!.installedSync(p)
      ? { command: this.wrappers!.binOf(p), args: [] }
      : { command: d.package.bin, args: [] };
  }

  private onPath(bin: string): boolean {
    const path = Object.entries(this.env).find(([k]) => k.toLowerCase() === 'path')?.[1] ?? '';
    const names = this.platform === 'win32' ? [`${bin}.cmd`, `${bin}.exe`] : [bin];
    return path
      .split(delimiter)
      .filter(Boolean)
      .some((dir) => names.some((n) => existsSync(join(dir, n))));
  }

  /** What can be said without starting anything, for `hello`. */
  quick(catalog: readonly BackendDescriptor[]): BackendReport[] {
    return catalog.map((d) => {
      const p = this.pinned(d);
      const installed = p ? this.wrappers!.installedSync(p) : this.onPath(d.package.bin);
      return {
        id: d.id,
        installed,
        ...(p && !installed ? { onDemand: true } : {}),
        ...(p && installed ? { version: p.version } : {}),
        signedIn: 'unknown',
        ...(d.providerCli ? { cli: { name: d.providerCli.name } } : {}),
      };
    });
  }

  /**
   * Looks at each backend: this starts the provider's tools for a moment (their `--version`, sign-in status and, now and
   * then, their list of models).
   */
  report(catalog: readonly BackendDescriptor[], o: ReportOptions = {}): Promise<BackendReport[]> {
    return Promise.all(catalog.map((d) => this.reportOne(d, o)));
  }

  private async reportOne(d: BackendDescriptor, o: ReportOptions): Promise<BackendReport> {
    const wrapper = await this.wrapperCheck(d);
    const program = this.program(d, wrapper.managed && wrapper.installed);
    const [tool, needs] = await Promise.all([
      this.programCheck(d, program, wrapper),
      this.needs(d, wrapper.installed),
    ]);
    const login = await this.signInCheck(d, program, wrapper);
    const models = wrapper.installed
      ? await this.models.of(
          d,
          { ...this.resolve(d), ...(wrapper.version ? { version: wrapper.version } : {}) },
          {
            credentials: await o.credentials?.(d),
            signedIn: login.signedIn,
            scope: o.scope ?? '',
            fresh: o.freshModels === true,
          },
        )
      : undefined;
    const checks = [wrapper.check, ...(tool.check ? [tool.check] : []), ...needs, login.check];
    const first = checks.find((c) => c.state === 'problem') ?? checks.find((c) => c.detail);
    const cli = d.providerCli;
    return {
      id: d.id,
      installed: wrapper.installed,
      ...(wrapper.onDemand ? { onDemand: true } : {}),
      ...(wrapper.installing ? { installing: true } : {}),
      ...(wrapper.version ? { version: wrapper.version } : {}),
      signedIn: login.signedIn,
      ...(first?.detail && first.state !== 'ok' ? { detail: clip(first.detail) } : {}),
      ...(cli
        ? {
            cli: {
              name: cli.name,
              ...(tool.version ? { version: tool.version } : {}),
              ...(cli.minVersion ? { minimum: cli.minVersion } : {}),
            },
          }
        : {}),
      checks: checks.map(clipped),
      checkedAt: (this.o.now?.() ?? new Date()).toISOString(),
      ...(models ? { models } : {}),
    };
  }

  // ---- the wrapper ---------------------------------------------------------------------

  private async wrapperCheck(d: BackendDescriptor): Promise<{
    check: BackendCheck;
    installed: boolean;
    managed: boolean;
    onDemand: boolean;
    installing?: boolean;
    version?: string;
  }> {
    const base = { id: 'wrapper', label: `Krama's connection to ${d.label}` };
    const p = this.pinned(d);
    if (p) {
      if (this.wrappers!.installedSync(p))
        return {
          check: { ...base, state: 'ok', detail: `${p.name} ${p.version}` },
          installed: true,
          managed: true,
          onDemand: false,
          version: p.version,
        };
      const waiting = { installed: false, managed: true, onDemand: true };
      if (this.wrappers!.installingNow(p))
        return {
          check: { ...base, state: 'pending', detail: `${p.name} is being installed now` },
          ...waiting,
          installing: true,
        };
      const why = this.failed.get(d.id);
      if (why)
        return {
          check: {
            ...base,
            state: 'problem',
            detail: why,
            fix: 'Krama tries again the next time an agent needs it, or when you install it from here.',
          },
          ...waiting,
        };
      const npm = await versionOf('npm', ['--version'], this.run, this.platform);
      if (!npm.found) waiting.onDemand = false;
      return {
        check: npm.found
          ? {
              ...base,
              state: 'pending',
              detail: `Krama installs ${p.name} by itself the first time an agent needs it`,
            }
          : {
              ...base,
              state: 'problem',
              detail: `Krama installs ${p.name} with npm, and npm was not found on this machine`,
              fix: 'Install Node.js 20 or newer, which brings npm, from https://nodejs.org.',
            },
        ...waiting,
      };
    }
    const v = await versionOf(d.package.bin, ['--version'], this.run, this.platform);
    const wants = d.package.version ?? d.package.minVersion;
    return {
      check: v.found
        ? {
            ...base,
            state: 'ok',
            detail:
              `${d.package.name}${v.version ? ` ${v.version}` : ''}, from this machine's PATH` +
              (wants && v.version && v.version !== wants
                ? `. This Krama was tested with ${wants}`
                : ''),
          }
        : {
            ...base,
            state: 'problem',
            detail: `${d.package.bin} was not found on this machine's PATH`,
            fix: 'Install it on that machine.',
            command: d.package.install,
          },
      installed: v.found,
      managed: false,
      onDemand: false,
      ...(v.version ? { version: v.version } : {}),
    };
  }

  // ---- the provider's program ------------------------------------------------------------

  /** The program that talks to the provider: the copy that came with the wrapper, else the user's own. */
  private program(d: BackendDescriptor, wrapperHere: boolean): Program | undefined {
    const cli = d.providerCli;
    if (!cli) return undefined;
    const p = this.pinned(d);
    if (p && wrapperHere)
      for (const template of cli.shipped ?? []) {
        const path = join(
          this.wrappers!.dirOf(p),
          'node_modules',
          ...template
            .replaceAll('{platform}', this.platform)
            .replaceAll('{arch}', this.o.arch ?? process.arch)
            .replaceAll('{exe}', this.platform === 'win32' ? '.exe' : '')
            .split('/'),
        );
        if (existsSync(path))
          return /\.[cm]?js$/.test(path)
            ? { command: 'node', args: [path], shipped: true }
            : { command: path, args: [], shipped: true };
      }
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(cli.bin) || !this.onPath(cli.bin)) return undefined;
    const [command, args] = onPathCommand(cli.bin, [], this.platform);
    return { command, args: [...args], shipped: false };
  }

  private async programCheck(
    d: BackendDescriptor,
    program: Program | undefined,
    wrapper: { installed: boolean; managed: boolean },
  ): Promise<{ check?: BackendCheck; version?: string }> {
    const cli = d.providerCli;
    if (!cli) return {};
    const base = { id: 'program', label: cli.name };
    // Only a backend that says where its own copy is can miss it; for the others the user's tool is a courtesy.
    const ships = !!cli.shipped?.length;
    if (!program) {
      if (!ships) return {};
      if (wrapper.managed && !wrapper.installed)
        return { check: { ...base, state: 'pending', detail: 'Comes with the connection above' } };
      if (!wrapper.managed)
        return {
          check: { ...base, state: 'unknown', detail: `${cli.bin} is not on this machine's PATH` },
        };
      return {
        check: {
          ...base,
          state: 'problem',
          detail: `The copy of ${cli.name} for this kind of machine was not installed with it`,
          fix: 'npm could not fetch it. Remove the wrappers folder under Krama’s home, then install it again from here.',
        },
      };
    }
    const r = await this.run(
      program.command,
      [...program.args, ...(cli.versionArgs ?? ['--version'])],
      { timeoutMs: PROBE_MS, env: this.env },
    );
    const version =
      r.code === 0 ? VERSION_IN_TEXT.exec(`${r.stdout}\n${r.stderr}`)?.[0] : undefined;
    if (r.code !== 0 && program.shipped)
      return {
        check: {
          ...base,
          state: 'problem',
          detail: `${cli.name} does not start: ${(r.stderr || r.stdout).trim().split('\n')[0] || `exit ${r.code}`}`,
        },
      };
    return {
      check: {
        ...base,
        state: 'ok',
        detail:
          (version ?? 'installed') +
          (program.shipped ? ', comes with the connection above' : ', your own installation'),
      },
      ...(version ? { version } : {}),
    };
  }

  // ---- what else it needs ------------------------------------------------------------------

  /** The descriptor's other prerequisites: Python, git, a server that must be running. */
  private async needs(d: BackendDescriptor, installed: boolean): Promise<BackendCheck[]> {
    const others = d.prerequisites.filter(
      (p) => p.id !== 'wrapper' && p.kind !== 'account' && !p.optional,
    );
    if (!others.length) return [];
    const { items } = await checkBackend(
      { ...d, prerequisites: others, env: [] },
      {
        run: async ([command, ...args]) => {
          const r = await this.run(...onPathCommand(command!, args, this.platform), {
            timeoutMs: PROBE_MS,
            env: this.env,
          });
          return {
            ok: r.code === 0,
            output: r.code === 127 ? 'not found' : `${r.stdout}${r.stderr}`,
          };
        },
        get: this.o.get ?? nodeProber.get,
      },
      { platform: this.platform },
    );
    return items.flatMap((i) => {
      const p = others.find((x) => x.id === i.id)!;
      // Node is what this very program runs on; it is only worth a line when it is missing for the wrapper.
      if (i.ok && p.id === 'node') return [];
      const link = i.fix && /^https?:\/\/\S+$/.test(i.fix);
      return [
        {
          id: i.id,
          label: p.description,
          state: i.ok ? ('ok' as const) : ('problem' as const),
          detail: i.ok
            ? p.kind === 'service'
              ? 'It answers'
              : 'Found'
            : p.kind === 'service'
              ? `Nothing answers at ${'url' in p.check ? p.check.url : 'its address'}`
              : `Not found on this machine${installed ? '' : ', and needed to install it'}`,
          ...(!i.ok && i.fix
            ? link
              ? { fix: `Get it from ${i.fix}` }
              : /^(brew|apt|winget) /.test(i.fix)
                ? { fix: 'Install it on that machine.', command: i.fix }
                : { fix: i.fix }
            : {}),
        },
      ];
    });
  }

  // ---- sign-in -------------------------------------------------------------------------------

  private async signInCheck(
    d: BackendDescriptor,
    program: Program | undefined,
    wrapper: { installed: boolean; managed: boolean },
  ): Promise<{ check: BackendCheck; signedIn: boolean | 'unknown' }> {
    const base = { id: 'sign-in', label: 'Sign-in' };
    const s = d.signIn;
    const env = agentEnv(d, this.env);
    // A key in the environment is what the agent would use, before any login.
    const key = d.auth?.modes
      .filter((m) => m.env.length > 0 && m.env.every((name) => env[name]))
      .map((m) => m.env[0]!)[0];
    if (key)
      return {
        check: {
          ...base,
          state: 'ok',
          detail: `${key} is set on this machine. It was not tried`,
        },
        signedIn: true,
      };
    const help = s?.help ? { fix: s.help } : {};
    // A backend with no login of its own needs a key, and there is none here.
    if (d.auth && !d.auth.modes.some((m) => m.mode === 'subscriptionLogin'))
      return {
        check: { ...base, state: 'problem', detail: 'No key is set on this machine', ...help },
        signedIn: false,
      };
    const unknown = (detail: string) => ({
      check: { ...base, state: 'unknown' as const, detail, ...help },
      signedIn: 'unknown' as const,
    });
    if (!s?.check) return unknown(`Krama cannot tell whether ${d.label} is signed in`);
    const later = {
      check: {
        ...base,
        state: 'pending' as const,
        detail: 'Checked once the connection is installed',
        ...help,
      },
      signedIn: 'unknown' as const,
    };
    let said: string | undefined;
    if ('probe' in s.check) {
      const p = this.pinned(d);
      if (!p) return unknown(`Krama cannot tell whether ${d.label} is signed in`);
      if (!wrapper.installed) return later;
      const r = await this.run('node', ['--input-type=module', '-e', COPILOT_PROBE], {
        cwd: join(this.wrappers!.dirOf(p), 'node_modules', p.name),
        env,
        timeoutMs: PROBE_MS * 2,
      });
      said = r.stdout.includes('SIGNED_IN')
        ? 'in'
        : r.stdout.includes('SIGNED_OUT')
          ? 'out'
          : undefined;
    } else {
      if (!program) return wrapper.managed && !wrapper.installed ? later : unknown('Not checked');
      const r = await this.run(program.command, [...program.args, ...s.check.args], {
        env,
        timeoutMs: PROBE_MS,
      });
      const text = `${r.stdout}\n${r.stderr}`;
      said = new RegExp(s.check.signedOut, 'm').test(text)
        ? 'out'
        : new RegExp(s.check.signedIn, 'm').test(text)
          ? 'in'
          : undefined;
    }
    if (said === 'in') {
      this.signedInUntil.set(d.id, Date.now() + SIGNED_IN_MS);
      return { check: { ...base, state: 'ok', detail: 'Signed in' }, signedIn: true };
    }
    this.signedInUntil.delete(d.id);
    if (said === undefined) return unknown(`${d.label} did not say whether it is signed in`);
    const command = this.loginCommand(d, program);
    return {
      check: {
        ...base,
        state: 'problem',
        detail: 'Not signed in on this machine',
        ...help,
        ...(command ? { command } : {}),
      },
      signedIn: false,
    };
  }

  /** The command that signs in, with the home folder left as a variable: a path here can be shown on another machine. */
  private loginCommand(d: BackendDescriptor, program: Program | undefined): string | undefined {
    const login = d.signIn?.login;
    if (!login) return undefined;
    const cli = d.providerCli;
    if (cli && this.onPath(cli.bin)) return [cli.bin, ...login].join(' ');
    if (!program?.shipped) return undefined;
    const home = this.env['HOME'] ?? this.env['USERPROFILE'];
    const words = [program.command, ...program.args].map((w) => {
      if (/^[A-Za-z0-9._-]+$/.test(w)) return w;
      return `"${home && w.startsWith(home) ? `$HOME${w.slice(home.length)}` : w}"`;
    });
    // PowerShell needs `&` before a quoted program.
    const call = this.platform === 'win32' && words[0]!.startsWith('"') ? ['&'] : [];
    return [...call, ...words, ...login].join(' ');
  }
}

function configOf(spec: RuntimeSpawnSpec): Record<string, unknown> | undefined {
  if (!spec.baseConfig) return undefined;
  if ('json' in spec.baseConfig) return spec.baseConfig.json;
  try {
    return JSON.parse(readFileSync(join(spec.baseConfig.dir, 'config.json'), 'utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return undefined; // the start itself says what is wrong with it
  }
}

/** Whether an agent would sign in with the machine's login: it states no other way and brings no credential of its own. */
function usesLogin(d: BackendDescriptor, spec: RuntimeSpawnSpec): boolean {
  const { authMode, secrets = {}, options = {} } = spec.definition.backend;
  const modes = d.auth?.modes ?? [];
  if ((authMode ?? d.auth?.default) !== 'subscriptionLogin') return false;
  if (modes.some((m) => m.env.some((name) => name in secrets))) return false;
  const section = {
    ...(configOf(spec)?.[d.providerKey] as Record<string, unknown> | undefined),
    ...options,
  };
  return !modes.some((m) => m.options.some((key) => section[key.split('.')[0]!] !== undefined));
}

const clip = (s: string, max = 500): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const clipped = (c: BackendCheck): BackendCheck => ({
  ...c,
  label: clip(c.label, 200),
  ...(c.detail ? { detail: clip(c.detail) } : {}),
  ...(c.fix ? { fix: clip(c.fix) } : {}),
  ...(c.command ? { command: clip(c.command, 1000) } : {}),
});
