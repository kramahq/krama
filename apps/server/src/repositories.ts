import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { OrgId } from '@kramahq/contract';
import { DocumentConflictError, type DocumentStorage, type JsonDocument } from '@kramahq/engine';
import type { Git } from '@kramahq/git';
import { orgPrefix, removeAll, type ObjectStorage } from '@kramahq/object-store';
import { oneAtATime } from './documents.js';
import type { OrgLocks } from './org-locks.js';

/** The scheme by which one of this installation's own repositories is named, whatever server and disk it is on. */
export const STUDIO_SCHEME = 'krama-studio://';

/** A git repository Krama itself writes: a pack made in the Studio, or the clone of a repository of the git home. */
export interface OwnRepository {
  kind: 'studio' | 'git-home';
  /** Its name among its kind. Part of a key, so it holds only `[a-z0-9-]`. */
  name: string;
  /** Where it is on this server's disk. */
  dir: string;
  /** Where the work trees of its drafts are, one directory for each `draft/<name>` branch. */
  drafts?: string;
}

/**
 * Keeps the repositories Krama writes, so that several servers change one at a time and each reads what the others
 * committed. Whoever uses a repository calls `fresh` first, changes it only inside `change`, and calls `keep` before
 * anything outside the repository names a commit in it.
 */
export interface Repositories {
  /** Whether the copy that counts is somewhere else than in `dir`, which is then a cache. */
  readonly durable: boolean;
  /** The names there are of a kind, or `undefined` when the disk says it. */
  names(kind: OwnRepository['kind']): Promise<string[] | undefined>;
  /** Makes `dir` hold what was last kept. Where there is no such repository, there is no `dir` afterwards. */
  fresh(r: OwnRepository): Promise<void>;
  /** Runs `work` as the only one changing the repository, from what was last kept, and keeps what it did. */
  change<T>(r: OwnRepository, work: () => Promise<T>): Promise<T>;
  /** Inside `change`: what is committed now survives this server from here on. */
  keep(r: OwnRepository): Promise<void>;
  /** Inside `change`: forgets the repository everywhere. */
  remove(r: OwnRepository): Promise<void>;
}

const removeDirs = async (r: OwnRepository): Promise<void> => {
  for (const dir of [r.drafts, r.dir])
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
};

/** Repositories that are only where they are: on this server's disk, or on one that all servers share. */
export class DiskRepositories implements Repositories {
  readonly durable = false;
  constructor(
    /** One at a time: between servers when several use this disk. Default: within this process. */
    private readonly lock: <T>(r: OwnRepository, work: () => Promise<T>) => Promise<T> = (
      r,
      work,
    ) => oneAtATime(`repository:${r.dir}`, work),
  ) {}
  async names(): Promise<undefined> {
    return undefined;
  }
  async fresh(): Promise<void> {}
  change<T>(r: OwnRepository, work: () => Promise<T>): Promise<T> {
    return this.lock(r, work);
  }
  async keep(): Promise<void> {}
  async remove(r: OwnRepository): Promise<void> {
    await removeDirs(r).catch(() => undefined);
  }
}

/** Which copy of a repository counts. */
interface Pointer {
  /** The object that holds it. */
  object: string;
  /** The one before, still there for a server that is reading it. */
  previous?: string;
  /** What the refs were, so an unchanged repository is not stored again. */
  refs: string;
  /** The branch that was checked out. */
  head: string;
  bytes: number;
  at: string;
}

interface State {
  /** The version of the pointer the local copy was compared with last, and what it said. */
  version: string;
  pointer?: Pointer | undefined;
  /** This server is changing it: what is on disk is ahead of what was kept, and is what everyone here reads. */
  changing: boolean;
}

export interface KeptRepositoriesOptions {
  orgId: OrgId;
  storage: ObjectStorage;
  documents: DocumentStorage;
  locks: OrgLocks;
  git: Git;
  /** How long a copy nothing points at is left, for a server still reading it. Default an hour. */
  graceMs?: number;
  onError?: (e: unknown, where: string) => void;
  now?: () => number;
}

/** In the repository's `.git`: the object the local copy is the same as. Absent while it is being changed. */
const MARKER = 'krama-copy';
const GRACE_MS = 60 * 60_000;
const BUNDLE_MS = 10 * 60_000;

/**
 * Repositories whose copy that counts is in object storage, each as one git bundle: every branch, draft and tag with all
 * the history they need, and none of the repository's configuration, so no remote's address and no credential is ever in
 * it. What is in a draft's files and not in a save is not kept; the Studio throws that away too.
 *
 * A document in the database says which bundle counts. A change uploads a new one under a name of its own and then moves
 * the document from the version it started at, so a crash at any point leaves the last one that was committed, and the
 * document never names a bundle that is not whole. The directory on disk is a cache of one bundle, named by a marker that
 * is taken away before the directory is changed: without it, the directory is put back to what was kept.
 */
export class KeptRepositories implements Repositories {
  readonly durable = true;
  private readonly states = new Map<string, State>();
  private readonly sweeping = new Set<Promise<void>>();
  constructor(private readonly o: KeptRepositoriesOptions) {}

  private id(r: OwnRepository): string {
    return `${r.kind}/${r.name}`;
  }
  private state(r: OwnRepository): State {
    let s = this.states.get(this.id(r));
    if (!s) this.states.set(this.id(r), (s = { version: '', changing: false }));
    return s;
  }
  private doc(r: OwnRepository): JsonDocument<Pointer> {
    return this.o.documents.document<Pointer>(this.o.orgId, `repositories/${this.id(r)}`);
  }
  private prefix(r: OwnRepository): string {
    return `${orgPrefix(this.o.orgId, 'repositories')}${this.id(r)}/`;
  }
  private marker(r: OwnRepository): string {
    return join(r.dir, '.git', MARKER);
  }
  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  async names(kind: OwnRepository['kind']): Promise<string[]> {
    const prefix = `repositories/${kind}/`;
    return [...(await this.o.documents.versions(this.o.orgId))]
      .filter(([key, v]) => v.exists && key.startsWith(prefix))
      .map(([key]) => key.slice(prefix.length));
  }

  /** Changes to the directory itself, one at a time on this server. */
  private onDisk<T>(r: OwnRepository, work: () => Promise<T>): Promise<T> {
    return oneAtATime(`kept:${r.dir}`, work);
  }

  fresh(r: OwnRepository): Promise<void> {
    return this.onDisk(r, async () => {
      if (!this.state(r).changing) await this.bringUp(r);
    });
  }

  change<T>(r: OwnRepository, work: () => Promise<T>): Promise<T> {
    return this.o.locks.run(this.o.orgId, `repository/${this.id(r)}`, async () => {
      const s = this.state(r);
      await this.onDisk(r, async () => {
        await this.bringUp(r);
        await rm(this.marker(r), { force: true });
        s.changing = true;
      });
      try {
        const out = await work();
        await this.keep(r);
        return out;
      } finally {
        await this.onDisk(r, async () => {
          s.changing = false;
          // Marked again only when it is what was kept. Otherwise something stopped half way, and the next use puts the
          // directory back.
          const same =
            s.pointer && (await this.refsOf(r).catch(() => undefined))?.hash === s.pointer.refs;
          if (same) await writeFile(this.marker(r), s.pointer!.object);
        });
      }
    });
  }

  async keep(r: OwnRepository): Promise<void> {
    const s = this.state(r);
    const refs = await this.refsOf(r);
    // Removed inside this change, or nothing was committed yet: there is nothing to keep.
    if (!refs || refs.hash === s.pointer?.refs) return;
    const started = this.now();
    const work = await mkdtemp(join(tmpdir(), 'krama-keep-'));
    const object = `${this.prefix(r)}${new Date(started).toISOString().replace(/[:.]/g, '-')}-${randomBytes(6).toString('hex')}.bundle`;
    let bytes: number;
    try {
      const file = join(work, 'repository.bundle');
      await this.o.git.run(['bundle', 'create', '-q', file, '--all'], {
        cwd: r.dir,
        timeoutMs: BUNDLE_MS,
      });
      bytes = (await stat(file)).size;
      await this.o.storage.put(object, { file, size: bytes });
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
    // An upload this slow is one another server may already take for forgotten.
    if (this.now() - started > this.grace / 2)
      throw new Error(`Storing ${this.id(r)} took too long, so the change was not kept`);
    const pointer: Pointer = {
      object,
      ...(s.pointer ? { previous: s.pointer.object } : {}),
      refs: refs.hash,
      head: refs.head,
      bytes,
      at: new Date(this.now()).toISOString(),
    };
    try {
      s.version = await this.doc(r).put(pointer, s.version);
    } catch (e) {
      // Refused for certain, so nothing points at the upload. After any other failure it may: it is left, and swept later.
      if (e instanceof DocumentConflictError)
        await this.o.storage.remove(object).catch(() => undefined);
      throw e;
    }
    s.pointer = pointer;
    const swept = this.sweep(r)
      .catch((e: unknown) => this.o.onError?.(e, 'repositories'))
      .finally(() => this.sweeping.delete(swept));
    this.sweeping.add(swept);
  }

  /** Resolves when nothing is being cleaned up any more. */
  async settled(): Promise<void> {
    await Promise.all(this.sweeping);
  }

  async remove(r: OwnRepository): Promise<void> {
    const s = this.state(r);
    if (s.pointer) s.version = await this.doc(r).remove(s.version);
    s.pointer = undefined;
    await this.onDisk(r, () => removeDirs(r));
    await removeAll(this.o.storage, this.prefix(r)).catch((e: unknown) =>
      this.o.onError?.(e, 'repositories'),
    );
  }

  private get grace(): number {
    return this.o.graceMs ?? GRACE_MS;
  }

  /**
   * Removes copies nothing points at any more. The pointer is read after the listing, and what is younger than the grace
   * period is left: it may be another server's upload that the pointer is about to move to.
   */
  private async sweep(r: OwnRepository): Promise<void> {
    const found: string[] = [];
    for await (const key of this.o.storage.list(this.prefix(r))) found.push(key);
    const { value } = await this.doc(r).get();
    for (const key of found) {
      const m = /(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z-[0-9a-f]+\.bundle$/.exec(key);
      if (!m || key === value?.object || key === value?.previous) continue;
      if (this.now() - Date.parse(`${m[1]}:${m[2]}:${m[3]}.${m[4]}Z`) > this.grace)
        await this.o.storage.remove(key);
    }
  }

  /** What every ref is, as one hash, and the branch that is checked out. Nothing when there is no commit at all. */
  private async refsOf(r: OwnRepository): Promise<{ hash: string; head: string } | undefined> {
    if (!(await exists(join(r.dir, '.git')))) return undefined;
    const refs = await this.o.git.text(['for-each-ref', '--format=%(objectname) %(refname)'], {
      cwd: r.dir,
    });
    if (!refs) return undefined;
    const head = await this.o.git.text(['symbolic-ref', '-q', 'HEAD'], { cwd: r.dir });
    return { hash: createHash('sha256').update(`${head}\n${refs}`).digest('hex'), head };
  }

  private async bringUp(r: OwnRepository): Promise<void> {
    const s = this.state(r);
    const changed = await this.doc(r).changedSince(s.version);
    if (changed) {
      s.version = changed.version;
      s.pointer = changed.value;
    }
    if (!s.pointer) {
      // Removed, or a creation that was never finished.
      if (await exists(r.dir)) await removeDirs(r);
      return;
    }
    const have = await readFile(this.marker(r), 'utf8').catch(() => undefined);
    if (have === s.pointer.object) return;
    for (let i = 0; ; i++) {
      if (await this.restore(r, s.pointer)) return;
      // Superseded and swept between reading the pointer and asking for the object: there is a newer one.
      const now = await this.doc(r).get();
      if (now.version === s.version || i >= 5)
        throw new Error(
          `The stored copy of ${this.id(r)} is missing from ${this.o.storage.location}`,
        );
      s.version = now.version;
      s.pointer = now.value;
      if (!s.pointer) return void (await removeDirs(r));
    }
  }

  /** False when the object is not there. */
  private async restore(r: OwnRepository, p: Pointer): Promise<boolean> {
    const body = await this.o.storage.stream(p.object);
    if (!body) return false;
    const work = await mkdtemp(join(tmpdir(), 'krama-restore-'));
    try {
      const file = join(work, 'repository.bundle');
      await pipeline(Readable.from(body), createWriteStream(file));
      await rm(this.marker(r), { force: true });
      try {
        await this.unpack(r, p, file);
      } catch {
        // Whatever the directory was, it was in the way; all of it is in the bundle.
        await removeDirs(r);
        await this.unpack(r, p, file);
      }
      await writeFile(this.marker(r), p.object);
      return true;
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }

  /**
   * Makes the directory what the bundle holds, moving what is there: whoever reads a commit of it meanwhile still finds
   * it, for objects are only ever added.
   */
  private async unpack(r: OwnRepository, p: Pointer, bundle: string): Promise<void> {
    const git = (args: string[], cwd = r.dir) =>
      this.o.git.run(args, { cwd, timeoutMs: BUNDLE_MS });
    if (!(await exists(join(r.dir, '.git')))) {
      await mkdir(r.dir, { recursive: true });
      await git(['init', '-q']);
      // The same bytes on every machine, and paths longer than Windows' default are fine.
      for (const [k, v] of [
        ['core.autocrlf', 'false'],
        ['core.longpaths', 'true'],
        ['core.safecrlf', 'false'],
      ] as const)
        await git(['config', k, v]);
    }
    await git([
      'fetch',
      '-q',
      '--prune',
      '--no-tags',
      '--update-head-ok',
      bundle,
      '+refs/*:refs/*',
    ]);
    await git(['symbolic-ref', 'HEAD', p.head]);
    await git(['reset', '-q', '--hard']);
    await git(['clean', '-fdq']);
    if (!r.drafts) return;
    const drafts = (await git(['for-each-ref', '--format=%(refname:strip=3)', 'refs/heads/draft']))
      .split('\n')
      .filter(Boolean);
    for (const name of await readdir(r.drafts).catch(() => [] as string[]))
      if (!drafts.includes(name))
        await rm(join(r.drafts, name), { recursive: true, force: true, maxRetries: 5 });
    await git(['worktree', 'prune']);
    for (const name of drafts) {
      const dir = join(r.drafts, name);
      if (await exists(join(dir, '.git'))) {
        await git(['symbolic-ref', 'HEAD', `refs/heads/draft/${name}`], dir);
        await git(['reset', '-q', '--hard'], dir);
        await git(['clean', '-fdq'], dir);
      } else {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
        await mkdir(dirname(dir), { recursive: true });
        await git(['worktree', 'add', '-q', '--force', dir, `draft/${name}`]);
      }
    }
  }
}

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );
