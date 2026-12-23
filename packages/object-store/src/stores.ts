import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, open, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CatalogedArtifacts, renameWithRetry } from '@kramahq/artifacts-fs';
import type { Artifact, AuditBlobRef, OrgId } from '@kramahq/contract';
import {
  ArtifactDigestMismatchError,
  ArtifactTooLargeError,
  EmptyArtifactError,
  perOrg,
  requireOrgId,
  type ArtifactCatalog,
  type ArtifactContent,
  type ArtifactStore,
  type AuditBlobs,
  type ByteRange,
  type Clock,
  type IdGenerator,
  type OrgScoped,
  type PutArtifact,
  type PutArtifactStream,
  type SnapshotBlobs,
} from '@kramahq/engine';
import { spool } from './spool.js';
import { removeAll, type ObjectBody, type ObjectStorage } from './storage.js';

const SHA = /^[0-9a-f]{64}$/;
const RUN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** `<aa>/<bb>/<sha256>`: the same place under an organisation as on disk. */
const addressed = (sha: string): string => `${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`;

/** The key prefix of one kind of an organisation's objects: the same path as under `<home>`. The id is checked. */
export function orgPrefix(
  orgId: OrgId,
  kind: 'artifacts' | 'audit-blobs' | 'snapshots' | 'repositories',
): string {
  return `orgs/${requireOrgId(orgId)}/${kind}/`;
}

async function hashFile(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

export interface ObjectArtifactStoreOptions {
  storage: ObjectStorage;
  prefix: string;
  /** A folder on this machine for uploads in progress. Nothing in it outlives the upload. */
  tmpDir: string;
  catalog: ArtifactCatalog;
  ids: IdGenerator;
  clock: Clock;
  /** Largest artifact accepted. Default 512 MiB (contract). */
  maxBytes?: number;
}

/** Artifacts in object storage, by content hash; their records are in the catalogue, as with files on disk. */
export class ObjectArtifactStore extends CatalogedArtifacts implements ArtifactStore {
  private readonly max: number;

  constructor(private readonly o: ObjectArtifactStoreOptions) {
    super(o);
    this.max = o.maxBytes ?? 512 * 1024 * 1024;
  }

  private key(sha: string): string {
    return this.o.prefix + addressed(sha);
  }

  async put(i: PutArtifact): Promise<Artifact> {
    if (i.bytes.byteLength > this.max)
      throw new ArtifactTooLargeError(i.bytes.byteLength, this.max);
    const sha = createHash('sha256').update(i.bytes).digest('hex');
    return this.store(i, sha, i.bytes.byteLength, { bytes: i.bytes });
  }

  async putStream(i: PutArtifactStream): Promise<Artifact> {
    const limit = Math.min(i.maxBytes ?? Infinity, this.max);
    return spool(
      this.o.tmpDir,
      i.stream,
      (size) => {
        if (size > limit) throw new ArtifactTooLargeError(size, limit);
      },
      async ({ file, size, sha256 }) => {
        if (size === 0 && i.rejectEmpty) throw new EmptyArtifactError();
        if (i.expectedSha256 && i.expectedSha256.toLowerCase() !== sha256)
          throw new ArtifactDigestMismatchError(i.expectedSha256, sha256);
        return this.store(i, sha256, size, { file, size });
      },
    );
  }

  private async store(
    i: Omit<PutArtifact, 'bytes'>,
    sha: string,
    size: number,
    body: ObjectBody,
  ): Promise<Artifact> {
    const prev = i.supersedes ? await this.o.catalog.get(i.supersedes) : undefined;
    if (i.supersedes && !prev) throw new Error(`Cannot supersede unknown artifact ${i.supersedes}`);
    // Identical bytes are already stored: nothing to send.
    if ((await this.o.storage.size(this.key(sha))) !== size)
      await this.o.storage.put(this.key(sha), body);
    return this.recordArtifact(i, sha, size, prev);
  }

  async read(id: string, range?: ByteRange): Promise<ArtifactContent | undefined> {
    const a = await this.o.catalog.get(id);
    if (!a) return undefined;
    const about = { mediaType: a.mediaType, size: a.size };
    if (!range) {
      const bytes = await this.o.storage.get(this.key(a.sha256));
      return bytes ? { bytes, ...about } : undefined;
    }
    const start = Math.max(0, range.start);
    const end = Math.min(range.end, a.size - 1);
    if (a.size === 0 || start > end) return { bytes: new Uint8Array(), ...about };
    const bytes = await this.o.storage.get(this.key(a.sha256), { start, end });
    return bytes
      ? { bytes, ...about, range: { start, end: start + bytes.byteLength - 1 } }
      : undefined;
  }

  async materialize(id: string, destPath: string): Promise<'copied'> {
    const a = await this.o.catalog.get(id);
    if (!a) throw new Error(`Artifact ${id} has no content`);
    await mkdir(dirname(destPath), { recursive: true });

    // A file already there is kept when it is right (it is only a cache), replaced when it is not.
    const have = await lstat(destPath).catch(() => undefined);
    if (have?.isFile() && have.size === a.size && (await hashFile(destPath)) === a.sha256) {
      await chmod(destPath, 0o444).catch(() => undefined);
      return 'copied';
    }
    const from = await this.o.storage.stream(this.key(a.sha256));
    if (!from) throw new Error(`Artifact ${id} has no content`);
    // Beside its place, so moving it there is one step on the same disk.
    const part = `${destPath}.part-${randomUUID()}`;
    try {
      const hash = createHash('sha256');
      const fh = await open(part, 'wx');
      try {
        for await (const chunk of from) {
          hash.update(chunk);
          await fh.writeFile(chunk);
        }
      } finally {
        await fh.close();
      }
      if (hash.digest('hex') !== a.sha256)
        throw new Error(`Artifact ${id} does not match its recorded hash`);
      if (have) {
        // A read-only file cannot be replaced on Windows until it is made writable.
        await chmod(destPath, 0o666).catch(() => undefined);
        await rm(destPath, { force: true });
      }
      await chmod(part, 0o444);
      await renameWithRetry(part, destPath);
    } catch (e) {
      await chmod(part, 0o666).catch(() => undefined);
      await rm(part, { force: true, maxRetries: 5, retryDelay: 50 });
      throw e;
    }
    return 'copied';
  }
}

/** Bodies too large to keep inline in an audit record, in object storage by content hash. Nothing here deletes. */
export class ObjectAuditBlobs implements AuditBlobs {
  constructor(
    private readonly storage: ObjectStorage,
    private readonly prefix: string,
  ) {}

  async put(bytes: Uint8Array, mediaType: string): Promise<AuditBlobRef> {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (!(await this.has(sha256)))
      await this.storage.put(this.prefix + addressed(sha256), { bytes });
    return { sha256, bytes: bytes.byteLength, mediaType };
  }

  async get(sha256: string): Promise<Uint8Array | undefined> {
    return SHA.test(sha256) ? this.storage.get(this.prefix + addressed(sha256)) : undefined;
  }

  async has(sha256: string): Promise<boolean> {
    if (!SHA.test(sha256)) return false;
    return (await this.storage.size(this.prefix + addressed(sha256))) !== undefined;
  }
}

/** The parts of hibernated runs in object storage: `<prefix><runId>/<sha256>`. */
export class ObjectSnapshotBlobs implements SnapshotBlobs {
  constructor(
    private readonly storage: ObjectStorage,
    private readonly prefix: string,
    private readonly tmpDir: string,
    readonly encrypted: boolean,
  ) {}

  private runPrefix(runId: string): string {
    if (!RUN.test(runId)) throw new Error(`Not a run id: ${runId}`);
    return `${this.prefix}${runId}/`;
  }

  location(runId: string): string {
    return `${this.storage.location}${this.runPrefix(runId)}`;
  }

  async put(
    runId: string,
    part: { sha256: string; bytes: number },
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    if (!SHA.test(part.sha256)) throw new Error('Not a sha256');
    const key = this.runPrefix(runId) + part.sha256;
    await spool(
      this.tmpDir,
      chunks,
      (size) => {
        if (size > part.bytes) throw new Error('A snapshot part is larger than it was said to be');
      },
      async ({ file, size, sha256 }) => {
        if (size !== part.bytes || sha256 !== part.sha256)
          throw new Error('A snapshot part does not match its size and hash');
        await this.storage.put(key, { file, size });
      },
    );
  }

  async has(runId: string, part: { sha256: string; bytes: number }): Promise<boolean> {
    if (!SHA.test(part.sha256) || !RUN.test(runId)) return false;
    return (await this.storage.size(this.runPrefix(runId) + part.sha256)) === part.bytes;
  }

  async read(
    runId: string,
    sha256: string,
    range: { start: number; end: number },
  ): Promise<Uint8Array | undefined> {
    if (!SHA.test(sha256) || !RUN.test(runId)) return undefined;
    return this.storage.get(this.runPrefix(runId) + sha256, range);
  }

  async remove(runId: string): Promise<void> {
    await removeAll(this.storage, this.runPrefix(runId));
  }

  async runs(): Promise<string[]> {
    // Told from the parts and not from folder names: SeaweedFS still lists a folder whose last object is gone.
    const runs = new Set<string>();
    for await (const key of this.storage.list(this.prefix)) {
      const [run, part] = key.slice(this.prefix.length).split('/');
      if (run && part && RUN.test(run) && SHA.test(part)) runs.add(run);
    }
    return [...runs];
  }
}

export interface ObjectStoresOptions {
  storage: ObjectStorage;
  /** Whether the store said it encrypts at rest (`checkStorage`). */
  encrypted: boolean;
  tmpDir: string;
  catalogFor: (orgId: OrgId) => ArtifactCatalog;
  ids: IdGenerator;
  clock: Clock;
  maxBytes?: number;
  /** Refuses an organisation the server does not hold (`org_unavailable`). */
  known?: (orgId: OrgId) => boolean;
}

/** Every organisation's stores on one object store, each organisation under a prefix of its own. */
export function objectStores(o: ObjectStoresOptions): {
  artifacts: OrgScoped<ArtifactStore>;
  auditBlobs: OrgScoped<AuditBlobs>;
  snapshots: OrgScoped<SnapshotBlobs>;
} {
  const known = o.known ? { known: o.known } : {};
  return {
    artifacts: perOrg(
      (orgId) =>
        new ObjectArtifactStore({
          storage: o.storage,
          prefix: orgPrefix(orgId, 'artifacts'),
          tmpDir: o.tmpDir,
          catalog: o.catalogFor(orgId),
          ids: o.ids,
          clock: o.clock,
          ...(o.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}),
        }),
      known,
    ),
    auditBlobs: perOrg(
      (orgId) => new ObjectAuditBlobs(o.storage, orgPrefix(orgId, 'audit-blobs')),
      known,
    ),
    snapshots: perOrg(
      (orgId) =>
        new ObjectSnapshotBlobs(o.storage, orgPrefix(orgId, 'snapshots'), o.tmpDir, o.encrypted),
      known,
    ),
  };
}
