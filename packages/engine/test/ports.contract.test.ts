import { describe, expect, it } from 'vitest';
import {
  InMemoryArtifactStore,
  InMemoryAuditBlobs,
  InMemoryAuditLedger,
  InMemoryEventLog,
  InMemoryMemoryStore,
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
  storeContract,
  storeIsolationContract,
} from '../src/testing/index.js';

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
