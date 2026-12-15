import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, rmSync } from 'node:fs';
import {
  chmod,
  copyFile,
  link,
  lstat,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Artifact, OrgId } from '@kramahq/contract';
import {
  ArtifactDigestMismatchError,
  ArtifactTooLargeError,
  EmptyArtifactError,
  type ArtifactCatalog,
  type ArtifactContent,
  type ArtifactStore,
  type ByteRange,
  type Clock,
  type IdGenerator,
  type OrgScoped,
  perOrg,
  type PutArtifact,
  type PutArtifactStream,
} from '@kramahq/engine';

// The error moved to the engine's port so every store throws the same one; it stays importable from here.
export { ArtifactTooLargeError };

export interface FsArtifactStoreOptions {
  /** Directory for blobs. */
  dir: string;
  /** Where metadata lives (the database's catalog). */
  catalog: ArtifactCatalog;
  ids: IdGenerator;
  clock: Clock;
  /** Largest artifact accepted. Default 512 MiB (contract). */
  maxBytes?: number;
  /**
   * How `materialize` places a file. `copy` (default): its own bytes, so nothing an agent does to the file can touch the
   * stored blob. `link`: a hard link to the blob, which costs no space or time but shares the bytes: the file is made
   * read-only, yet a process allowed to change permissions can still write through it, so use it only where the agents
   * are trusted not to edit files under `inputs/`.
   */
  materializeMode?: 'copy' | 'link';
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Windows can briefly refuse a rename (`EBUSY`/`EPERM`, antivirus, indexers): retry with backoff. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 8 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw e;
      await sleep(25 * (i + 1));
    }
  }
}

/**
 * Content-addressed blobs on disk (`<dir>/<aa>/<bb>/<sha256>`), metadata in the catalog. Identical bytes are stored once.
 * Writes go to a temp file and are renamed into place, so a crash never leaves a half-written blob under its final name.
 * Reads of a byte range open the file and read only that slice, so a range of a huge file costs the range, not the file.
 */
export class FsArtifactStore implements ArtifactStore {
  private readonly max: number;
  constructor(private readonly o: FsArtifactStoreOptions) {
    this.max = o.maxBytes ?? 512 * 1024 * 1024;
    mkdirSync(join(o.dir, 'tmp'), { recursive: true });
  }

  private blobPath(sha: string): string {
    return join(this.o.dir, sha.slice(0, 2), sha.slice(2, 4), sha);
  }

  async put(i: PutArtifact): Promise<Artifact> {
    if (i.bytes.byteLength > this.max)
      throw new ArtifactTooLargeError(i.bytes.byteLength, this.max);
    const sha = createHash('sha256').update(i.bytes).digest('hex');
    // Identical bytes are already stored: nothing to write.
    const known = await stat(this.blobPath(sha)).then(
      () => true,
      () => false,
    );
    let tmp: string | undefined;
    if (!known) {
      tmp = this.tmpPath(sha);
      await writeFile(tmp, i.bytes);
    }
    return this.record(i, tmp, sha, i.bytes.byteLength);
  }

  async putStream(i: PutArtifactStream): Promise<Artifact> {
    const limit = Math.min(i.maxBytes ?? Infinity, this.max);
    const tmp = this.tmpPath('upload');
    const hash = createHash('sha256');
    let size = 0;
    const fh = await open(tmp, 'w');
    try {
      for await (const chunk of i.stream) {
        size += chunk.byteLength;
        if (size > limit) throw new ArtifactTooLargeError(size, limit);
        hash.update(chunk);
        await fh.write(chunk);
      }
      await fh.close();
      if (size === 0 && i.rejectEmpty) throw new EmptyArtifactError();
      const sha = hash.digest('hex');
      if (i.expectedSha256 && i.expectedSha256.toLowerCase() !== sha)
        throw new ArtifactDigestMismatchError(i.expectedSha256, sha);
      return await this.record(i, tmp, sha, size);
    } catch (e) {
      await fh.close().catch(() => undefined);
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
  }

  private tmpPath(label: string): string {
    return join(
      this.o.dir,
      'tmp',
      `${label}.${process.pid}.${Math.random().toString(36).slice(2)}`,
    );
  }

  /** Moves a finished temp file to its content-addressed place (or drops it when that content is already stored) and records the artifact. */
  private async record(
    i: Omit<PutArtifact, 'bytes'>,
    tmp: string | undefined,
    sha: string,
    size: number,
  ): Promise<Artifact> {
    const drop = async () => {
      if (tmp) await unlink(tmp).catch(() => undefined);
    };
    const prev = i.supersedes ? await this.o.catalog.get(i.supersedes) : undefined;
    if (i.supersedes && !prev) {
      await drop();
      throw new Error(`Cannot supersede unknown artifact ${i.supersedes}`);
    }
    const dest = this.blobPath(sha);
    const exists = () =>
      stat(dest).then(
        () => true,
        () => false,
      );
    if (!tmp || (await exists())) await drop();
    else {
      mkdirSync(dirname(dest), { recursive: true });
      try {
        await renameWithRetry(tmp, dest);
      } catch (e) {
        await drop();
        // Another writer stored the same content first: that is fine.
        if (!(await exists())) throw e;
      }
    }

    const a: Artifact = {
      id: this.o.ids.next('art'),
      ...(i.runId ? { runId: i.runId as Artifact['runId'] } : {}),
      ...(i.phaseId ? { phaseId: i.phaseId } : {}),
      ...(i.stepId ? { stepId: i.stepId as Artifact['stepId'] } : {}),
      name: i.name,
      type: i.type,
      mediaType: i.mediaType,
      size,
      sha256: sha,
      version: (prev?.version ?? 0) + 1,
      ...(prev ? { supersedes: prev.id } : {}),
      status: 'draft',
      producer: i.producer,
      ...(i.summary ? { summary: i.summary } : {}),
      ...(i.derivedFrom ? { derivedFrom: i.derivedFrom as Artifact['derivedFrom'] } : {}),
      ...(i.meta ? { meta: i.meta } : {}),
      renditions: [],
      createdAt: this.o.clock.now().toISOString(),
      links: {},
    };
    if (prev) await this.o.catalog.put({ ...prev, status: 'superseded' });
    await this.o.catalog.put(a);
    return a;
  }

  get(id: string): Promise<Artifact | undefined> {
    return this.o.catalog.get(id);
  }

  async read(id: string, range?: ByteRange): Promise<ArtifactContent | undefined> {
    const a = await this.o.catalog.get(id);
    if (!a) return undefined;
    const path = this.blobPath(a.sha256);
    if (!range) {
      const bytes = await readFile(path).catch(() => undefined);
      return bytes
        ? { bytes: new Uint8Array(bytes), mediaType: a.mediaType, size: a.size }
        : undefined;
    }
    const start = Math.max(0, range.start);
    const end = Math.min(range.end, a.size - 1);
    if (a.size === 0 || start > end)
      return { bytes: new Uint8Array(), mediaType: a.mediaType, size: a.size };
    const fh = await open(path, 'r').catch(() => undefined);
    if (!fh) return undefined;
    try {
      const buf = Buffer.alloc(end - start + 1);
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      return {
        bytes: new Uint8Array(buf.subarray(0, bytesRead)),
        mediaType: a.mediaType,
        size: a.size,
        range: { start, end: start + bytesRead - 1 },
      };
    } finally {
      await fh.close();
    }
  }

  /** Version chain from oldest to newest. */
  async versions(id: string): Promise<Artifact[]> {
    let cur = await this.o.catalog.get(id);
    if (!cur) return [];
    while (cur.supersedes) {
      const prev = await this.o.catalog.get(cur.supersedes);
      if (!prev) break;
      cur = prev;
    }
    const chain: Artifact[] = [];
    for (
      let next: Artifact | undefined = cur;
      next;
      next = await this.o.catalog.findSuperseding(next.id)
    )
      chain.push(next);
    return chain;
  }

  listByRun(
    runId: string,
    filter?: { phaseId?: string; type?: string; status?: Artifact['status'] },
  ): Promise<Artifact[]> {
    return this.o.catalog.listByRun(runId, filter);
  }

  async setStatus(id: string, status: Artifact['status']): Promise<Artifact> {
    const a = await this.o.catalog.get(id);
    if (!a) throw new Error(`Artifact ${id} not found`);
    const next = { ...a, status };
    await this.o.catalog.put(next);
    return next;
  }

  async materialize(id: string, destPath: string): Promise<'linked' | 'copied'> {
    const a = await this.o.catalog.get(id);
    const src = a && this.blobPath(a.sha256);
    if (
      !a ||
      !src ||
      !(await stat(src).then(
        () => true,
        () => false,
      ))
    )
      throw new Error(`Artifact ${id} has no content`);
    mkdirSync(dirname(destPath), { recursive: true });

    // A file already there is kept when it is right (it is only a cache), replaced when it is not.
    const have = await lstat(destPath).catch(() => undefined);
    if (have) {
      if (have.isFile() && have.size === a.size) {
        const blob = await stat(src);
        if (have.ino !== 0 && have.ino === blob.ino && have.dev === blob.dev) return 'linked';
        if ((await hashFile(destPath)) === a.sha256) {
          await chmod(destPath, 0o444).catch(() => undefined);
          return 'copied';
        }
      }
      // A read-only file cannot be removed on Windows until it is made writable.
      await chmod(destPath, 0o666).catch(() => undefined);
      await unlink(destPath);
    }

    if (this.o.materializeMode === 'link') {
      try {
        await link(src, destPath);
        await chmod(destPath, 0o444);
        return 'linked';
      } catch {
        // Another volume or a file system without links: copy instead.
        await unlink(destPath).catch(() => undefined);
      }
    }
    const part = `${destPath}.part-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      await copyFile(src, part);
      await chmod(part, 0o444);
      await renameWithRetry(part, destPath);
    } catch (e) {
      await chmod(part, 0o666).catch(() => undefined);
      await unlink(part).catch(() => undefined);
      throw e;
    }
    return 'copied';
  }

  /** Removes the whole blob directory (tests and `krama reset`). */
  destroy(): void {
    rmSync(this.o.dir, { recursive: true, force: true });
  }
}

async function hashFile(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

export interface FsArtifactRootOptions {
  /** The directory of one organisation's blobs. Different organisations must never get the same one. */
  dirFor: (orgId: OrgId) => string;
  /** One organisation's artifact catalogue (the store's `forOrg(org).artifacts`), where the metadata lives. */
  catalogFor: (orgId: OrgId) => ArtifactCatalog;
  ids: IdGenerator;
  clock: Clock;
  maxBytes?: number;
  materializeMode?: 'copy' | 'link';
  /** Refuses an organisation the server does not hold (`org_unavailable`), so no directory is made for it. */
  known?: (orgId: OrgId) => boolean;
}

/**
 * The artifact store of every organisation: its blobs in a directory of its own and its catalogue in its own part of the
 * database. Reads and Range streaming are those of `FsArtifactStore`, unchanged.
 */
export class FsArtifactRoot implements OrgScoped<FsArtifactStore> {
  private readonly root: OrgScoped<FsArtifactStore>;
  constructor(o: FsArtifactRootOptions) {
    this.root = perOrg(
      (orgId) =>
        new FsArtifactStore({
          dir: o.dirFor(orgId),
          catalog: o.catalogFor(orgId),
          ids: o.ids,
          clock: o.clock,
          ...(o.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}),
          ...(o.materializeMode ? { materializeMode: o.materializeMode } : {}),
        }),
      o.known ? { known: o.known } : {},
    );
  }
  forOrg(orgId: OrgId): FsArtifactStore {
    return this.root.forOrg(orgId);
  }
}
