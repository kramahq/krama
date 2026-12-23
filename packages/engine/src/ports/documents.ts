import type { OrgId } from '@kramahq/contract';

/** What a document holds and the version it was read at. No `value`: there is no such document. */
export interface VersionedValue<T = unknown> {
  value: T | undefined;
  /** Opaque. Different whenever the document was written, and `NO_DOCUMENT` for one that never was. */
  version: string;
}

export const NO_DOCUMENT = '0';

/**
 * One JSON document that several servers may change. Every write names the version it was made from and is refused when
 * the document has moved on, so a server that works from an old copy can never undo what another one wrote.
 */
export interface JsonDocument<T = unknown> {
  get(): Promise<VersionedValue<T>>;
  /** The document if it is not at `version` any more, without reading its value when it is. */
  changedSince(version: string): Promise<VersionedValue<T> | undefined>;
  /** Writes the value and answers its version. Throws `DocumentConflictError` when `expected` is not the version now. */
  put(value: T, expected: string): Promise<string>;
  /** Takes the document away, under the same condition. Answers the version its absence has. */
  remove(expected: string): Promise<string>;
}

/** A write made from a version that is not the document's any more. Nothing was written. */
export class DocumentConflictError extends Error {
  constructor(readonly key: string) {
    super(`${key} was changed by another server meanwhile; nothing was overwritten. Try again.`);
    this.name = 'DocumentConflictError';
  }
}

/** The documents of every organisation, on a store that all servers share. */
export interface DocumentStorage {
  document<T>(orgId: OrgId, key: string): JsonDocument<T>;
  /** The version of each of an organisation's documents, and whether it is there (a removed one keeps its version). */
  versions(orgId: OrgId): Promise<Map<string, { version: string; exists: boolean }>>;
  /** Forgets, version and all, the documents under a prefix last written this long ago. For keys that never return. */
  purge(orgId: OrgId, prefix: string, olderThanMs: number): Promise<void>;
}

/** The right to do one named thing of an organisation, until it lapses. */
export interface NamedLease {
  /** Grows each time the lease changes hands. */
  token: number;
}

/**
 * Named leases of an organisation: what several servers must not do at once. The clock is the store's own, so servers
 * whose clocks disagree still agree on who holds one; a holder that crashed loses it when it lapses.
 */
export interface NamedLeaseStore {
  /** The lease, unless someone else holds it. */
  acquire(q: {
    orgId: OrgId;
    name: string;
    holder: string;
    ttlMs: number;
  }): Promise<NamedLease | undefined>;
  /** Holds it for longer. False when it was lost. */
  renew(q: {
    orgId: OrgId;
    name: string;
    holder: string;
    token: number;
    ttlMs: number;
  }): Promise<boolean>;
  release(q: { orgId: OrgId; name: string; holder: string; token: number }): Promise<void>;
}

/** How often a write is made again on fresh state before the caller is told of the conflict. */
const ATTEMPTS = 8;

/** Runs `work` again when another server changed a document under it. `work` starts from fresh state each time. */
export async function retryOnConflict<T>(work: () => Promise<T>, attempts = ATTEMPTS): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await work();
    } catch (e) {
      if (!(e instanceof DocumentConflictError) || i >= attempts) throw e;
      // Two servers that met once would meet again at the same pace.
      await new Promise((r) => setTimeout(r, Math.random() * 20 * i));
    }
  }
}

/** Changes a document from what it holds now, however often another server gets there first. `undefined`: no change. */
export async function updateDocument<T>(
  doc: JsonDocument<T>,
  change: (value: T | undefined) => T | undefined,
): Promise<void> {
  await retryOnConflict(async () => {
    const had = await doc.get();
    const next = change(had.value);
    if (next !== undefined) await doc.put(next, had.version);
  });
}

/**
 * A document held in memory by a service that answers from it. `refresh` takes in what another server wrote; `save`
 * writes over the version it was given and no other. One at a time, so an older reading never replaces a newer one.
 */
export class LiveDocument<T> {
  private tail: Promise<unknown> = Promise.resolve();
  private held: VersionedValue<T> = { value: undefined, version: NO_DOCUMENT };

  private constructor(
    private readonly doc: JsonDocument<T>,
    private readonly adopt: (value: T | undefined) => void | Promise<void>,
  ) {}

  /** Reads the document and hands it to `adopt`, which is called again with every later value. */
  static async open<T>(
    doc: JsonDocument<T>,
    adopt: (value: T | undefined) => void | Promise<void>,
  ): Promise<LiveDocument<T>> {
    const live = new LiveDocument(doc, adopt);
    const first = await doc.get();
    await adopt(first.value);
    live.held = first;
    return live;
  }

  get version(): string {
    return this.held.version;
  }

  private queue<R>(work: () => Promise<R>): Promise<R> {
    const run = this.tail.then(work, work);
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Whether something new was taken in. */
  refresh(): Promise<boolean> {
    return this.queue(async () => {
      const next = await this.doc.changedSince(this.held.version);
      if (!next) return false;
      await this.adopt(next.value);
      this.held = next;
      return true;
    });
  }

  save(value: T, expected: string): Promise<string> {
    return this.queue(async () => {
      const version = await this.doc.put(value, expected);
      // Written, so it is what everyone reads from now on, whether or not this server manages to take it in here.
      this.held = { value: this.held.value, version: `${NO_DOCUMENT}?` };
      await this.adopt(value);
      this.held = { value, version };
      return version;
    });
  }
}
