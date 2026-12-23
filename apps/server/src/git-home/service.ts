import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  ActorRef,
  GitHomeAutoRetry,
  GitHomeDiff,
  GitHomePush,
  GitHomeRepository,
  GitHomeWrite,
  SetGitHomeRepository,
} from '@kramahq/contract';
import {
  Git,
  GitError,
  looksBinary,
  normalizeRemote,
  redactUrls,
  scanText,
  type Person,
} from '@kramahq/git';
import { LiveDocument, retryOnConflict, type JsonDocument } from '@kramahq/engine';
import { fileDocument } from '../documents.js';
import { DiskRepositories, type OwnRepository, type Repositories } from '../repositories.js';
import { isReadOnlySource, readOnlyReason } from '../official-source.js';

/** Something asked of the git home that is refused, with the problem the API answers. */
export class GitHomeError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict' | 'validation_failed' | 'precondition_failed',
    message: string,
  ) {
    super(message);
    this.name = 'GitHomeError';
  }
}

/** A repository as it is kept in the organisation's settings file. It names a secret; it never holds one. */
interface Stored {
  name: string;
  url: string;
  branch: string;
  credential?: string;
  default: boolean;
  /** How the last push went. `reason` is words for a person, with anything secret taken out. */
  lastPush?: {
    ok: boolean;
    at: string;
    reason?: string;
    /** How many pushes were tried by themselves since a person last asked for one, for the server that tries next. */
    attempts?: number;
  };
  pushedAt?: string;
  updatedBy?: string;
  updatedAt?: string;
}

/** What the settings hold. */
export interface GitHomeSettings {
  version: 1;
  repositories?: Stored[];
}

export interface GitHomeOptions {
  /** The organisation's own directory for this: its settings file and one clone for each repository. */
  dir: string;
  /**
   * The settings, when they are not `home.json` in `dir`: a document that other servers read and change too. Pushes are
   * then tried again by whichever server is there to do it.
   */
  settings?: JsonDocument<GitHomeSettings>;
  /** What keeps the clones. Default: they are only in `dir`. */
  repositories?: Repositories;
  git?: Git;
  /** The value of one of the organisation's secrets, by name. Used for a push and a fetch, and kept nowhere. */
  secret: (name: string) => Promise<string | undefined>;
  /** The names of the organisation's secrets, to refuse a credential that does not exist. Absent: not checked. */
  secretNames?: () => Promise<string[]>;
  /** Whether this instance may use a remote at all (the operator's list of allowed sources). */
  allowed?: (url: string) => boolean;
  /** Accept a `file://` address. For tests: a repository on this machine could be another organisation's. */
  allowLocal?: boolean;
  /**
   * Addresses that are never a repository of the git home: the official source of reviewed agents and packs
   * (docs/official-source-design.md). The release's upstream is refused whatever this says.
   */
  readOnly?: (url: string) => boolean;
  /** Told a secret's value so it is masked wherever text is recorded. */
  mask?: (value: string) => void;
  audit?: (
    kind: string,
    actor: ActorRef,
    subject: { type: string; id: string },
    detail: Record<string, unknown>,
  ) => Promise<void>;
  now?: () => Date;
  /**
   * How long the network may take, in all, for one push (fetch, join, push, and the second try) or for the fetch before
   * a write. Both run inside an HTTP request. Default 45 s.
   */
  networkMs?: number;
  /**
   * Trying a push that did not reach the remote again by itself: how long to wait before each try, longest last. After
   * the last one it stops and a person retries. `false`: never by itself. Default `RETRY_DELAYS_MS`.
   */
  retry?: false | { delaysMs?: readonly number[] };
}

/** How long the app waits before each push it tries again by itself: from half a minute to an hour, then it stops. */
export const RETRY_DELAYS_MS: readonly number[] = [
  30_000,
  60_000,
  2 * 60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
  60 * 60_000,
];

/** Who a push tried again by itself is by: the app. A merge it has to make carries this name. */
const RETRIER = {
  person: { name: 'Krama', email: 'krama@krama.local' },
  actor: { type: 'system' as const, id: 'git-home-retry' },
};

/** One file of a directory of the git home, by its path inside the directory. */
export interface HomeFile {
  path: string;
  bytes: Buffer;
}

/** One thing to keep in a repository: a directory, and every file it holds afterwards. */
export interface HomeWrite {
  /** The repository's name in the settings. Absent: the default one. */
  repository?: string | undefined;
  /** `agents/<name>/<backend>` or `packs/<name>`. Nothing outside it is touched. */
  dir: string;
  files: readonly { path: string; content: Buffer | string }[];
  message: string;
  /**
   * The directory is new: when it already holds something else the write is refused, so one agent is never written over
   * another of the same name. A directory that already holds exactly these files is fine (the same thing, kept twice).
   */
  create?: boolean;
  /** What to say when `create` is refused. */
  taken?: string;
  /** Say what would change and write nothing: the answer has `preview` and no new commit. */
  preview?: boolean;
}

/** An agent directory found in a repository of the git home, with its config as it is at the newest commit. */
export interface HomeAgentFiles {
  repository: string;
  url: string;
  dir: string;
  /** The newest commit that changed the directory. */
  sha: string;
  name: string;
  backend: string;
  config: Record<string, unknown>;
}

const FILE = 'home.json';
const REPO_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const NETWORK_MS = 45_000;
const MAX_PATCH = 200_000;
/** How often a server looks for commits that another one made and did not get to push. */
const LOOK_EVERY_MS = 5 * 60_000;

/** What is left of a deadline for the next network step; none left is a timeout, said as one. */
function left(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new GitError('timeout', 'The remote took too long to answer');
  return ms;
}

/** The directory an agent has in a repository of the git home: the layout the reviewed agents already use. */
export const homeAgentDir = (name: string, backend: string): string => `agents/${name}/${backend}`;
/** The directory a pack has in a repository of the git home. */
export const homePackDir = (name: string): string => `packs/${name}`;

const identity = (p: Person) => ({
  GIT_AUTHOR_NAME: p.name,
  GIT_AUTHOR_EMAIL: p.email,
  GIT_COMMITTER_NAME: p.name,
  GIT_COMMITTER_EMAIL: p.email,
});

const isSsh = (url: string): boolean => /^ssh:\/\//i.test(url) || /^[^@/\s]+@[^:/\s]+:/.test(url);

const BEARER = /^bearer\s+/i;

/** The secret parts of a credential's value: the whole, the password of a `user:password`, a bearer token. */
function secretParts(value: string): string[] {
  if (BEARER.test(value)) return [value, value.replace(BEARER, '')];
  const colon = value.indexOf(':');
  return colon >= 0 ? [value, value.slice(colon + 1)] : [value];
}

/**
 * What git is given to authenticate over https: a header for this repository's address only, passed in the environment
 * of the one command. It is never written to a config file, never part of the address and never an argument, so it is
 * in no file, no log line and no process listing. A value with a colon is `user:password` (GitLab `oauth2:<token>`,
 * Bitbucket `x-token-auth:<token>`); `Bearer <token>` is sent as a bearer token (Azure DevOps with a Microsoft Entra
 * token); any other is a token sent as `x-access-token:<token>` (GitHub). Configuration the operator already passes in
 * the environment (`GIT_CONFIG_COUNT`) is kept: the header is added after it.
 */
export function credentialEnv(
  url: string,
  value: string,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const header = BEARER.test(value)
    ? `Authorization: Bearer ${value.replace(BEARER, '').trim()}`
    : `Authorization: Basic ${Buffer.from(value.includes(':') ? value : `x-access-token:${value}`, 'utf8').toString('base64')}`;
  const have = Number(base['GIT_CONFIG_COUNT'] ?? 0);
  const n = Number.isInteger(have) && have > 0 ? have : 0;
  return {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: `http.${url}.extraHeader`,
    [`GIT_CONFIG_VALUE_${n}`]: header,
  };
}

/** Text that may be shown and recorded: no credential in an address, and none of the values given, in any form. */
export function scrub(text: string, values: readonly string[]): string {
  let out = redactUrls(text);
  for (const v of values) {
    const forms = secretParts(v);
    if (!BEARER.test(v)) {
      const pair = v.includes(':') ? v : `x-access-token:${v}`;
      forms.push(pair, Buffer.from(pair, 'utf8').toString('base64'));
    }
    for (const form of forms.filter((f) => f.length >= 4).sort((a, b) => b.length - a.length))
      out = out.split(form).join('***');
  }
  return out.replace(/(Authorization:\s*)(Basic|Bearer)\s+\S+/gi, '$1$2 ***');
}

/**
 * The address of a repository of the git home, checked. It is https or ssh, and it holds no user name, no password and
 * no query: a credential is named as a secret and never written into an address, which ends up in pack files.
 */
export function checkHomeUrl(raw: string, o: { allowLocal?: boolean } = {}): string {
  const url = raw.trim();
  const refuse = (message: string): never => {
    throw new GitHomeError('validation_failed', message);
  };
  if (!url || /\s/.test(url)) refuse('That is not the address of a git repository.');
  if (/^[^@/\s:]+@[^:/\s]+:[^\s]+$/.test(url) && !url.includes('://')) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return refuse('That is not the address of a git repository. Use an https or ssh address.');
  }
  if (parsed.protocol === 'file:' && o.allowLocal) return url;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:')
    refuse('Use an https or ssh address of a repository this organisation can write to.');
  if (parsed.search || parsed.hash) refuse('The address of a repository has no "?" and no "#".');
  if (parsed.protocol === 'https:' && (parsed.username || parsed.password))
    refuse(
      'That address holds a user name or a token. Take it out of the address, keep the token as a secret, and name that secret here.',
    );
  if (parsed.password) refuse('That address holds a password. Take it out of the address.');
  return url;
}

/**
 * The git home of one organisation: the repositories its administrators named, where what its people make in the app is
 * kept. A repository is shared and holds many agents and many packs, each in a directory of its own, so writing one
 * commits that directory and nothing else. Krama keeps a clone of each repository; a write is a commit in that clone by
 * the person who confirmed it, and sending it to the remote is a step of its own whose outcome is kept and shown.
 *
 * What never happens: a push is never forced; a commit is never rewritten (what the remote has is joined with a merge, so
 * a commit a pack pinned keeps its id); a failed push never loses a commit; and no credential is written to a file, an
 * address, a log or the record.
 */
export class GitHome {
  private readonly git: Git;
  private readonly now: () => Date;
  private readonly networkMs: number;
  /** The settings as they were last read. Replaced whole, never changed in place. */
  private repos: readonly Stored[] = [];
  private live!: LiveDocument<GitHomeSettings>;
  private readonly kept: Repositories;
  private looking?: ReturnType<typeof setInterval>;
  private resuming: Promise<void> = Promise.resolve();
  private agentsKept = new Map<string, { head: string; agents: HomeAgentFiles[] }>();
  /** The commit that last changed a directory as of a commit: it never changes, so it is kept. */
  private lastKept = new Map<string, string>();
  /** The pushes being tried again by themselves, by repository. Told from the clone again at each start. */
  private retries = new Map<
    string,
    {
      attempts: number;
      nextAt?: string;
      stopped: boolean;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private closed = false;

  private constructor(private readonly o: GitHomeOptions) {
    this.git = o.git ?? new Git();
    this.now = o.now ?? (() => new Date());
    this.networkMs = o.networkMs ?? NETWORK_MS;
    this.kept = o.repositories ?? new DiskRepositories();
  }

  static async open(o: GitHomeOptions): Promise<GitHome> {
    const home = new GitHome(o);
    const settings =
      o.settings ?? fileDocument<GitHomeSettings>(join(o.dir, FILE), { mode: 0o600 });
    home.live = await LiveDocument.open(settings, (v) => {
      home.repos = Array.isArray(v?.repositories) ? v.repositories : [];
      // Whether trying stopped is for the settings to say: a person may have asked for a push on another server.
      if (o.settings)
        for (const [name, r] of home.retries) if (r.stopped) home.retries.delete(name);
    });
    if (!o.settings) await home.resume();
    else {
      // The clones may have to be fetched from where they are kept, which nobody should wait for here.
      const look = () => void (home.resuming = home.resuming.then(() => home.resume()));
      look();
      home.looking = setInterval(look, LOOK_EVERY_MS);
      home.looking.unref();
    }
    return home;
  }

  /** The version of the settings this answers from. */
  get version(): string {
    return this.live.version;
  }

  /** Takes in what another server changed in the settings. Whether there was anything. */
  refresh(): Promise<boolean> {
    return this.live.refresh();
  }

  /** Changes the settings from what they are now, however often another server gets there first. */
  private async settle(change: (repos: readonly Stored[]) => Stored[]): Promise<void> {
    await retryOnConflict(async () => {
      await this.live.refresh();
      const from = this.live.version;
      const next = change(this.repos).sort((a, b) => a.name.localeCompare(b.name));
      await this.live.save({ version: 1, repositories: next }, from);
    });
  }

  // ---- trying the push again by itself --------------------------------------------------------------------------------

  private get delays(): readonly number[] {
    if (this.o.retry === false) return [];
    return this.o.retry?.delaysMs ?? RETRY_DELAYS_MS;
  }

  /**
   * What was committed and not pushed when the last process stopped is tried again: it is told from each clone (commits
   * the remote does not have), not from anything written down, so nothing is missed and nothing is tried twice. With
   * several servers each looks now and then for what one that is gone left behind; how many tries there were is in the
   * settings, and before each try a server sees whether another one made it (`push`).
   */
  private async resume(): Promise<void> {
    if (!this.delays.length) return;
    for (const repo of this.repos) {
      if (this.closed || this.retries.has(repo.name)) continue;
      const state = await this.pushState(repo).catch(() => undefined);
      if (state && state.ahead > 0) this.schedule(repo.name, repo.lastPush?.attempts ?? 0);
    }
  }

  /** The next push to try by itself, after `done` were tried; past the last, it stops and says so. */
  private schedule(name: string, done: number): void {
    const had = this.retries.get(name);
    if (had?.timer) clearTimeout(had.timer);
    if (this.closed || !this.delays.length) return void this.retries.delete(name);
    const delay = this.delays[done];
    // The last push there was when this one is planned: when there is another by then, someone else tried meanwhile.
    const after = this.repos.find((r) => r.name === name)?.lastPush?.at;
    if (delay === undefined) {
      this.retries.set(name, { attempts: done, stopped: true });
      return;
    }
    const timer = setTimeout(() => {
      const r = this.retries.get(name);
      if (!r || r.timer !== timer || this.closed) return;
      r.attempts = done + 1;
      delete r.timer;
      delete r.nextAt;
      void this.push(name, RETRIER, {
        auto: true,
        ...(this.o.settings ? { planned: { after } } : {}),
      }).catch(() => {
        // The repository was taken away, or this instance is stopping: there is nothing more to try. Where other servers
        // have a part in it, whichever looks next finds what is left.
        this.retries.delete(name);
      });
    }, delay);
    timer.unref?.();
    this.retries.set(name, {
      attempts: done,
      nextAt: new Date(this.now().getTime() + delay).toISOString(),
      stopped: false,
      timer,
    });
  }

  private retryOf(repo: Stored): GitHomeAutoRetry | undefined {
    const r = this.retries.get(repo.name);
    if (!r) {
      // Another server is at it, or was until it stopped.
      const attempts = repo.lastPush?.attempts;
      const max = this.delays.length;
      return attempts === undefined || !max
        ? undefined
        : { attempts, max, stopped: attempts >= max };
    }
    return {
      attempts: r.attempts,
      max: this.delays.length,
      ...(r.nextAt ? { nextAt: r.nextAt } : {}),
      stopped: r.stopped,
    };
  }

  /** Resolves when looking for what is left to push has ended. After `close`, it does not start again. */
  settled(): Promise<void> {
    return this.resuming;
  }

  /** Stops trying anything by itself. What was committed stays, and the next start picks it up. */
  close(): void {
    this.closed = true;
    clearInterval(this.looking);
    for (const r of this.retries.values()) if (r.timer) clearTimeout(r.timer);
    this.retries.clear();
  }

  // ---- the settings ---------------------------------------------------------------------------------------------------

  private own(url: string): OwnRepository {
    const name = createHash('sha256').update(normalizeRemote(url)).digest('hex').slice(0, 16);
    return { kind: 'git-home', name, dir: join(this.o.dir, 'repos', name) };
  }

  private cloneDir(url: string): string {
    return this.own(url).dir;
  }

  /** The clone of a repository as it was last kept, or nothing when nothing was ever written to it. */
  private async clone(repo: Stored): Promise<string | undefined> {
    const own = this.own(repo.url);
    await this.kept.fresh(own);
    return existsSync(join(own.dir, '.git')) ? own.dir : undefined;
  }

  /** Reads from the clone kept of a remote, when it is one of this organisation's: brought up to date first. */
  async hold<T>(url: string, read: () => Promise<T>): Promise<T> {
    const n = normalizeRemote(url);
    const repo = this.repos.find((r) => normalizeRemote(r.url) === n);
    if (repo) await this.kept.fresh(this.own(repo.url));
    return read();
  }

  /** Changes a repository as the only one doing so, by its settings as they are once it is this one's turn. */
  private alone<T>(name: string | undefined, work: (repo: Stored) => Promise<T>): Promise<T> {
    const was = this.writable(name);
    return this.kept.change(this.own(was.url), async () => {
      if (this.o.settings) await this.refresh();
      const repo = this.writable(was.name);
      if (this.cloneDir(repo.url) !== this.cloneDir(was.url))
        throw new GitHomeError(
          'conflict',
          `The address of ${was.name} was changed meanwhile. Try again.`,
        );
      return work(repo);
    });
  }

  /** The clone kept of a remote, when it is one of this organisation's home repositories and something was written. */
  cloneOf(url: string): string | undefined {
    const n = normalizeRemote(url);
    const repo = this.repos.find((r) => normalizeRemote(r.url) === n);
    if (!repo) return undefined;
    const dir = this.cloneDir(repo.url);
    return existsSync(join(dir, '.git')) ? dir : undefined;
  }

  /** Whether there is a repository to write to. */
  get configured(): boolean {
    return this.repos.length > 0;
  }

  private stored(name: string | undefined): Stored {
    if (name === undefined) {
      const repo = this.repos.find((r) => r.default) ?? this.repos[0];
      if (!repo)
        throw new GitHomeError(
          'conflict',
          'This organisation has no git home yet. An administrator names a repository under Settings first.',
        );
      return repo;
    }
    const repo = REPO_NAME.test(name) ? this.repos.find((r) => r.name === name) : undefined;
    if (!repo) throw new GitHomeError('not_found', `There is no repository called ${name} here`);
    return repo;
  }

  /** Whether an address is the official source (or the release's upstream), which is read and never written. */
  private readOnly(url: string): boolean {
    return isReadOnlySource(url, undefined) || (this.o.readOnly?.(url) ?? false);
  }

  /**
   * A repository to commit to or push to. One saved before its address became the official source is refused here, so
   * the app never writes there whatever its settings file says.
   */
  private writable(name: string | undefined): Stored {
    const repo = this.stored(name);
    if (this.readOnly(repo.url))
      throw new GitHomeError('validation_failed', readOnlyReason(repo.url));
    return repo;
  }

  async list(): Promise<GitHomeRepository[]> {
    const out: GitHomeRepository[] = [];
    for (const r of [...this.repos].sort((a, b) => a.name.localeCompare(b.name)))
      out.push(await this.view(r));
    return out;
  }

  async get(name: string): Promise<GitHomeRepository> {
    return this.view(this.stored(name));
  }

  private async view(r: Stored): Promise<GitHomeRepository> {
    const push = await this.pushState(r);
    const retry = push.ahead > 0 ? this.retryOf(r) : undefined;
    return {
      name: r.name,
      url: redactUrls(r.url),
      branch: r.branch,
      ...(r.credential ? { credential: r.credential } : {}),
      default: r.default,
      push: retry ? { ...push, retry } : push,
      ...(r.updatedBy ? { updatedBy: r.updatedBy } : {}),
      ...(r.updatedAt ? { updatedAt: r.updatedAt } : {}),
    };
  }

  async set(name: string, req: SetGitHomeRepository, by: ActorRef): Promise<GitHomeRepository> {
    if (!REPO_NAME.test(name))
      throw new GitHomeError(
        'validation_failed',
        'A repository is named with lowercase letters, digits and hyphens.',
      );
    const url = checkHomeUrl(req.url, { ...(this.o.allowLocal ? { allowLocal: true } : {}) });
    if (this.readOnly(url)) throw new GitHomeError('validation_failed', readOnlyReason(url));
    if (this.o.allowed && !/^file:/i.test(url) && !this.o.allowed(url))
      throw new GitHomeError(
        'validation_failed',
        `${normalizeRemote(url)} is not in this instance's list of allowed sources, so nothing kept there could be read back. Ask whoever runs this instance to allow it.`,
      );
    // An address that changes leaves the old clone behind, so nobody may be writing to it.
    const old = this.repos.find((r) => r.name === name);
    if (old && normalizeRemote(old.url) !== normalizeRemote(url))
      await this.kept.change(this.own(old.url), () => this.place(name, url, req, by));
    else await this.place(name, url, req, by);
    return this.view(this.stored(name));
  }

  private async place(
    name: string,
    url: string,
    req: SetGitHomeRepository,
    by: ActorRef,
  ): Promise<void> {
    if (this.o.settings) await this.refresh();
    const have = this.repos.find((r) => r.name === name);
    const unique = (repos: readonly Stored[]): void => {
      const other = repos.find(
        (r) => r.name !== name && normalizeRemote(r.url) === normalizeRemote(url),
      );
      if (other)
        throw new GitHomeError(
          'conflict',
          `That repository is already here under the name ${other.name}.`,
        );
    };
    unique(this.repos);
    const credential =
      req.credential === null ? undefined : (req.credential?.trim() ?? have?.credential);
    if (credential && isSsh(url))
      throw new GitHomeError(
        'validation_failed',
        'A secret is used for an https address. An ssh address uses the key of the machine Krama runs on, so name no secret for it.',
      );
    if (credential && this.o.secretNames) {
      const names = await this.o.secretNames().catch(() => undefined);
      if (names && !names.includes(credential))
        throw new GitHomeError(
          'validation_failed',
          `This organisation has no secret called ${credential}. Add it under Credentials first, then name it here.`,
        );
    }
    if (have && normalizeRemote(have.url) !== normalizeRemote(url)) {
      const state = await this.pushState(have);
      if (state.ahead > 0)
        throw new GitHomeError(
          'conflict',
          `${name} holds ${state.ahead === 1 ? 'a commit' : `${state.ahead} commits`} that ${state.ahead === 1 ? 'was' : 'were'} not pushed to the address it has now. Push first, then change the address.`,
        );
    }
    const sameAddress = !!have && normalizeRemote(have.url) === normalizeRemote(url);
    let next!: Stored;
    await this.settle((repos) => {
      unique(repos);
      const now = repos.find((r) => r.name === name);
      const makeDefault = req.default === true || repos.length === 0 || (now?.default ?? false);
      next = {
        name,
        url,
        branch: req.branch?.trim() || now?.branch || 'main',
        ...(credential ? { credential } : {}),
        default: makeDefault,
        ...(sameAddress && now?.lastPush ? { lastPush: now.lastPush } : {}),
        ...(sameAddress && now?.pushedAt ? { pushedAt: now.pushedAt } : {}),
        updatedBy: by.id,
        updatedAt: this.now().toISOString(),
      };
      return [
        ...repos
          .filter((r) => r.name !== name)
          .map((r) => (makeDefault ? { ...r, default: false } : r)),
        next,
      ];
    });
    await this.o.audit?.(
      'git_home.repository_set',
      by,
      { type: 'git_home_repository', id: name },
      {
        url: redactUrls(url),
        branch: next.branch,
        default: next.default,
        // The name of the secret, never its value.
        ...(credential ? { credential } : {}),
      },
    );
  }

  async remove(name: string, by: ActorRef): Promise<void> {
    const was = this.stored(name);
    await this.kept.change(this.own(was.url), async () => {
      if (this.o.settings) await this.refresh();
      const repo = this.stored(name);
      const state = await this.pushState(repo);
      if (state.ahead > 0)
        throw new GitHomeError(
          'conflict',
          `${name} holds ${state.ahead === 1 ? 'a commit' : `${state.ahead} commits`} that ${state.ahead === 1 ? 'was' : 'were'} not pushed. Push first, so nothing that was made is lost.`,
        );
      await this.settle((repos) => {
        const left = repos.filter((r) => r.name !== name);
        return left.some((r) => r.default) || !left[0]
          ? left
          : [{ ...left[0], default: true }, ...left.slice(1)];
      });
      const retry = this.retries.get(name);
      if (retry?.timer) clearTimeout(retry.timer);
      this.retries.delete(name);
      await this.o.audit?.(
        'git_home.repository_removed',
        by,
        { type: 'git_home_repository', id: name },
        { url: redactUrls(repo.url) },
      );
    });
  }

  // ---- the clone ------------------------------------------------------------------------------------------------------

  private rev(dir: string, ref: string): Promise<string | undefined> {
    return this.git
      .text(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: dir })
      .then(
        (s) => s || undefined,
        () => undefined,
      );
  }

  private async ensureClone(repo: Stored): Promise<string> {
    const dir = this.cloneDir(repo.url);
    if (!existsSync(join(dir, '.git'))) {
      await mkdir(dir, { recursive: true });
      await this.git.run(['init', '-q', '-b', repo.branch], { cwd: dir });
      // The same bytes on every machine, and paths longer than Windows' default are fine.
      for (const [k, v] of [
        ['core.autocrlf', 'false'],
        ['core.longpaths', 'true'],
        ['core.safecrlf', 'false'],
      ] as const)
        await this.git.run(['config', k, v], { cwd: dir });
      await this.git.run(['remote', 'add', 'origin', repo.url], { cwd: dir });
      return dir;
    }
    const url = await this.git.text(['remote', 'get-url', 'origin'], { cwd: dir }).catch(() => '');
    if (url !== repo.url)
      await this.git.run(['remote', url ? 'set-url' : 'add', 'origin', repo.url], { cwd: dir });
    // A write that stopped half way leaves nothing behind for the next one to commit by accident.
    if (await this.rev(dir, 'HEAD')) {
      await this.git.run(['merge', '--abort'], { cwd: dir }).catch(() => undefined);
      await this.git.run(['reset', '-q', '--hard'], { cwd: dir });
      await this.git.run(['clean', '-fdq'], { cwd: dir });
    }
    const branch = await this.git
      .text(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: dir })
      .catch(() => '');
    // The branch was changed in the settings: what was committed moves to the branch of that name.
    if (branch !== repo.branch)
      await this.git.run(['checkout', '-q', '-B', repo.branch], { cwd: dir });
    return dir;
  }

  /** What to add to git's environment to reach the remote, and the values that must never be shown. */
  private async remoteEnv(
    repo: Stored,
  ): Promise<{ env: Record<string, string>; hidden: string[] }> {
    const env: Record<string, string> = {};
    const hidden: string[] = [];
    if (isSsh(repo.url)) {
      // Git over SSH must fail rather than ask for a passphrase on a terminal nobody is watching. An ssh command the
      // operator configured (`core.sshCommand`, for a key of its own or a known_hosts file) is used as it is.
      if (
        !process.env['GIT_SSH_COMMAND'] &&
        !process.env['GIT_SSH'] &&
        !(await this.git.text(['config', '--get', 'core.sshCommand']).catch(() => ''))
      )
        env['GIT_SSH_COMMAND'] = 'ssh -o BatchMode=yes';
      return { env, hidden };
    }
    if (!repo.credential) return { env, hidden };
    const value = await this.o.secret(repo.credential).catch(() => undefined);
    if (!value)
      throw new GitHomeError(
        'conflict',
        `The secret ${repo.credential} that this repository is pushed with was not found, or could not be read. Add it under Credentials, or name another one.`,
      );
    for (const part of secretParts(value)) if (part.length >= 4) this.o.mask?.(part);
    hidden.push(value);
    return { env: { ...env, ...credentialEnv(repo.url, value) }, hidden };
  }

  /**
   * Brings in what the remote has. A clone with nothing of its own starts from the remote; one that is only behind moves
   * forward; one that has diverged is joined with a merge, so no commit on either side is rewritten or lost. Two people
   * who changed the same file is a conflict: the merge is undone and said, and nothing is overwritten.
   */
  private async bringIn(
    repo: Stored,
    dir: string,
    env: Record<string, string>,
    by: Person,
    deadline: number,
  ): Promise<void> {
    const tracking = `refs/remotes/origin/${repo.branch}`;
    try {
      await this.git.run(
        ['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${repo.branch}:${tracking}`],
        { cwd: dir, env, timeoutMs: left(deadline) },
      );
    } catch (e) {
      // A repository with nothing in it yet, or no such branch yet: there is nothing to bring in.
      if (e instanceof GitError && /couldn't find remote ref/i.test(e.stderr)) return;
      throw e;
    }
    const theirs = await this.rev(dir, tracking);
    if (!theirs) return;
    const ours = await this.rev(dir, 'HEAD');
    if (!ours) {
      await this.git.run(['reset', '-q', '--hard', theirs], { cwd: dir });
      return;
    }
    if (ours === theirs) return;
    if (await this.git.ok(['merge-base', '--is-ancestor', theirs, ours], { cwd: dir })) return;
    try {
      await this.git.run(
        [
          'merge',
          '-q',
          '--no-edit',
          '--allow-unrelated-histories',
          '-m',
          `Join what ${normalizeRemote(repo.url)} has`,
          theirs,
        ],
        { cwd: dir, env: identity(by) },
      );
    } catch (e) {
      await this.git.run(['merge', '--abort'], { cwd: dir }).catch(() => undefined);
      await this.git.run(['reset', '-q', '--hard', ours], { cwd: dir }).catch(() => undefined);
      throw new GitError(
        'conflict',
        'The remote has changes to the same files as what was committed here, and they could not be joined',
        e instanceof GitError ? e.stderr : '',
      );
    }
  }

  private async pushState(repo: Stored): Promise<GitHomePush> {
    const dir = await this.clone(repo);
    const head = dir ? await this.rev(dir, 'HEAD') : undefined;
    if (!dir || !head) return { state: 'empty', ahead: 0 };
    const remote = await this.rev(dir, `refs/remotes/origin/${repo.branch}`);
    const ahead = Number(
      await this.git
        .text(['rev-list', '--count', remote ? `${remote}..HEAD` : 'HEAD'], { cwd: dir })
        .catch(() => '0'),
    );
    const failed = ahead > 0 && repo.lastPush?.ok === false;
    return {
      state: ahead === 0 ? 'pushed' : failed ? 'push_failed' : 'committed_not_pushed',
      ...(failed && repo.lastPush?.reason ? { reason: repo.lastPush.reason } : {}),
      ahead,
      head,
      ...(repo.lastPush ? { attemptedAt: repo.lastPush.at } : {}),
      ...(repo.pushedAt ? { pushedAt: repo.pushedAt } : {}),
    };
  }

  // ---- writing --------------------------------------------------------------------------------------------------------

  /**
   * Keeps one directory in a repository: after this the directory holds exactly `files`, in one commit by the person, and
   * nothing outside the directory changed. A directory that already holds exactly this makes no commit, and the commit
   * that last changed it is the answer. Nothing is sent anywhere: `push` does that.
   */
  async write(
    w: HomeWrite,
    by: { person: Person; actor: ActorRef },
  ): Promise<Omit<GitHomeWrite, 'push'> & { preview?: GitHomeDiff }> {
    this.writable(w.repository);
    const parts = dirParts(w.dir);
    const files = w.files.map((f) => {
      const path = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      if (
        !path ||
        path.includes('\0') ||
        /^([a-zA-Z]:)?\//.test(path) ||
        path.split('/').some((p) => p === '' || p === '.' || p === '..' || p === '.git')
      )
        throw new GitHomeError('validation_failed', `${f.path} is not a path inside ${w.dir}`);
      const bytes = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : f.content;
      // What is kept in git is read by everyone who can read the repository: a credential is refused, with where it is.
      if (!looksBinary(bytes) && bytes.length <= 1024 * 1024) {
        const found = scanText(path, bytes.toString('utf8'));
        if (found.length)
          throw new GitHomeError(
            'validation_failed',
            `This looks like a credential, so nothing was committed: ${path}. Name a secret instead; a secret's value never goes into git.`,
          );
      }
      return { path, bytes };
    });
    if (files.length === 0)
      throw new GitHomeError('validation_failed', `There is nothing to keep in ${w.dir}`);
    return this.alone(w.repository, async (repo) => {
      const dir = await this.ensureClone(repo);
      if (w.preview) {
        // What the write would change, said by git, and then nothing of it is left behind.
        const from = await this.git
          .text(['log', '-1', '--format=%H', '--', w.dir], { cwd: dir })
          .catch(() => '');
        const target = join(dir, ...parts);
        await rm(target, { recursive: true, force: true, maxRetries: 3 });
        for (const f of files) {
          const at = join(target, ...f.path.split('/'));
          await mkdir(dirname(at), { recursive: true });
          await writeFile(at, f.bytes);
        }
        try {
          await this.git.run(['add', '-A', '--', w.dir], { cwd: dir });
          return {
            repository: repo.name,
            url: redactUrls(repo.url),
            dir: w.dir,
            sha: from,
            committed: false,
            preview: await this.diffOf(dir, ['--cached'], from, 'preview', w.dir),
          };
        } finally {
          await this.git.run(['reset', '-q', '--hard'], { cwd: dir }).catch(() => undefined);
          await this.git.run(['clean', '-fdq'], { cwd: dir }).catch(() => undefined);
        }
      }
      // Starting from what the remote has keeps the history in one line when it can be. When the remote cannot be reached
      // the commit is made all the same: it is kept here, and the push says what is wrong.
      try {
        const { env } = await this.remoteEnv(repo);
        await this.bringIn(repo, dir, env, by.person, Date.now() + this.networkMs);
      } catch {
        /* said by the push */
      }
      const had =
        w.create && (await this.rev(dir, 'HEAD'))
          ? (await this.git.text(['ls-tree', '--name-only', 'HEAD', '--', w.dir], { cwd: dir })) !==
            ''
          : false;
      const target = join(dir, ...parts);
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
      for (const f of files) {
        const at = join(target, ...f.path.split('/'));
        await mkdir(dirname(at), { recursive: true });
        await writeFile(at, f.bytes);
      }
      await this.git.run(['add', '-A', '--', w.dir], { cwd: dir });
      const same = await this.git.ok(['diff', '--cached', '--quiet', '--', w.dir], { cwd: dir });
      if (had && !same) {
        await this.git.run(['reset', '-q', '--hard'], { cwd: dir });
        await this.git.run(['clean', '-fdq'], { cwd: dir });
        throw new GitHomeError(
          'conflict',
          w.taken ?? `The git home already holds something else at ${w.dir}. Choose another name.`,
        );
      }
      if (same) {
        const last = await this.git
          .text(['log', '-1', '--format=%H', '--', w.dir], { cwd: dir })
          .catch(() => '');
        if (last)
          return {
            repository: repo.name,
            url: redactUrls(repo.url),
            dir: w.dir,
            sha: last,
            committed: false,
          };
      }
      await this.git.run(
        ['commit', '-q', ...(same ? ['--allow-empty'] : []), '-m', w.message, '--', w.dir],
        { cwd: dir, env: identity(by.person) },
      );
      const sha = (await this.rev(dir, 'HEAD'))!;
      await this.kept.keep(this.own(repo.url));
      this.agentsKept.delete(repo.name);
      await this.o.audit?.(
        'git_home.committed',
        by.actor,
        { type: 'git_home_repository', id: repo.name },
        { url: redactUrls(repo.url), dir: w.dir, sha, message: w.message },
      );
      return { repository: repo.name, url: redactUrls(repo.url), dir: w.dir, sha, committed: true };
    });
  }

  /**
   * Sends what was committed to the remote and says how it went. What the remote has is fetched and joined first, and the
   * push is an ordinary one: a remote that moved in between is fetched and joined once more, and never overwritten. A
   * push that fails is an answer and not an error: the commits stay where they are and it can be tried again.
   */
  async push(
    name: string | undefined,
    by: { person: Person; actor: ActorRef },
    o: { auto?: boolean; planned?: { after: string | undefined } } = {},
  ): Promise<GitHomeRepository> {
    const { name: called } = this.writable(name);
    const done = await this.alone(called, async (repo) => {
      const before = await this.pushState(repo);
      if (before.state === 'empty') return undefined;
      // Another server got to it since this try was planned: what is left, if anything, waits its turn again.
      if (o.planned && (before.ahead === 0 || repo.lastPush?.at !== o.planned.after))
        return before.ahead;
      const dir = await this.ensureClone(repo);
      const at = this.now().toISOString();
      let hidden: string[] = [];
      let outcome: { ok: true } | { ok: false; reason: string };
      // One deadline for the whole push, however many network steps it takes: it answers an HTTP request.
      const deadline = Date.now() + this.networkMs;
      try {
        const remote = await this.remoteEnv(repo);
        hidden = remote.hidden;
        const send = async () => {
          await this.bringIn(repo, dir, remote.env, by.person, deadline);
          await this.git.run(['push', '-q', 'origin', `HEAD:refs/heads/${repo.branch}`], {
            cwd: dir,
            env: remote.env,
            timeoutMs: left(deadline),
          });
        };
        try {
          await send();
        } catch (e) {
          // Someone pushed between the fetch and the push: bring that in and send once more.
          if (!(e instanceof GitError) || e.code !== 'refused') throw e;
          await send();
        }
        // The remote has it now, whatever the fetch settings of the clone say.
        await this.git.run(
          ['update-ref', `refs/remotes/origin/${repo.branch}`, (await this.rev(dir, 'HEAD'))!],
          { cwd: dir },
        );
        outcome = { ok: true };
      } catch (e) {
        outcome = { ok: false, reason: scrub(pushProblem(e), hidden) };
      }
      // What the remote has now is part of the clone: kept before anything says it was pushed.
      await this.kept.keep(this.own(repo.url));
      const attempts = o.auto ? (repo.lastPush?.attempts ?? 0) + 1 : 0;
      await this.settle((repos) =>
        repos.map((r) =>
          r.name === repo.name
            ? {
                ...r,
                lastPush: {
                  ok: outcome.ok,
                  at,
                  ...(outcome.ok ? {} : { reason: outcome.reason }),
                  ...(this.o.settings && !outcome.ok ? { attempts } : {}),
                },
                ...(outcome.ok ? { pushedAt: at } : {}),
              }
            : r,
        ),
      );
      const stored = this.repos.find((r) => r.name === repo.name);
      const after = { push: await this.pushState(stored ?? repo) };
      await this.o.audit?.(
        outcome.ok ? 'git_home.pushed' : 'git_home.push_failed',
        by.actor,
        { type: 'git_home_repository', id: repo.name },
        {
          url: redactUrls(repo.url),
          branch: repo.branch,
          head: after.push.head,
          commits: before.ahead,
          ...(o.auto ? { automatic: true } : {}),
          ...(outcome.ok ? {} : { reason: outcome.reason }),
        },
      );
      return after.push.ahead;
    });
    // A push that did not get everything to the remote is tried again by itself, waiting longer each time; one a person
    // asked for starts that over.
    if (done === undefined || done === 0) {
      const r = this.retries.get(called);
      if (r?.timer) clearTimeout(r.timer);
      this.retries.delete(called);
    } else {
      const tried = this.o.settings
        ? this.repos.find((r) => r.name === called)?.lastPush?.attempts
        : this.retries.get(called)?.attempts;
      this.schedule(called, o.auto ? (tried ?? 0) : 0);
    }
    return this.view(this.stored(called));
  }

  // ---- reading --------------------------------------------------------------------------------------------------------

  /** Every agent directory in the repositories of the git home, as each is at the newest commit kept here. */
  async agents(): Promise<HomeAgentFiles[]> {
    const out: HomeAgentFiles[] = [];
    for (const repo of this.repos) {
      const dir = await this.clone(repo);
      const head = dir ? await this.rev(dir, 'HEAD') : undefined;
      if (!dir || !head) continue;
      const kept = this.agentsKept.get(repo.name);
      if (kept?.head === head) {
        out.push(...kept.agents);
        continue;
      }
      const found: HomeAgentFiles[] = [];
      const listed = await this.git
        .text(['ls-tree', '-r', '--name-only', head, '--', 'agents'], { cwd: dir })
        .catch(() => '');
      for (const file of listed.split('\n')) {
        const m = /^agents\/([^/]+)\/([^/]+)\/config\.json$/.exec(file);
        if (!m) continue;
        const at = `agents/${m[1]}/${m[2]}`;
        try {
          const config: unknown = JSON.parse(
            await this.git.run(['show', `${head}:${file}`], { cwd: dir }),
          );
          if (typeof config !== 'object' || config === null || Array.isArray(config)) continue;
          const sha = await this.git.text(['log', '-1', '--format=%H', head, '--', at], {
            cwd: dir,
          });
          found.push({
            repository: repo.name,
            url: redactUrls(repo.url),
            dir: at,
            sha,
            name: m[1]!,
            backend: m[2]!,
            config: config as Record<string, unknown>,
          });
        } catch {
          /* a config that cannot be read is not an agent to offer */
        }
      }
      this.agentsKept.set(repo.name, { head, agents: found });
      out.push(...found);
    }
    return out;
  }

  /**
   * Takes a directory out of a repository, as one commit by the person that touches nothing else. The history keeps
   * every earlier commit, so a pack that pinned one still reads it. Nothing is sent anywhere: `push` does that.
   */
  async removeDir(
    w: { repository?: string | undefined; dir: string; message: string },
    by: { person: Person; actor: ActorRef },
  ): Promise<Omit<GitHomeWrite, 'push'>> {
    const repo = this.writable(w.repository);
    dirParts(w.dir);
    // Nothing was ever written here, so there is nothing to take out (and no reason to reach the remote).
    if (!(await this.clone(repo)))
      throw new GitHomeError('not_found', `${repo.name} holds nothing at ${w.dir}`);
    return this.alone(w.repository, async (repo) => {
      const dir = await this.ensureClone(repo);
      try {
        const { env } = await this.remoteEnv(repo);
        await this.bringIn(repo, dir, env, by.person, Date.now() + this.networkMs);
      } catch {
        /* said by the push */
      }
      const held =
        (await this.rev(dir, 'HEAD')) &&
        (await this.git.text(['ls-tree', '--name-only', 'HEAD', '--', w.dir], { cwd: dir })) !== '';
      if (!held) throw new GitHomeError('not_found', `${repo.name} holds nothing at ${w.dir}`);
      await this.git.run(['rm', '-r', '-q', '--', w.dir], { cwd: dir });
      await this.git.run(['commit', '-q', '-m', w.message, '--', w.dir], {
        cwd: dir,
        env: identity(by.person),
      });
      const sha = (await this.rev(dir, 'HEAD'))!;
      await this.kept.keep(this.own(repo.url));
      this.agentsKept.delete(repo.name);
      await this.o.audit?.(
        'git_home.removed',
        by.actor,
        { type: 'git_home_repository', id: repo.name },
        { url: redactUrls(repo.url), dir: w.dir, sha, message: w.message },
      );
      return { repository: repo.name, url: redactUrls(repo.url), dir: w.dir, sha, committed: true };
    });
  }

  /** Every file of a directory at a commit (absent: the newest kept here), by its path inside the directory. */
  async readDir(
    repository: string | undefined,
    dirPath: string,
    ref = 'HEAD',
  ): Promise<{ sha: string; files: HomeFile[] }> {
    const repo = this.stored(repository);
    dirParts(dirPath);
    const clone = await this.clone(repo);
    const sha = clone ? await this.rev(clone, ref) : undefined;
    if (!clone || !sha) throw new GitHomeError('not_found', `${repo.name} has no commit ${ref}`);
    const listed = await this.git
      .text(['ls-tree', '-r', '--name-only', sha, '--', dirPath], { cwd: clone })
      .catch(() => '');
    const files: HomeFile[] = [];
    for (const path of listed.split('\n').filter(Boolean))
      files.push({
        path: path.slice(dirPath.length + 1),
        bytes: await this.git.bytes(['show', `${sha}:${path}`], { cwd: clone }),
      });
    if (!files.length)
      throw new GitHomeError('not_found', `${repo.name} holds nothing at ${dirPath}`);
    return { sha, files };
  }

  /**
   * The commit that last changed a directory, as a commit has it: whether a pack that pins `ref` has the newest of an
   * agent is whether this is the newest. Nothing when the commit is not kept here.
   */
  async lastChange(
    repository: string | undefined,
    dirPath: string,
    ref: string,
  ): Promise<string | undefined> {
    const repo = this.stored(repository);
    const key = `${repo.name}\n${ref}\n${dirPath}`;
    const kept = this.lastKept.get(key);
    if (kept) return kept;
    const clone = await this.clone(repo);
    if (!clone) return undefined;
    const sha = await this.rev(clone, ref);
    if (!sha) return undefined;
    const last = await this.git
      .text(['log', '-1', '--format=%H', sha, '--', dirPath], { cwd: clone })
      .catch(() => '');
    if (!last) return undefined;
    // A full commit id names one thing forever; a branch or a tag may move.
    if (/^[0-9a-f]{40}$/i.test(ref)) this.lastKept.set(key, last);
    return last;
  }

  /** What changed in a directory between two commits kept here. */
  async diff(
    repository: string | undefined,
    dirPath: string,
    from: string,
    to: string,
  ): Promise<GitHomeDiff> {
    const repo = this.stored(repository);
    dirParts(dirPath);
    const clone = await this.clone(repo);
    for (const ref of [from, to])
      if (!clone || !(await this.rev(clone, ref)))
        throw new GitHomeError('not_found', `${repo.name} has no commit ${ref}`);
    return this.diffOf(clone!, [from, to], from, to, dirPath);
  }

  private async diffOf(
    clone: string,
    range: readonly string[],
    from: string,
    to: string,
    dirPath: string,
  ): Promise<GitHomeDiff> {
    const names = await this.git.run(
      ['diff', '--name-status', '-z', '-M', ...range, '--', dirPath],
      {
        cwd: clone,
      },
    );
    const parts = names.split('\0').filter(Boolean);
    const files: GitHomeDiff['files'] = [];
    for (let i = 0; i < parts.length;) {
      const st = parts[i++]!;
      if (st[0] === 'R') i++;
      files.push({
        path: parts[i++]!,
        status:
          st[0] === 'A'
            ? 'added'
            : st[0] === 'M'
              ? 'modified'
              : st[0] === 'D'
                ? 'deleted'
                : st[0] === 'R'
                  ? 'renamed'
                  : 'other',
      });
    }
    const patch = await this.git.run(['diff', '--no-color', ...range, '--', dirPath], {
      cwd: clone,
    });
    return {
      from,
      to,
      files,
      patch: patch.length > MAX_PATCH ? patch.slice(0, MAX_PATCH) : patch,
      truncated: patch.length > MAX_PATCH,
    };
  }

  /** The packs kept in a repository (`packs/<name>/krama-pack.yaml`), each with the newest commit that changed it. */
  async packs(
    repository: string | undefined,
  ): Promise<{ name: string; dir: string; sha: string }[]> {
    const repo = this.stored(repository);
    const clone = await this.clone(repo);
    const head = clone ? await this.rev(clone, 'HEAD') : undefined;
    if (!clone || !head) return [];
    const listed = await this.git
      .text(['ls-tree', '-r', '--name-only', head, '--', 'packs'], { cwd: clone })
      .catch(() => '');
    const out: { name: string; dir: string; sha: string }[] = [];
    for (const file of listed.split('\n')) {
      const m = /^packs\/([^/]+)\/krama-pack\.yaml$/.exec(file);
      if (!m) continue;
      const dir = homePackDir(m[1]!);
      const sha = await this.git
        .text(['log', '-1', '--format=%H', head, '--', dir], { cwd: clone })
        .catch(() => '');
      out.push({ name: m[1]!, dir, sha });
    }
    return out;
  }

  /** The name of the repository a remote is, when it is one of this organisation's. */
  repositoryOf(url: string): string | undefined {
    const n = normalizeRemote(url);
    return this.repos.find((r) => normalizeRemote(r.url) === n)?.name;
  }

  /** Whether a directory is already kept in a repository, so a second thing is not written over the first. */
  async has(repository: string | undefined, dir: string): Promise<boolean> {
    const repo = this.stored(repository);
    const clone = await this.clone(repo);
    if (!clone) return false;
    return stat(join(clone, ...dir.split('/'))).then(
      () => true,
      () => false,
    );
  }
}

/** The segments of a directory of the git home, checked: `agents/<name>/<backend>` or `packs/<name>`, nothing else. */
function dirParts(dir: string): string[] {
  const parts = dir.split('/');
  if (
    parts.length < 2 ||
    (parts[0] !== 'agents' && parts[0] !== 'packs') ||
    !parts.every((p) => SEGMENT.test(p) && p !== '.git')
  )
    throw new GitHomeError('validation_failed', `${dir} is not a directory of the git home`);
  return parts;
}

/** Why a push did not work, in words a person can act on. */
function pushProblem(e: unknown): string {
  if (e instanceof GitHomeError) return e.message;
  if (!(e instanceof GitError)) return (e as Error).message || 'The push did not work.';
  const said = e.stderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' ');
  // BatchMode refuses a host whose key is not in known_hosts, or whose key changed: say what to do about that.
  if (/host key verification failed|remote host identification has changed/i.test(e.stderr))
    return `The ssh host key of the remote is not known on the machine Krama runs on, or it has changed. Add the host's key to known_hosts there, checked against the fingerprints the host publishes, then push again. (${said})`;
  switch (e.code) {
    case 'auth_failed':
      return `The remote did not accept the credential, or none was given. Check the secret this repository is pushed with and that it may write there. (${said})`;
    case 'not_found':
      return `The repository was not found at that address, or it cannot be reached from the machine Krama runs on. (${said})`;
    case 'conflict':
      return `${e.message}. Nothing was overwritten. Bring the two together in the repository itself, then push again.`;
    case 'refused':
      return `The remote refused the push. Nothing was forced. (${said})`;
    case 'timeout':
      return 'The remote took too long to answer. Try again.';
    case 'git_missing':
      return e.message;
    default:
      return `The push did not work. (${said || e.message})`;
  }
}
