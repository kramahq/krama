import { readFile } from 'node:fs/promises';

/** Bytes to store: in memory, or a finished file on this machine (streamed, never read whole). */
export type ObjectBody = { bytes: Uint8Array } | { file: string; size: number };

export interface ByteSpan {
  start: number;
  /** Inclusive. */
  end: number;
}

/**
 * What Krama needs of an object store, and all that differs between S3 and Azure. Keys are relative: a driver puts its own
 * prefix in front. Every store it is written for makes an object visible only once it is whole, and reads what was last
 * written, so there is no temporary name and no rename.
 */
export interface ObjectStorage {
  /** Where objects go, for an administrator and for error messages: never a credential. Ends with `/`. */
  readonly location: string;
  /** Stores an object, and says whether the store reported encrypting it at rest. */
  put(key: string, body: ObjectBody): Promise<{ encrypted: boolean }>;
  /** The object, or an inclusive range of it; `undefined` when there is none. A range past the end is empty. */
  get(key: string, range?: ByteSpan): Promise<Uint8Array | undefined>;
  /** The object as a stream, for one that may be too large to hold. */
  stream(key: string): Promise<AsyncIterable<Uint8Array> | undefined>;
  /** Its size, or `undefined` when there is none. */
  size(key: string): Promise<number | undefined>;
  /** Every key under a prefix. */
  list(prefix: string): AsyncIterable<string>;
  /** The names directly under a prefix that have something below them, as folders would be. */
  folders(prefix: string): Promise<string[]>;
  /** Removing what is not there is not an error. */
  remove(key: string): Promise<void>;
  close(): void;
}

/** Removes everything under a prefix, a few at a time. */
export async function removeAll(storage: ObjectStorage, prefix: string): Promise<void> {
  const keys: string[] = [];
  for await (const key of storage.list(prefix)) keys.push(key);
  for (let i = 0; i < keys.length; i += 16)
    await Promise.all(keys.slice(i, i + 16).map((k) => storage.remove(k)));
}

const PROBE = '.krama-check/';

/**
 * Writes, reads, lists and removes a small object, so a wrong bucket, address or permission stops the server at start-up
 * and not at the first run. Answers whether the store said it encrypts what it holds.
 */
export async function checkStorage(storage: ObjectStorage): Promise<{ encrypted: boolean }> {
  // Its own name each time: several servers may start at once.
  const key = `${PROBE}${process.pid}-${Math.random().toString(36).slice(2)}`;
  const bytes = new TextEncoder().encode('krama');
  try {
    const { encrypted } = await storage.put(key, { bytes });
    const back = await storage.get(key);
    if (!back || Buffer.compare(back, bytes) !== 0)
      throw new Error('what was written could not be read back');
    let listed = false;
    for await (const k of storage.list(key)) listed ||= k === key;
    if (!listed) throw new Error('what was written is not in the listing');
    await storage.remove(key);
    return { encrypted };
  } catch (e) {
    throw new Error(
      `Object storage at ${storage.location} cannot be used: ${(e as Error).message || (e as Error).name}. ` +
        'Krama needs to read, write, list and delete objects there.',
      { cause: e },
    );
  }
}

/** Object storage in memory, for tests. */
export class MemoryObjectStorage implements ObjectStorage {
  readonly location = 'memory://';
  readonly objects = new Map<string, Uint8Array>();

  async put(key: string, body: ObjectBody): Promise<{ encrypted: boolean }> {
    this.objects.set(
      key,
      'bytes' in body ? Uint8Array.from(body.bytes) : new Uint8Array(await readFile(body.file)),
    );
    return { encrypted: false };
  }
  async get(key: string, range?: ByteSpan): Promise<Uint8Array | undefined> {
    const b = this.objects.get(key);
    return b && (range ? b.slice(range.start, range.end + 1) : b.slice());
  }
  async stream(key: string): Promise<AsyncIterable<Uint8Array> | undefined> {
    const b = this.objects.get(key);
    if (!b) return undefined;
    return (async function* () {
      yield b.slice();
    })();
  }
  async size(key: string): Promise<number | undefined> {
    return this.objects.get(key)?.byteLength;
  }
  async *list(prefix: string): AsyncIterable<string> {
    for (const k of [...this.objects.keys()].sort()) if (k.startsWith(prefix)) yield k;
  }
  async folders(prefix: string): Promise<string[]> {
    const names = new Set<string>();
    for (const k of this.objects.keys()) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest.includes('/')) names.add(rest.slice(0, rest.indexOf('/')));
    }
    return [...names].sort();
  }
  async remove(key: string): Promise<void> {
    this.objects.delete(key);
  }
  close(): void {}
}
