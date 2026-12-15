import {
  bigserial,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/**
 * The organisation a row belongs to (ADR-0036). Every tenant-owned table has it; a row is only ever read or written by
 * that organisation's store, and row-level security (migration 0004) refuses every other. Ids are unique within an
 * organisation, so keys start with it.
 */
const orgId = () => text('org_id').notNull();

/**
 * The organisations this database holds. Not tenant data itself (it is the directory of tenants), so it has no
 * row-level security; a local install holds one, `org_local`.
 */
export const organizations = pgTable('organizations', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: text('created_at').notNull(),
});

/**
 * One schema for PGlite (local) and Postgres (hosted). Entities are stored as `jsonb` documents
 * (the contract shape is the source of truth); only columns we filter or sort on are promoted.
 * Timestamps are ISO-8601 UTC text, which sorts correctly and round-trips exactly.
 */
export const runs = pgTable(
  'runs',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull(),
    packId: text('pack_id').notNull(),
    projectId: text('project_id'),
    title: text('title').notNull(),
    createdAt: text('created_at').notNull(),
    idempotencyKey: text('idempotency_key'),
    data: jsonb('data').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index('runs_status_idx').on(t.orgId, t.status),
    index('runs_pack_idx').on(t.orgId, t.packId),
    index('runs_project_idx').on(t.orgId, t.projectId),
    index('runs_created_idx').on(t.orgId, t.createdAt),
    uniqueIndex('runs_idem_idx').on(t.orgId, t.idempotencyKey),
  ],
);

export const decisions = pgTable(
  'decisions',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    version: integer('version').notNull(),
    runId: text('run_id'),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    createdAt: text('created_at').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index('decisions_run_idx').on(t.orgId, t.runId),
    index('decisions_status_idx').on(t.orgId, t.status),
  ],
);

export const steps = pgTable(
  'steps',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    version: integer('version').notNull(),
    runId: text('run_id').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] }), index('steps_run_idx').on(t.orgId, t.runId)],
);

export const projects = pgTable(
  'projects',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    version: integer('version').notNull(),
    name: text('name').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] })],
);

export const artifacts = pgTable(
  'artifacts',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    runId: text('run_id'),
    phaseId: text('phase_id'),
    type: text('type').notNull(),
    status: text('status').notNull(),
    supersedes: text('supersedes'),
    createdAt: text('created_at').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index('artifacts_run_idx').on(t.orgId, t.runId),
    index('artifacts_supersedes_idx').on(t.orgId, t.supersedes),
  ],
);

export const audit = pgTable(
  'audit',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    orgId: orgId(),
    id: text('id').notNull(),
    at: text('at').notNull(),
    actorId: text('actor_id').notNull(),
    action: text('action').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [
    index('audit_org_idx').on(t.orgId, t.seq),
    index('audit_action_idx').on(t.orgId, t.action),
    index('audit_actor_idx').on(t.orgId, t.actorId),
  ],
);

export const usageEntries = pgTable(
  'usage_entries',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    orgId: orgId(),
    runId: text('run_id').notNull(),
    at: text('at').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [index('usage_run_idx').on(t.orgId, t.runId)],
);

export const memoryRecords = pgTable(
  'memory_records',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    version: integer('version').notNull(),
    scopeType: text('scope_type').notNull(),
    scopeId: text('scope_id').notNull(),
    status: text('status').notNull(),
    createdAt: text('created_at').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index('memory_scope_idx').on(t.orgId, t.scopeType, t.scopeId),
    index('memory_status_idx').on(t.orgId, t.status),
  ],
);

/**
 * Persisted event log. `seq` is the cursor (SSE id): one sequence for the whole database, so the cursors of one
 * organisation increase but are not consecutive. Retention is by count and age, per organisation.
 */
export const events = pgTable(
  'events',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    orgId: orgId(),
    type: text('type').notNull(),
    at: text('at').notNull(),
    runId: text('run_id'),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [
    index('events_org_idx').on(t.orgId, t.seq),
    index('events_run_idx').on(t.orgId, t.runId, t.seq),
    index('events_type_idx').on(t.orgId, t.type, t.seq),
    index('events_subject_idx').on(t.orgId, t.subjectType, t.subjectId, t.seq),
  ],
);

/**
 * The hash-chained audit record (ADR-0013). Append-only: triggers refuse UPDATE, DELETE and TRUNCATE (migration
 * 0002). `record` is the whole record as canonical JSON text, not jsonb, so what is hashed is exactly what is stored
 * (jsonb would reorder keys and rewrite numbers); the other columns are copies kept for filtering. Chains are per
 * organisation: two organisations' `control` chains are two chains.
 */
export const auditRecords = pgTable(
  'audit_records',
  {
    orgId: orgId(),
    chain: text('chain').notNull(),
    seq: integer('seq').notNull(),
    id: text('id').notNull(),
    at: text('at').notNull(),
    kind: text('kind').notNull(),
    actorId: text('actor_id').notNull(),
    runId: text('run_id'),
    sourceEventId: text('source_event_id'),
    record: text('record').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.chain, t.seq] }),
    uniqueIndex('audit_records_source_idx').on(t.orgId, t.chain, t.sourceEventId),
    index('audit_records_at_idx').on(t.orgId, t.chain, t.at),
    index('audit_records_kind_idx').on(t.orgId, t.kind, t.at),
  ],
);

/** The latest position of each chain. It serialises writers (the row is locked while a record is appended) and is what `verify` compares the chain's end with. It only moves forward. */
export const auditHeads = pgTable(
  'audit_heads',
  {
    orgId: orgId(),
    chain: text('chain').notNull(),
    seq: integer('seq').notNull(),
    hash: text('hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.chain] })],
);

export const schedules = pgTable(
  'schedules',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull(),
    packId: text('pack_id').notNull(),
    projectId: text('project_id'),
    data: jsonb('data').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index('schedules_status_idx').on(t.orgId, t.status),
    index('schedules_pack_idx').on(t.orgId, t.packId),
    index('schedules_project_idx').on(t.orgId, t.projectId),
  ],
);

/**
 * The single timer row behind every trigger. `payload` is opaque to the store. A job is due when it is `pending` and
 * `due_at` has passed, or `claimed` and `lease_until` has passed; `jobs_claim_idx` serves that query, for one
 * organisation and for the timer loop that claims across all of them.
 */
export const jobs = pgTable(
  'jobs',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    kind: text('kind').notNull(),
    dueAt: text('due_at').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull(),
    owner: text('owner'),
    dedupeKey: text('dedupe_key'),
    attempts: integer('attempts').notNull(),
    leaseUntil: text('lease_until'),
    lastError: text('last_error'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index('jobs_claim_idx').on(t.status, t.dueAt),
    index('jobs_owner_idx').on(t.orgId, t.owner),
    // Only jobs that are not final hold their key; a finished job frees it.
    uniqueIndex('jobs_dedupe_idx')
      .on(t.orgId, t.dedupeKey)
      .where(sql`${t.status} in ('pending', 'claimed')`),
  ],
);
