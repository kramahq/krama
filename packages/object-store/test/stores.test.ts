import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { BlobServiceClient } from '@azure/storage-blob';
import type { OrgId } from '@kramahq/contract';
import { ArtifactTooLargeError } from '@kramahq/engine';
import {
  FakeClock,
  InMemoryTenantStore,
  ORG_A,
  ORG_B,
  SequentialIds,
  artifactStoreContract,
  artifactStoreIsolationContract,
  auditBlobsIsolationContract,
} from '@kramahq/engine/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MemoryObjectStorage,
  checkStorage,
  copyFilesToStorage,
  objectStores,
  openObjectStorage,
  type ObjectStorage,
} from '../src/index.js';

const base = mkdtempSync(join(tmpdir(), 'krama objects '));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(base, `case-${n++}`);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const enc = (s: string) => new TextEncoder().encode(s);
async function* chunks(b: Uint8Array, size = 1024 * 1024) {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}

/** Each opens an empty place of its own. The last two need a server: CI starts one of each (`object-store` job). */
const S3 = process.env['KRAMA_TEST_S3_ENDPOINT'];
const AZURE = process.env['KRAMA_TEST_AZURE_CONNECTION_STRING'];
const bucket = 'krama-test';
const drivers: {
  name: string;
  on: boolean;
  prepare?: () => Promise<void>;
  open: () => Promise<ObjectStorage>;
}[] = [
  { name: 'memory', on: true, open: async () => new MemoryObjectStorage() },
  {
    name: 's3',
    on: !!S3,
    prepare: async () => {
      const c = new S3Client({ region: 'us-east-1', endpoint: S3!, forcePathStyle: true });
      await c.send(new CreateBucketCommand({ Bucket: bucket })).catch((e: Error) => {
        if (!/BucketAlready/.test(e.name)) throw e;
      });
      c.destroy();
    },
    open: () =>
      openObjectStorage({
        kind: 's3',
        bucket,
        region: 'us-east-1',
        prefix: `${randomUUID()}/`,
        endpoint: S3!,
        forcePathStyle: true,
      }),
  },
  {
    name: 'azure',
    on: !!AZURE,
    prepare: async () => {
      await BlobServiceClient.fromConnectionString(AZURE!)
        .getContainerClient(bucket)
        .createIfNotExists();
    },
    open: () =>
      openObjectStorage({
        kind: 'azure',
        container: bucket,
        prefix: `${randomUUID()}/`,
        connectionString: AZURE!,
      }),
  },
];

for (const driver of drivers)
  describe.runIf(driver.on)(`object storage: ${driver.name}`, () => {
    beforeAll(async () => driver.prepare?.());

    const stores = (storage: ObjectStorage, tmpDir = fresh(), maxBytes?: number) => {
      const tenants = new InMemoryTenantStore();
      return objectStores({
        storage,
        encrypted: false,
        tmpDir,
        catalogFor: (org) => tenants.forOrg(org).artifacts,
        ids: new SequentialIds(),
        clock: new FakeClock(),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      });
    };
    const about = {
      runId: 'run_1',
      name: 'f.bin',
      type: 'file',
      mediaType: 'application/octet-stream',
      producer: { type: 'user', id: 'u1' } as const,
    };

    // The same suites the stores on disk pass.
    const h = { describe, it, expect } as never;
    artifactStoreContract(h, async () => stores(await driver.open()).artifacts.forOrg(ORG_A));
    artifactStoreIsolationContract(h, async () => stores(await driver.open()).artifacts);
    auditBlobsIsolationContract(h, async () => stores(await driver.open()).auditBlobs);

    it('stores, ranges, lists and removes objects', async () => {
      const s = await driver.open();
      await s.put('a/one', { bytes: enc('0123456789') });
      await s.put('a/b/two', { bytes: enc('two') });
      await s.put('c', { bytes: new Uint8Array() });
      const text = async (r?: { start: number; end: number }) =>
        new TextDecoder().decode(await s.get('a/one', r));
      expect(await text()).toBe('0123456789');
      expect(await text({ start: 2, end: 5 })).toBe('2345');
      expect(await text({ start: 8, end: 99 })).toBe('89');
      expect((await s.get('a/one', { start: 20, end: 30 }))?.byteLength).toBe(0);
      expect((await s.get('a/one', { start: 5, end: 4 }))?.byteLength).toBe(0);
      expect((await s.get('c'))?.byteLength).toBe(0);
      expect(await s.size('a/one')).toBe(10);
      expect(await s.size('c')).toBe(0);
      for (const absent of [await s.size('no'), await s.get('no'), await s.stream('no')])
        expect(absent).toBeUndefined();
      expect(await s.get('no', { start: 0, end: 1 })).toBeUndefined();
      const keys: string[] = [];
      for await (const k of s.list('a/')) keys.push(k);
      expect(keys.sort()).toEqual(['a/b/two', 'a/one']);
      expect(await s.folders('a/')).toEqual(['b']);
      await s.remove('a/one');
      await s.remove('a/one');
      expect(await s.size('a/one')).toBeUndefined();
      s.close();
    });

    it('keeps a large upload whole, leaves nothing on this machine, and writes it out as a file', async () => {
      const tmpDir = fresh();
      const store = stores(await driver.open(), tmpDir).artifacts.forOrg(ORG_A);
      const bytes = randomBytes(20 * 1024 * 1024 + 7); // more than one part of a multipart upload
      const a = await store.putStream({ ...about, stream: chunks(bytes) });
      expect(a).toMatchObject({ size: bytes.length, sha256: sha(bytes) });
      expect(readdirSync(tmpDir)).toEqual([]);
      const part = await store.read(a.id, { start: 9_000_000, end: 9_000_999 });
      expect(Buffer.compare(part!.bytes, bytes.subarray(9_000_000, 9_001_000))).toBe(0);

      const dest = join(fresh(), 'inputs', 'f.bin');
      expect(await store.materialize!(a.id, dest)).toBe('copied');
      expect(sha(readFileSync(dest))).toBe(a.sha256);
      expect(statSync(dest).mode & 0o222).toBe(0);
      // An agent that changed its copy gets the stored bytes back, and the stored ones never changed.
      chmodSync(dest, 0o644);
      writeFileSync(dest, 'changed');
      await store.materialize!(a.id, dest);
      expect(sha(readFileSync(dest))).toBe(a.sha256);
      expect(readdirSync(join(dest, '..'))).toEqual(['f.bin']);
    });

    it('keeps the parts of a run’s snapshot, refuses a wrong one, and removes only that run’s', async () => {
      const tmpDir = fresh();
      const s = stores(await driver.open(), tmpDir).snapshots;
      const a = s.forOrg(ORG_A);
      const bytes = randomBytes(100_000);
      const part = { sha256: sha(bytes), bytes: bytes.length };
      await a.put('run_1', part, chunks(bytes, 999));
      await a.put('run_10', part, chunks(bytes));
      expect(await a.has('run_1', part)).toBe(true);
      expect(await a.has('run_1', { ...part, bytes: 5 })).toBe(false);
      const got = await a.read('run_1', part.sha256, { start: 10, end: 19 });
      expect(Buffer.compare(got!, bytes.subarray(10, 20))).toBe(0);
      for (const wrong of [
        { ...part, bytes: 5 },
        { ...part, bytes: part.bytes + 1 },
        { ...part, sha256: 'a'.repeat(64) },
      ])
        await expect(a.put('run_2', wrong, chunks(bytes))).rejects.toThrow();
      expect((await a.runs()).sort()).toEqual(['run_1', 'run_10']);
      expect(await s.forOrg(ORG_B).runs()).toEqual([]);
      expect(await s.forOrg(ORG_B).has('run_1', part)).toBe(false);
      await a.remove('run_1');
      await a.remove('run_1');
      expect(await a.runs()).toEqual(['run_10']);
      await expect(a.put('../x', part, chunks(bytes))).rejects.toThrow('Not a run id');
      expect(readdirSync(tmpDir)).toEqual([]);
    });

    it('is checked at start and leaves nothing of the check behind', async () => {
      const s = await driver.open();
      await checkStorage(s);
      for await (const k of s.list('')) expect(k).toBeUndefined();
    });
  });

describe('object stores', () => {
  const setup = (maxBytes?: number) => {
    const storage = new MemoryObjectStorage();
    const tenants = new InMemoryTenantStore();
    const artifacts = objectStores({
      storage,
      encrypted: false,
      tmpDir: fresh(),
      catalogFor: (org: OrgId) => tenants.forOrg(org).artifacts,
      ids: new SequentialIds(),
      clock: new FakeClock(),
      known: (org) => org !== ORG_B,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    }).artifacts;
    return { storage, artifacts };
  };
  const input = {
    runId: 'run_1',
    name: 'f',
    type: 'file',
    mediaType: 'text/plain',
    producer: { type: 'user', id: 'u1' } as const,
  };

  it('sends identical bytes once, under the organisation and the path they have on disk', async () => {
    const { storage, artifacts } = setup();
    let puts = 0;
    const put = storage.put.bind(storage);
    storage.put = (...a) => (puts++, put(...a));
    const store = artifacts.forOrg(ORG_A);
    const { sha256: h } = await store.put({ ...input, bytes: enc('same') });
    await store.put({ ...input, bytes: enc('same') });
    expect(puts).toBe(1);
    expect([...storage.objects.keys()]).toEqual([
      `orgs/${ORG_A}/artifacts/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}`,
    ]);
    expect(() => artifacts.forOrg(ORG_B)).toThrow();
  });

  it('refuses what is too large before anything is sent', async () => {
    const { storage, artifacts } = setup(10);
    const store = artifacts.forOrg(ORG_A);
    const big = enc('more than ten bytes');
    await expect(store.put({ ...input, bytes: big })).rejects.toThrow(ArtifactTooLargeError);
    await expect(store.putStream({ ...input, stream: chunks(big) })).rejects.toThrow(
      ArtifactTooLargeError,
    );
    expect(storage.objects.size).toBe(0);
  });

  it('never hands an agent bytes that are not the recorded ones', async () => {
    const { storage, artifacts } = setup();
    const store = artifacts.forOrg(ORG_A);
    const a = await store.put({ ...input, bytes: enc('right') });
    for (const k of storage.objects.keys()) storage.objects.set(k, enc('wrong'));
    const dest = join(fresh(), 'f');
    await expect(store.materialize!(a.id, dest)).rejects.toThrow('does not match');
    expect(existsSync(dest)).toBe(false);
  });

  it('says what is wrong with a store that cannot be used', async () => {
    const storage = new MemoryObjectStorage();
    storage.put = () => Promise.reject(new Error('Access Denied'));
    await expect(checkStorage(storage)).rejects.toThrow(/memory:.*cannot be used: Access Denied/);
  });

  it('copies an installation’s files once, and picks up after a copy that stopped', async () => {
    const home = fresh();
    const h = sha(enc('kept'));
    const at = join(home, 'orgs', 'org_local', 'artifacts', h.slice(0, 2), h.slice(2, 4));
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, h), 'kept');
    mkdirSync(join(home, 'orgs', 'org_local', 'artifacts', 'tmp'));
    writeFileSync(join(home, 'orgs', 'org_local', 'artifacts', 'tmp', 'upload.1.x'), 'half');
    mkdirSync(join(home, 'orgs', 'org_local', 'packs'));
    writeFileSync(join(home, 'orgs', 'org_local', 'packs', 'registry.json'), '{}');
    const storage = new MemoryObjectStorage();
    expect(await copyFilesToStorage(home, storage)).toEqual({ copied: 1, skipped: 0 });
    expect(await copyFilesToStorage(home, storage)).toEqual({ copied: 0, skipped: 1 });
    expect([...storage.objects.keys()]).toEqual([
      `orgs/org_local/artifacts/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}`,
    ]);
    expect(existsSync(join(at, h))).toBe(true);
    expect(await copyFilesToStorage(fresh(), storage)).toEqual({ copied: 0, skipped: 0 });
  });
});
