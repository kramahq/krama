import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { open, readdir, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import type { OrgId } from '@kramahq/contract';
import { perOrg, type OrgScoped, type SnapshotBlobs } from '@kramahq/engine';
import { renameWithRetry } from './store.js';

const SHA = /^[0-9a-f]{64}$/;
const RUN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * The parts of hibernated runs on disk: `<dir>/<runId>/<sha256>`. A part is written under a temporary name, checked
 * against its size and hash, and renamed into place, so a file under its hash is whole and is what the hash says. A
 * run's parts go together when the run is put back or ends. Nothing is encrypted here: a deployment that needs that
 * puts the folder on an encrypted volume, or uses an object store that encrypts.
 */
export class FsSnapshotBlobs implements SnapshotBlobs {
  readonly encrypted = false;

  constructor(private readonly dir: string) {}

  private runDir(runId: string): string {
    if (!RUN.test(runId)) throw new Error(`Not a run id: ${runId}`);
    return join(this.dir, runId);
  }

  private path(runId: string, sha256: string): string {
    if (!SHA.test(sha256)) throw new Error('Not a sha256');
    return join(this.runDir(runId), sha256);
  }

  location(runId: string): string {
    return this.runDir(runId);
  }

  async put(
    runId: string,
    part: { sha256: string; bytes: number },
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    const dest = this.path(runId, part.sha256);
    mkdirSync(this.runDir(runId), { recursive: true });
    const tmp = `${dest}.${randomUUID()}.part`;
    const out = createWriteStream(tmp, { flags: 'wx' });
    const failed = new Promise<never>((_, reject) => out.once('error', reject));
    failed.catch(() => undefined);
    const hash = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > part.bytes) throw new Error('A snapshot part is larger than it was said to be');
        hash.update(chunk);
        if (!out.write(chunk)) await Promise.race([once(out, 'drain'), failed]);
      }
      out.end();
      await Promise.race([once(out, 'close'), failed]);
      if (size !== part.bytes || hash.digest('hex') !== part.sha256)
        throw new Error('A snapshot part does not match its size and hash');
      await renameWithRetry(tmp, dest);
    } catch (e) {
      // The file may still be being opened: removed before that, it would be made afterwards and stay.
      if (!out.closed) {
        const closed = new Promise<void>((resolve) => out.once('close', resolve));
        out.destroy();
        await closed;
      }
      await rm(tmp, { force: true, maxRetries: 5, retryDelay: 50 });
      throw e;
    }
  }

  async has(runId: string, part: { sha256: string; bytes: number }): Promise<boolean> {
    if (!SHA.test(part.sha256) || !RUN.test(runId)) return false;
    return stat(this.path(runId, part.sha256)).then(
      (s) => s.isFile() && s.size === part.bytes,
      () => false,
    );
  }

  async read(
    runId: string,
    sha256: string,
    range: { start: number; end: number },
  ): Promise<Uint8Array | undefined> {
    if (!SHA.test(sha256) || !RUN.test(runId)) return undefined;
    const fh = await open(this.path(runId, sha256), 'r').catch(() => undefined);
    if (!fh) return undefined;
    try {
      const length = Math.max(0, range.end - range.start + 1);
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, range.start);
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    } finally {
      await fh.close();
    }
  }

  async remove(runId: string): Promise<void> {
    await rm(this.runDir(runId), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  async runs(): Promise<string[]> {
    const entries = await readdir(this.dir, { withFileTypes: true }).catch(() => []);
    return entries.filter((e) => e.isDirectory() && RUN.test(e.name)).map((e) => e.name);
  }
}

export interface FsSnapshotBlobsRootOptions {
  /** The directory of one organisation's snapshots. Different organisations must never get the same one. */
  dirFor: (orgId: OrgId) => string;
  /** Refuses an organisation the server does not hold, so no directory is made for it. */
  known?: (orgId: OrgId) => boolean;
}

/** The snapshot storage of every organisation: each has a directory of its own. */
export class FsSnapshotBlobsRoot implements OrgScoped<FsSnapshotBlobs> {
  private readonly root: OrgScoped<FsSnapshotBlobs>;
  constructor(o: FsSnapshotBlobsRootOptions) {
    this.root = perOrg(
      (orgId) => new FsSnapshotBlobs(o.dirFor(orgId)),
      o.known ? { known: o.known } : {},
    );
  }
  forOrg(orgId: OrgId): FsSnapshotBlobs {
    return this.root.forOrg(orgId);
  }
}
