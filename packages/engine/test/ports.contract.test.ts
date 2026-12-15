import { describe, expect, it } from 'vitest';
import {
  InMemoryArtifactStore,
  InMemoryAuditBlobs,
  InMemoryAuditLedger,
  InMemoryEventLog,
  InMemoryMemoryStore,
  FakePackRepository,
  InMemoryOrgScoped,
  InMemoryStore,
  InMemoryTenantStore,
  FakeClock,
  artifactStoreContract,
  artifactStoreIsolationContract,
  auditBlobsIsolationContract,
  auditLedgerIsolationContract,
  eventLogContract,
  eventLogIsolationContract,
  memoryStoreIsolationContract,
  packRepositoryIsolationContract,
  storeContract,
  storeIsolationContract,
  transcriptIsolationContract,
} from '../src/testing/index.js';
import { OrgTranscripts } from '../src/application/index.js';
import type { Pack } from '@kramahq/contract';

const h = { describe, it, expect } as never;

storeContract(h, () => new InMemoryStore());
eventLogContract(h, (o) => new InMemoryEventLog(new FakeClock(), o?.retain), {
  supportsRetention: true,
});
artifactStoreContract(h, () => new InMemoryArtifactStore());

// Cross-organisation cases: the in-memory roots keep each organisation's data apart for real.
storeIsolationContract(h, () => new InMemoryTenantStore());
eventLogIsolationContract(h, () => new InMemoryOrgScoped(() => new InMemoryEventLog()));
artifactStoreIsolationContract(h, () => new InMemoryOrgScoped(() => new InMemoryArtifactStore()));
auditLedgerIsolationContract(h, () => new InMemoryOrgScoped(() => new InMemoryAuditLedger()));
auditBlobsIsolationContract(h, () => new InMemoryOrgScoped(() => new InMemoryAuditBlobs()));
transcriptIsolationContract(h, () => {
  const ledger = new InMemoryOrgScoped(() => new InMemoryAuditLedger());
  const blobs = new InMemoryOrgScoped(() => new InMemoryAuditBlobs());
  return { transcript: new OrgTranscripts({ ledger, blobs }), ledger, blobs };
});
packRepositoryIsolationContract(
  h,
  () => {
    const root = new InMemoryOrgScoped(() => new FakePackRepository([]));
    return { root, install: (org, pack) => root.forOrg(org).add(pack) };
  },
  {
    id: 'isolated-pack',
    name: 'Isolated',
    version: '1.0.0',
    source: { url: 'https://example.com/p.git', ref: 'main', sha: 'a'.repeat(40) },
  } as unknown as Pack,
);
memoryStoreIsolationContract(h, () => new InMemoryOrgScoped(() => new InMemoryMemoryStore()), {
  id: 'mem_iso1',
  scope: { type: 'project', id: 'proj_1' },
  type: 'semantic',
  content: 'Use make test-integration',
  tags: ['testing'],
  status: 'active',
  trust: 'trusted',
  confidence: { initial: 1, current: 1 },
  provenance: { method: 'human' },
  contentHash: 'h',
  version: 1,
  access: { read: [], write: [] },
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  links: {},
} as never);
