import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { OrgId } from '@kramahq/contract';
import {
  DocumentConflictError,
  NO_DOCUMENT,
  type DocumentStorage,
  type JsonDocument,
  type VersionedValue,
} from '@kramahq/engine';
import { orgDir } from './storage.js';

/**
 * What an organisation has on this instance that is one JSON document each: by the path of its file under
 * `<home>/orgs/<orgId>/`, which is also its key when servers share them in the database.
 */
export const DOCUMENTS = {
  packs: 'packs/registry.json',
  agentPool: 'agent-pool/registry.json',
  agentCatalogue: 'agent-pool/catalogue.json',
  gitHome: 'git-home/home.json',
  sources: 'sources/lock.json',
  studio: (name: string) => `studio/${name}.json`,
} as const;

/** Previews of an install: written once, read once, and of no use to anyone after they expire. */
export const PREVIEWS = 'previews/';

const versionOf = (text: string): string => createHash('sha256').update(text).digest('hex');

const queues = new Map<string, Promise<unknown>>();
/** One at a time for each key, within this process. */
export async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  try {
    return await run;
  } finally {
    if (queues.get(key) === tail) queues.delete(key);
  }
}

/** Windows refuses to replace a file, or to open one, at the moment another program (a virus scanner) has it open. */
async function notInUse<T>(work: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++)
    try {
      return await work();
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw e;
      await new Promise((r) => setTimeout(r, 5 + i * 5));
    }
}

export interface FileDocumentOptions {
  /** The file's mode when it is made. */
  mode?: number;
  /** Take a file that cannot be read as JSON for one that is not there, instead of failing. */
  lenient?: boolean;
}

/**
 * A document in a file of its own, for the one server that uses this disk: written beside its place and moved there, so a
 * crash leaves the old one or the new one and never half of either. Its version is what it holds.
 */
export function fileDocument<T>(file: string, o: FileDocumentOptions = {}): JsonDocument<T> {
  const inLine = <R>(work: () => Promise<R>): Promise<R> => oneAtATime(`document:${file}`, work);
  const text = async (): Promise<string | undefined> => {
    try {
      return await notInUse(() => readFile(file, 'utf8'));
    } catch (e) {
      // Only a file that is not there is no document: one that cannot be read now must not be written over.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  };
  const get = async (): Promise<VersionedValue<T>> => {
    // In line with the writes: Windows does not replace a file that is being read.
    const raw = await inLine(text);
    if (raw === undefined) return { value: undefined, version: NO_DOCUMENT };
    try {
      return { value: JSON.parse(raw) as T, version: versionOf(raw) };
    } catch (e) {
      if (o.lenient) return { value: undefined, version: versionOf(raw) };
      throw e;
    }
  };
  const write = (next: string | undefined, expected: string): Promise<string> =>
    inLine(async () => {
      const had = await text();
      if ((had === undefined ? NO_DOCUMENT : versionOf(had)) !== expected)
        throw new DocumentConflictError(file.replace(/^.*[\\/]/, ''));
      if (next === undefined) {
        await rm(file, { force: true });
        return NO_DOCUMENT;
      }
      await mkdir(dirname(file), { recursive: true });
      const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
      await writeFile(temp, next, o.mode === undefined ? {} : { mode: o.mode });
      try {
        await notInUse(() => rename(temp, file));
      } catch (e) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw e;
      }
      return versionOf(next);
    });
  return {
    get,
    changedSince: async (version) => {
      const now = await get();
      return now.version === version ? undefined : now;
    },
    put: (value, expected) => write(`${JSON.stringify(value, null, 2)}\n`, expected),
    remove: (expected) => write(undefined, expected),
  };
}

/** The documents every server shares, telling the others of each one that was written. */
export class SharedDocuments implements DocumentStorage {
  constructor(
    private readonly store: DocumentStorage,
    /** Told after a write that a server may hold in memory. The others work without it: it only makes them quicker. */
    private readonly announce: (orgId: OrgId, key: string) => void = () => undefined,
  ) {}

  document<T>(orgId: OrgId, key: string): JsonDocument<T> {
    const doc = this.store.document<T>(orgId, key);
    // A preview is one person's, and a repository's version is asked for each time the repository is used.
    if (key.startsWith(PREVIEWS) || key.startsWith('repositories/')) return doc;
    const told = async (write: Promise<string>): Promise<string> => {
      const version = await write;
      this.announce(orgId, key);
      return version;
    };
    return {
      get: () => doc.get(),
      changedSince: (version) => doc.changedSince(version),
      put: (value, expected) => told(doc.put(value, expected)),
      remove: (expected) => told(doc.remove(expected)),
    };
  }

  versions(orgId: OrgId): Promise<Map<string, { version: string; exists: boolean }>> {
    return this.store.versions(orgId);
  }

  purge(orgId: OrgId, prefix: string, olderThanMs: number): Promise<void> {
    return this.store.purge(orgId, prefix, olderThanMs);
  }
}

/** One of an organisation's documents: in the database when servers share it, else the file it has always been. */
export function orgDocument<T>(
  shared: DocumentStorage | undefined,
  home: string,
  orgId: OrgId,
  key: string,
  o: FileDocumentOptions = {},
): JsonDocument<T> {
  return shared
    ? shared.document<T>(orgId, key)
    : fileDocument<T>(join(orgDir(home, orgId), ...key.split('/')), o);
}

/** What an installer showed someone and waits to be told to do. */
export interface PreviewStore<T> {
  put(id: string, held: T): Promise<void>;
  get(id: string): Promise<T | undefined>;
  delete(id: string): Promise<void>;
}

/** Previews held by the server that made them. */
export class LocalPreviews<T> implements PreviewStore<T> {
  private readonly held = new Map<string, T>();
  async put(id: string, held: T): Promise<void> {
    this.held.set(id, held);
  }
  async get(id: string): Promise<T | undefined> {
    return this.held.get(id);
  }
  async delete(id: string): Promise<void> {
    this.held.delete(id);
  }
}

/** Previews any server can carry out: the request that installs one may reach another server than the one that made it. */
export class SharedPreviews<T> implements PreviewStore<T> {
  constructor(
    private readonly documents: DocumentStorage,
    private readonly orgId: OrgId,
    /** How long one may be used at most; older ones are forgotten. */
    private readonly keepMs = 2 * 60 * 60_000,
  ) {}
  private doc(id: string): JsonDocument<T> {
    return this.documents.document<T>(this.orgId, `${PREVIEWS}${id}`);
  }
  async put(id: string, held: T): Promise<void> {
    await this.doc(id).put(held, NO_DOCUMENT);
    await this.documents.purge(this.orgId, PREVIEWS, this.keepMs);
  }
  async get(id: string): Promise<T | undefined> {
    // The id is part of a request: only one that a preview could have is looked for.
    return /^prev_[\w-]{8,64}$/.test(id) ? (await this.doc(id).get()).value : undefined;
  }
  async delete(id: string): Promise<void> {
    const { value, version } = await this.doc(id).get();
    if (value !== undefined) await this.doc(id).remove(version);
  }
}
