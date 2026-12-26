import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { updateDocument, type JsonDocument } from '@kramahq/engine';
import { Git, GitError, redactUrls } from './git.js';
import type { FileChange } from './repo.js';

/** Where an agent directory lives in git, as a pack writes it (`repo@ref#dir`). */
export interface SourceRef {
  url: string;
  ref: string;
  path: string;
}

export type RefKind = 'tag' | 'branch' | 'commit';

/** One pinned source in `lock.json`: what was asked for, and the commit it was resolved to. */
export interface LockEntry {
  url: string;
  ref: string;
  path: string;
  refKind: RefKind;
  sha: string;
  resolvedAt: string;
  /** The commit (or tag) passed `git verify-*` against the person's keyring when it was pinned. */
  verified?: boolean;
}

/** A tag the remote now points somewhere else than where it first did. */
export interface MovedTag {
  tag: string;
  was: string;
  now: string;
}

export type SourceEvent =
  | { type: 'source.fetched'; url: string; heads: number; tags: number }
  | { type: 'source.pinned'; entry: LockEntry; changed: boolean }
  | {
      type: 'source.refused';
      url: string;
      reason: 'not_allowed' | 'moved_tag' | 'unsigned' | 'not_found';
      detail: string;
    }
  | { type: 'source.moved_tag'; url: string; moved: MovedTag[] };

export interface SourcesOptions {
  /** Where mirrors, work trees and `lock.json` live. */
  root: string;
  /**
   * Where the pins are kept instead of `lock.json`, for servers that share them. Mirrors and work trees are then only a
   * cache: what is pinned is fetched again, to the same commit, by a server that does not have it.
   */
  lock?: JsonDocument<LockFile>;
  git?: Git;
  /**
   * Remotes that may be used, as patterns over `host/owner/repo` where `*` matches any run of characters
   * (`github.com/acme/*`). Empty or absent allows every remote, which suits local use.
   */
  allow?: readonly string[];
  /**
   * Directories of this installation whose repositories are its own (what people author here). A repository under one
   * is a source like any other, pinned and read the same way, but it is never refused by the allow-list or asked to be
   * signed: it did not come from anywhere. An entry that ends with `://` is a scheme: every address with it is one.
   */
  local?: readonly string[];
  /**
   * Where to fetch a remote from when this installation keeps a clone of it (a repository it writes to itself): the
   * directory of that clone, or nothing for any other remote. Such a remote is fetched from the clone and never over the
   * network here, so a commit made on this installation can be read before it has been pushed, and no credential for the
   * remote is needed to read it. It was chosen by an administrator, so it is not asked of the allow-list or to be signed.
   */
  origin?: (url: string) => string | undefined;
  /**
   * Reads from the clone `origin` names, where that clone is itself a copy of what is kept elsewhere: it is brought up to
   * date before `read` runs and does not change under it. Absent: the clone is simply read.
   */
  hold?: <T>(url: string, read: () => Promise<T>) => Promise<T>;
  /** Every pinned commit (or tag) must pass `git verify-commit` or `verify-tag` with the person's own keyring. */
  requireSigned?: boolean;
  /** Told after each step, for the audit. A listener that throws never breaks the step. */
  onEvent?: (e: SourceEvent) => void;
  now?: () => Date;
}

/** What `lock.json` holds. */
export interface LockFile {
  version: 1;
  sources: Record<string, LockEntry>;
}

const LOCK = 'lock.json';
const SHORT_SHA = /^[0-9a-f]{7,40}$/;

/** `https://github.com/Acme/Repo.git`, `git@github.com:acme/repo`, `ssh://git@host/x` -> `github.com/acme/repo`. */
export function normalizeRemote(url: string): string {
  let u = redactUrls(url.trim());
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(u);
  if (scp) u = `${scp[1]}/${scp[2]}`;
  u = u.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/]+@/, '');
  return u
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** Whether a remote passes an allow-list. */
export function remoteAllowed(url: string, allow: readonly string[] | undefined): boolean {
  if (!allow || allow.length === 0) return true;
  const n = normalizeRemote(url);
  return allow.some((p) => {
    const re = new RegExp(
      `^${p
        .toLowerCase()
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')}$`,
    );
    return re.test(n);
  });
}

const sourceKey = (s: SourceRef): string => `${s.url}@${s.ref}${s.path ? `#${s.path}` : ''}`;
const mirrorName = (url: string, own: boolean): string =>
  `${createHash('sha256')
    // An address of this installation's own scheme keeps the scheme, so no remote's name can come out the same.
    .update(own ? url : normalizeRemote(url))
    .digest('hex')
    .slice(0, 16)}.git`;

const locks = new Map<string, Promise<unknown>>();
async function exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

const noSuchRef = (src: SourceRef): string =>
  src.ref === 'HEAD'
    ? `${normalizeRemote(src.url)} has no default branch. Name a branch, a tag or a commit`
    : `${normalizeRemote(src.url)} has no tag, branch or commit "${src.ref}"`;

/**
 * Other people's repositories, used the way ADR-0015 says: a bare mirror per remote (fetch only), a read-only work tree per
 * pinned commit, and `lock.json` saying which commit each `repo@ref#dir` resolved to. Branches are fetched as they move;
 * tags are fetched into a namespace of their own and copied in only when new, so a tag that is later moved on the remote
 * is seen and refused instead of silently replacing the one that was trusted.
 */
export class Sources {
  private readonly git: Git;
  private readonly opts: SourcesOptions;
  private readonly now: () => Date;

  private constructor(opts: SourcesOptions) {
    this.opts = opts;
    this.git = opts.git ?? new Git();
    this.now = opts.now ?? (() => new Date());
  }

  static async open(opts: SourcesOptions): Promise<Sources> {
    await mkdir(join(opts.root, 'mirrors'), { recursive: true });
    await mkdir(join(opts.root, 'worktrees'), { recursive: true });
    return new Sources(opts);
  }

  private emit(e: SourceEvent): void {
    try {
      this.opts.onEvent?.(e);
    } catch {
      /* a listener's trouble is not ours */
    }
  }

  /** Whether an address has a scheme that means a repository of this installation. */
  private ownScheme(url: string): boolean {
    return (this.opts.local ?? []).some((l) => l.endsWith('://') && url.startsWith(l));
  }
  private mirrorDir = (url: string): string =>
    join(this.opts.root, 'mirrors', mirrorName(url, this.ownScheme(url)));
  private worktreeDir = (sha: string): string => join(this.opts.root, 'worktrees', sha);

  // ---- the lock file ------------------------------------------------------------------------------------------------

  async lockfile(): Promise<Record<string, LockEntry>> {
    if (this.opts.lock) return (await this.opts.lock.get()).value?.sources ?? {};
    try {
      const raw = JSON.parse(await readFile(join(this.opts.root, LOCK), 'utf8')) as {
        sources?: Record<string, LockEntry>;
      };
      return raw.sources ?? {};
    } catch {
      return {};
    }
  }

  /**
   * Changes pins, starting from what is pinned now: another install (or another server's) may have added one since this
   * one looked, and it stays.
   */
  private changeLock(change: (sources: Record<string, LockEntry>) => void): Promise<void> {
    const next = (had: Record<string, LockEntry>): LockFile => {
      const all = { ...had };
      change(all);
      const sources = Object.fromEntries(
        Object.entries(all).sort(([a], [b]) => a.localeCompare(b)),
      );
      return { version: 1, sources };
    };
    const { lock } = this.opts;
    if (lock) return updateDocument(lock, (v) => next(v?.sources ?? {}));
    const file = join(this.opts.root, LOCK);
    return exclusive(`lock:${file}`, async () => {
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next(await this.lockfile()), null, 2)}\n`);
      await rename(tmp, file);
    });
  }

  // ---- policy -------------------------------------------------------------------------------------------------------

  /** Whether a source is a repository under one of this installation's own directories (`local`). */
  isLocal(url: string): boolean {
    if (this.ownScheme(url)) return true;
    const roots = (this.opts.local ?? []).filter((l) => !l.endsWith('://'));
    // An address with a scheme, or `user@host:path`, is somewhere else by definition.
    if (
      roots.length === 0 ||
      /^[a-z][a-z0-9+.-]+:\/\//i.test(url) ||
      /^[^@/\\\s]+@[^:/\s]+:/.test(url)
    )
      return false;
    const norm = (p: string) => resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const at = norm(url);
    return roots.some((r) => at.startsWith(`${norm(r)}/`));
  }

  /** The clone this installation keeps of a remote, when it keeps one (`origin`). */
  private kept(url: string): string | undefined {
    try {
      return this.opts.origin?.(url) || undefined;
    } catch {
      return undefined;
    }
  }

  private async allow(url: string): Promise<void> {
    if (this.isLocal(url) || this.kept(url) || remoteAllowed(url, this.opts.allow)) return;
    // A clone this server has not got yet is still the one to read from.
    if (this.opts.hold && (await this.opts.hold(url, async () => this.kept(url)))) return;
    const detail = `${normalizeRemote(url)} is not in the list of allowed sources`;
    this.emit({ type: 'source.refused', url: redactUrls(url), reason: 'not_allowed', detail });
    throw new GitError('refused', detail);
  }

  // ---- the mirror ---------------------------------------------------------------------------------------------------

  /** Git over SSH must fail rather than ask for a passphrase on a terminal nobody is watching. */
  private async remoteEnv(): Promise<Record<string, string>> {
    if (process.env['GIT_SSH_COMMAND'] || process.env['GIT_SSH']) return {};
    const configured = await this.git.text(['config', '--get', 'core.sshCommand']).catch(() => '');
    return configured ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
  }

  private async ensureMirror(url: string): Promise<string> {
    const dir = this.mirrorDir(url);
    if (
      await stat(join(dir, 'HEAD')).then(
        () => true,
        () => false,
      )
    )
      return dir;
    await mkdir(dir, { recursive: true });
    await this.git.run(['init', '-q', '--bare'], { cwd: dir });
    await this.git.run(['config', 'core.longpaths', 'true'], { cwd: dir });
    return dir;
  }

  /**
   * Brings the mirror up to date. Branches follow the remote. Tags are fetched into `refs/remote-tags/` and a tag is copied
   * to `refs/tags/` only when the mirror has not seen it before; one that differs from what was trusted is reported.
   */
  async fetch(url: string): Promise<{ moved: MovedTag[] }> {
    await this.allow(url);
    // The clone is held before the mirror: whoever reads the clone already may be waiting for the mirror.
    const hold = this.opts.hold ?? ((_url, read) => read());
    return hold(url, () => this.fetchInto(url));
  }

  private fetchInto(url: string): Promise<{ moved: MovedTag[] }> {
    return exclusive(`mirror:${this.mirrorDir(url)}`, async () => {
      if (this.ownScheme(url) && !this.kept(url))
        throw new GitError('not_found', `${url} is not a repository of this installation any more`);
      const dir = await this.ensureMirror(url);
      const env = await this.remoteEnv();
      try {
        await this.git.run(
          [
            'fetch',
            '-q',
            '--prune',
            '--no-tags',
            this.kept(url) ?? url,
            '+refs/heads/*:refs/heads/*',
            '+refs/tags/*:refs/remote-tags/*',
          ],
          { cwd: dir, env },
        );
      } catch (e) {
        if (e instanceof GitError && (e.code === 'not_found' || e.code === 'auth_failed'))
          this.emit({
            type: 'source.refused',
            url: redactUrls(url),
            reason: 'not_found',
            detail: e.message,
          });
        throw e;
      }
      const seen = await this.tagMap(dir, 'refs/remote-tags');
      const known = await this.tagMap(dir, 'refs/tags');
      const moved: MovedTag[] = [];
      let created = 0;
      for (const [tag, now] of seen) {
        const was = known.get(tag);
        if (!was) {
          // Trust on first sight: the first commit a tag names is the one it is held to.
          await this.git.run(['update-ref', `refs/tags/${tag}`, now], { cwd: dir });
          created++;
        } else if (was !== now) moved.push({ tag, was, now });
      }
      const heads = (
        await this.git.text(['for-each-ref', '--format=%(refname)', 'refs/heads'], { cwd: dir })
      )
        .split('\n')
        .filter(Boolean).length;
      this.emit({ type: 'source.fetched', url: redactUrls(url), heads, tags: created });
      if (moved.length > 0) this.emit({ type: 'source.moved_tag', url: redactUrls(url), moved });
      return { moved };
    });
  }

  /** tag name -> the commit it names, for the refs under `prefix`. */
  private async tagMap(dir: string, prefix: string): Promise<Map<string, string>> {
    const out = await this.git.run(
      ['for-each-ref', '--format=%(refname)%09%(*objectname)%09%(objectname)', prefix],
      { cwd: dir },
    );
    const map = new Map<string, string>();
    for (const line of out.split('\n').filter(Boolean)) {
      const [ref, peeled, plain] = line.split('\t');
      map.set(ref!.slice(prefix.length + 1), (peeled || plain)!);
    }
    return map;
  }

  /** The commit a ref names in the mirror, and what kind of ref it is. Tags win over branches, as git's own lookup does. */
  private async lookup(
    dir: string,
    ref: string,
  ): Promise<{ sha: string; kind: RefKind } | undefined> {
    const try_ = async (name: string): Promise<string | undefined> =>
      this.git
        .text(['rev-parse', '--verify', '--quiet', `${name}^{commit}`], { cwd: dir })
        .catch(() => undefined);
    const tag = await try_(`refs/tags/${ref}`);
    if (tag) return { sha: tag, kind: 'tag' };
    const branch = await try_(`refs/heads/${ref}`);
    if (branch) return { sha: branch, kind: 'branch' };
    if (SHORT_SHA.test(ref)) {
      const sha = await try_(ref);
      if (sha && (ref.length === 40 ? sha === ref : sha.startsWith(ref)))
        return { sha, kind: 'commit' };
    }
    return undefined;
  }

  /**
   * What a source's ref names. `HEAD` is the remote's own default branch: the mirror fetches branches and tags only, and
   * its own HEAD says nothing about the remote's, so the remote is asked.
   */
  private async find(src: SourceRef): Promise<{ sha: string; kind: RefKind } | undefined> {
    const dir = this.mirrorDir(src.url);
    if (src.ref !== 'HEAD') return this.lookup(dir, src.ref);
    const said = await this.git.text(
      ['ls-remote', '--symref', this.kept(src.url) ?? src.url, 'HEAD'],
      { cwd: dir, env: await this.remoteEnv() },
    );
    const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(said)?.[1];
    if (branch) return this.lookup(dir, branch);
    // A HEAD that is on no branch names a commit.
    const sha = /^([0-9a-f]{40})\tHEAD$/m.exec(said)?.[1];
    return sha ? this.lookup(dir, sha) : undefined;
  }

  // ---- resolving and pinning ----------------------------------------------------------------------------------------

  /** A read-only work tree of a pinned commit, made once and kept. */
  private async ensureWorktree(url: string, sha: string): Promise<string> {
    const dir = this.worktreeDir(sha);
    // The files as they are in git, whatever this machine's settings are: they may be sent to an agent on another system.
    const asIs = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf'];
    const marker = `${dir}.as-is`;
    const there = (path: string) =>
      stat(path).then(
        () => true,
        () => false,
      );
    return exclusive(`worktree:${sha}`, async () => {
      if (await there(join(dir, '.git'))) {
        if (await there(marker)) return dir;
        // Made by an earlier version, with this machine's line ends: written again in place, once.
        await this.git.run(['read-tree', 'HEAD'], { cwd: dir });
        await this.git.run([...asIs, 'checkout-index', '-q', '-f', '-a'], { cwd: dir });
        await writeFile(marker, '');
        return dir;
      }
      await rm(dir, { recursive: true, force: true });
      const mirror = this.mirrorDir(url);
      await this.git.run(['worktree', 'prune'], { cwd: mirror }).catch(() => undefined);
      await this.git.run([...asIs, 'worktree', 'add', '-q', '--detach', '--force', dir, sha], {
        cwd: mirror,
      });
      await writeFile(marker, '');
      return dir;
    });
  }

  /** The folder (or file) a source names in the work tree of a commit. It is always one inside that work tree. */
  private async folder(
    src: { url: string; path: string },
    sha: string,
  ): Promise<{ dir: string; checkout: string }> {
    const worktree = await this.ensureWorktree(src.url, sha);
    const dir = join(worktree, src.path);
    const outside = (from: string, to: string) => {
      const rel = relative(from, to);
      return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
    };
    // A path that is not there is said by whoever reads it.
    const real = await realpath(dir).catch(() => undefined);
    if (outside(worktree, dir) || (real && outside(await realpath(worktree), real)))
      throw new GitError(
        'refused',
        `${src.path} is not a folder inside ${redactUrls(normalizeRemote(src.url))}`,
      );
    return { dir, checkout: worktree };
  }

  private async verifySigned(
    url: string,
    found: { sha: string; kind: RefKind },
    ref: string,
  ): Promise<void> {
    const dir = this.mirrorDir(url);
    const args =
      found.kind === 'tag' &&
      (await this.git
        .text(['cat-file', '-t', `refs/tags/${ref}`], { cwd: dir })
        .catch(() => '')) === 'tag'
        ? ['verify-tag', `refs/tags/${ref}`]
        : ['verify-commit', found.sha];
    try {
      await this.git.run(args, { cwd: dir });
    } catch {
      const detail = `${normalizeRemote(url)}@${ref} is not signed by a key in your keyring, and signed sources are required`;
      this.emit({ type: 'source.refused', url: redactUrls(url), reason: 'unsigned', detail });
      throw new GitError('refused', detail);
    }
  }

  /**
   * Pins a source and gives its work tree. A source already in the lock file is used as pinned, with no network (that is
   * the offline cache); pass `update` to look at the remote again and move the pin to what the ref names now.
   */
  async resolve(
    src: SourceRef,
    o: { update?: boolean } = {},
  ): Promise<{
    entry: LockEntry;
    dir: string;
    /** The whole work tree `dir` is in. */
    checkout: string;
    changed: boolean;
    moved: MovedTag[];
  }> {
    await this.allow(src.url);
    const key = sourceKey(src);
    const locked = (await this.lockfile())[key];

    if (locked && !o.update) {
      await this.ensureCommit(src.url, locked.sha);
      const at = await this.folder(src, locked.sha);
      return { entry: locked, ...at, changed: false, moved: [] };
    }

    const { found, moved } = await this.locate(src);
    const entry: LockEntry = {
      url: src.url,
      ref: src.ref,
      path: src.path,
      refKind: found.kind,
      sha: found.sha,
      resolvedAt: this.now().toISOString(),
      ...(this.opts.requireSigned ? { verified: true } : {}),
    };
    const at = await this.folder(src, found.sha);
    const changed = locked?.sha !== found.sha;
    const pinned = changed ? entry : { ...locked!, resolvedAt: entry.resolvedAt };
    await this.changeLock((all) => void (all[key] = pinned));
    this.emit({ type: 'source.pinned', entry: pinned, changed });
    return { entry: pinned, ...at, changed, moved };
  }

  /**
   * Looks at the remote and says which commit `ref` names now: fetches the mirror, refuses a tag that has moved, and checks
   * the signature when signed sources are required. It pins nothing.
   */
  private async locate(
    src: SourceRef,
  ): Promise<{ found: { sha: string; kind: RefKind }; moved: MovedTag[] }> {
    const { moved } = await this.fetch(src.url);
    const found = await this.find(src);
    if (!found) {
      const detail = noSuchRef(src);
      this.emit({ type: 'source.refused', url: redactUrls(src.url), reason: 'not_found', detail });
      throw new GitError('not_found', detail);
    }
    // A tag that moved on the remote is not followed. The pin stays on what the tag first named.
    const movedHere = moved.find((m) => m.tag === src.ref);
    if (movedHere) {
      const detail = `The tag ${src.ref} on ${normalizeRemote(src.url)} now points at ${movedHere.now.slice(0, 12)}, not ${movedHere.was.slice(0, 12)} where it first did. A published tag does not move; this is refused.`;
      this.emit({ type: 'source.refused', url: redactUrls(src.url), reason: 'moved_tag', detail });
      throw new GitError('refused', detail);
    }
    if (this.opts.requireSigned && !this.isLocal(src.url) && !this.kept(src.url))
      await this.verifySigned(src.url, found, src.ref);
    return { found, moved };
  }

  /** Looks at a source without pinning it: the commit it names now, and a work tree of that commit. For previews. */
  async peek(src: SourceRef): Promise<{
    sha: string;
    refKind: RefKind;
    dir: string;
    checkout: string;
    moved: MovedTag[];
  }> {
    await this.allow(src.url);
    const { found, moved } = await this.locate(src);
    const at = await this.folder(src, found.sha);
    return { sha: found.sha, refKind: found.kind, ...at, moved };
  }

  /**
   * The work tree of an exact commit of a source, whatever its ref is now: for loading what is installed. The commit is
   * fetched only if the mirror does not have it.
   */
  async at(src: { url: string; path: string }, sha: string): Promise<string> {
    await this.allow(src.url);
    await this.ensureCommit(src.url, sha);
    return (await this.folder(src, sha)).dir;
  }

  /**
   * Makes a pinned commit available in the mirror, from the remote when the mirror lacks it. A remote that is gone, or
   * that no longer has the commit, is said with what was being looked for: nothing else can stand in for it.
   */
  private async ensureCommit(url: string, sha: string): Promise<void> {
    const mirror = this.mirrorDir(url);
    const have = async (): Promise<boolean> =>
      (await stat(join(mirror, 'HEAD')).then(
        () => true,
        () => false,
      )) && this.git.ok(['cat-file', '-e', `${sha}^{commit}`], { cwd: mirror }).catch(() => false);
    if (await have()) return;
    const from = this.isLocal(url) ? redactUrls(url) : normalizeRemote(url);
    const missing = `The pinned commit ${sha.slice(0, 12)} of ${from} is not on this server`;
    try {
      await this.fetch(url);
    } catch (e) {
      if (!(e instanceof GitError) || e.code === 'refused') throw e;
      throw new GitError(e.code, `${missing}, and it could not be fetched: ${e.message}`, e.stderr);
    }
    if (await have()) return;
    // A branch that was rewritten no longer leads to it, but many hosts still hand out a commit asked for by its id.
    if (!this.isLocal(url) && !this.kept(url))
      await this.git
        .run(['fetch', '-q', '--no-tags', url, sha], { cwd: mirror, env: await this.remoteEnv() })
        .catch(() => undefined);
    if (!(await have()))
      throw new GitError('not_found', `${missing}, and the repository does not have it any more`);
  }

  /** Every pin as it is now, to go back to with `undo` if what was pinned turns out not to be wanted. */
  snapshot(): Promise<Record<string, LockEntry>> {
    return this.lockfile();
  }

  /** Puts the pins of these sources back to a snapshot, dropping the ones made since. Every other pin is left as it is. */
  async undo(snapshot: Record<string, LockEntry>, srcs: readonly SourceRef[]): Promise<void> {
    await this.changeLock((all) => {
      for (const key of srcs.map(sourceKey))
        if (snapshot[key]) all[key] = snapshot[key];
        else delete all[key];
    });
  }

  /** The pins held for these sources, for keeping a snapshot to come back to. Sources that are not pinned are left out. */
  async pinned(srcs: readonly SourceRef[]): Promise<LockEntry[]> {
    const lock = await this.lockfile();
    return srcs.flatMap((s) => (lock[sourceKey(s)] ? [lock[sourceKey(s)]!] : []));
  }

  /**
   * Puts pins back exactly as they were (a rollback): each commit is made available again, from the mirror or, if the mirror
   * lacks it, from the remote, and the lock file takes the entries. Nothing is looked up by ref, so a ref that has moved
   * since does not matter.
   */
  async restore(entries: readonly LockEntry[]): Promise<void> {
    for (const e of entries) {
      await this.allow(e.url);
      await this.ensureCommit(e.url, e.sha);
      await this.ensureWorktree(e.url, e.sha);
    }
    await this.changeLock((all) => {
      for (const e of entries) all[sourceKey(e)] = e;
    });
    for (const e of entries) this.emit({ type: 'source.pinned', entry: e, changed: true });
  }

  /** What an update would change, without moving the pin: the pinned commit, the commit the ref names now, and the files between. */
  async preview(
    src: SourceRef,
  ): Promise<{ from?: string; to: string; changes: FileChange[]; moved: MovedTag[] }> {
    await this.allow(src.url);
    const from = (await this.lockfile())[sourceKey(src)]?.sha;
    const { moved } = await this.fetch(src.url);
    const found = await this.find(src);
    if (!found) throw new GitError('not_found', noSuchRef(src));
    const changes =
      from && from !== found.sha ? await this.changes(src.url, from, found.sha, src.path) : [];
    return { ...(from ? { from } : {}), to: found.sha, changes, moved };
  }

  /** Files that differ between two commits of a mirror, limited to a directory when given. */
  async changes(url: string, from: string, to: string, path = ''): Promise<FileChange[]> {
    const out = await this.git.run(
      ['diff', '--name-status', '-z', '-M', from, to, '--', ...(path ? [path] : [])],
      { cwd: this.mirrorDir(url) },
    );
    const parts = out.split('\0').filter(Boolean);
    const changes: FileChange[] = [];
    for (let i = 0; i < parts.length;) {
      const s = parts[i++]!;
      if (s[0] === 'R') {
        const old = parts[i++]!;
        changes.push({ status: 'renamed', path: parts[i++]!, from: old });
      } else
        changes.push({
          status:
            s[0] === 'A' ? 'added' : s[0] === 'M' ? 'modified' : s[0] === 'D' ? 'deleted' : 'other',
          path: parts[i++]!,
        });
    }
    return changes;
  }

  /** The shape the pack loader's `resolveGit` expects: where the agent directory is, and the commit it was pinned at. */
  resolveGit = async (src: SourceRef): Promise<{ dir: string; sha: string; checkout: string }> => {
    const r = await this.resolve(src);
    return { dir: r.dir, sha: r.entry.sha, checkout: r.checkout };
  };
}
