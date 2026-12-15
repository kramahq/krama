import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AuditBlobRef } from '@kramahq/contract';
import { perOrg, type AuditBlobs, type OrgScoped } from '@kramahq/engine';
import type { OrgId } from '@kramahq/contract';
import { renameWithRetry } from './store.js';

const SHA = /^[0-9a-f]{64}$/;

/**
 * Bodies too large to keep inline in an audit record, on disk by content hash (`<dir>/<aa>/<bb>/<sha256>`), written to
 * a temp file and renamed into place so a crash never leaves a half-written blob under its final name. Identical bytes
 * are stored once. Nothing here deletes; retention is a separate, audited operation.
 */
export class FsAuditBlobs implements AuditBlobs {
  constructor(private readonly dir: string) {
    mkdirSync(join(dir, 'tmp'), { recursive: true });
  }

  private path(sha: string): string {
    return join(this.dir, sha.slice(0, 2), sha.slice(2, 4), sha);
  }

  async put(bytes: Uint8Array, mediaType: string): Promise<AuditBlobRef> {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const dest = this.path(sha256);
    if (!(await this.has(sha256))) {
      mkdirSync(dirname(dest), { recursive: true });
      const tmp = join(
        this.dir,
        'tmp',
        `${sha256}.${process.pid}.${Math.random().toString(36).slice(2)}`,
      );
      await writeFile(tmp, bytes);
      try {
        await renameWithRetry(tmp, dest);
      } catch (e) {
        await unlink(tmp).catch(() => undefined);
        if (!(await this.has(sha256))) throw e; // another writer stored the same content first: fine
      }
    }
    return { sha256, bytes: bytes.byteLength, mediaType };
  }

  async get(sha256: string): Promise<Uint8Array | undefined> {
    if (!SHA.test(sha256)) return undefined;
    try {
      return new Uint8Array(await readFile(this.path(sha256)));
    } catch {
      return undefined;
    }
  }

  async has(sha256: string): Promise<boolean> {
    if (!SHA.test(sha256)) return false;
    return stat(this.path(sha256)).then(
      () => true,
      () => false,
    );
  }
}

export interface FsAuditBlobsRootOptions {
  /** The directory of one organisation's blobs. Different organisations must never get the same one. */
  dirFor: (orgId: OrgId) => string;
  /** Refuses an organisation the server does not hold (`org_unavailable`), so no directory is made for it. */
  known?: (orgId: OrgId) => boolean;
}

/**
 * The audit blob store of every organisation: each has a directory of its own, so identical bytes in two organisations are
 * two files, and a hash that is known in one is not found in another.
 */
export class FsAuditBlobsRoot implements OrgScoped<FsAuditBlobs> {
  private readonly root: OrgScoped<FsAuditBlobs>;
  constructor(o: FsAuditBlobsRootOptions) {
    this.root = perOrg(
      (orgId) => new FsAuditBlobs(o.dirFor(orgId)),
      o.known ? { known: o.known } : {},
    );
  }
  forOrg(orgId: OrgId): FsAuditBlobs {
    return this.root.forOrg(orgId);
  }
}
