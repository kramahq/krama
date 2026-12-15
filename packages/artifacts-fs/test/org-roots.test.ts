import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrgId } from '@kramahq/contract';
import {
  FakeClock,
  InMemoryTenantStore,
  SequentialIds,
  artifactStoreIsolationContract,
  auditBlobsIsolationContract,
  ORG_A,
  ORG_B,
} from '@kramahq/engine/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { FsArtifactRoot, FsAuditBlobsRoot } from '../src/index.js';

const base = mkdtempSync(join(tmpdir(), 'krama org roots-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(base, `case-${n++}`);

const artifactRoot = (known?: (o: OrgId) => boolean, dir = fresh()) => {
  const store = new InMemoryTenantStore();
  return new FsArtifactRoot({
    dirFor: (org) => join(dir, org, 'artifacts'),
    catalogFor: (org) => store.forOrg(org).artifacts,
    ids: new SequentialIds(),
    clock: new FakeClock(),
    ...(known ? { known } : {}),
  });
};

// The same suites every adapter passes, now against files on disk.
artifactStoreIsolationContract({ describe, it, expect } as never, () => artifactRoot());
auditBlobsIsolationContract({ describe, it, expect } as never, () => {
  const dir = fresh();
  return new FsAuditBlobsRoot({ dirFor: (org) => join(dir, org, 'audit-blobs') });
});

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)).map((f) => join(e.name, f)) : [e.name],
  );

describe('per-organisation roots on disk', () => {
  it('stores identical audit content once in each organisation’s own directory', async () => {
    const dir = fresh();
    const root = new FsAuditBlobsRoot({ dirFor: (org) => join(dir, org, 'audit-blobs') });
    const bytes = new TextEncoder().encode('same content');
    const a = await root.forOrg(ORG_A).put(bytes, 'text/plain');
    const b = await root.forOrg(ORG_B).put(bytes, 'text/plain');
    expect(a.sha256).toBe(b.sha256);
    const inA = files(join(dir, ORG_A, 'audit-blobs')).filter((f) => f.endsWith(a.sha256));
    const inB = files(join(dir, ORG_B, 'audit-blobs')).filter((f) => f.endsWith(b.sha256));
    expect(inA).toHaveLength(1);
    expect(inB).toHaveLength(1);
  });

  it('keeps each organisation’s artifact bytes in its own directory and streams a Range as before', async () => {
    const dir = fresh();
    const root = artifactRoot(undefined, dir);
    const put = (org: OrgId, text: string) =>
      root.forOrg(org).put({
        runId: 'run_1',
        name: 'a.txt',
        type: 'file',
        mediaType: 'text/plain',
        producer: { type: 'user', id: 'u1' },
        bytes: new TextEncoder().encode(text),
      });
    const a = await put(ORG_A, '0123456789');
    await put(ORG_B, '0123456789');
    expect(files(join(dir, ORG_A, 'artifacts')).some((f) => f.endsWith(a.sha256))).toBe(true);
    expect(files(join(dir, ORG_B, 'artifacts')).some((f) => f.endsWith(a.sha256))).toBe(true);
    const part = await root.forOrg(ORG_A).read(a.id, { start: 2, end: 5 });
    expect(new TextDecoder().decode(part!.bytes)).toBe('2345');
    expect(part!.size).toBe(10);
  });

  it('makes no directory for an organisation the server does not know, and says so', () => {
    const dir = fresh();
    const known = new Set<OrgId>([ORG_A]);
    const root = artifactRoot((o) => known.has(o), dir);
    expect(() => root.forOrg(ORG_B)).toThrow(/does not know organisation org_isolationB/);
    expect(existsSync(join(dir, ORG_B))).toBe(false);
    expect(() => root.forOrg('org_../x' as OrgId)).toThrow();
    root.forOrg(ORG_A);
    expect(existsSync(join(dir, ORG_A, 'artifacts'))).toBe(true);
  });
});
