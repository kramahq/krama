import {
  bigint,
  bigserial,
  boolean,
  foreignKey,
  index,
  integer,
  json,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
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

/**
 * The limits set for an organisation (ADR-0036): the quotas it has its own value for, as a document (`null` is no limit,
 * a quota not in it follows the deployment's default). One row per organisation, under the same row-level security.
 */
export const orgQuotas = pgTable('org_quotas', {
  orgId: text('org_id').primaryKey(),
  overrides: jsonb('overrides').notNull(),
  updatedAt: text('updated_at').notNull(),
  updatedBy: text('updated_by'),
});

/**
 * Running totals of an organisation, kept as work happens (runs created today, sandbox time this month, bytes of
 * artifacts) so reading usage never scans runs or files. The key names the counter and its period. The row named `lock`
 * is only ever locked: it serialises the decisions about free slots of one organisation.
 */
export const orgCounters = pgTable(
  'org_counters',
  {
    orgId: orgId(),
    key: text('key').notNull(),
    value: bigint('value', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.key] })],
);

// ---- Identity (ADR-0038) ------------------------------------------------------------
//
// People, their memberships, the providers each organisation connects, sign-in sessions and attempts. Every table is
// under forced row-level security (migration 0005). The organisation-owned ones (connections, their domains,
// memberships) follow the organisation of the transaction like every tenant table. Sign-in has to find some things
// before any organisation is known; each such lookup is a narrow, named exception in the table's one policy, opened by a
// setting that names exactly what is looked up (a domain, a person, a session's digest), so a transaction that sets
// nothing sees nothing:
//
// - `identity_connection_domains` with `app.identity_domain` = a domain: which (organisation, connection) pairs take that
//   domain, nothing more; `*` only tells whether any connection exists. The connection itself is then read in its own
//   organisation's transaction.
// - `identity_users` with `app.user_id`, or `app.user_issuer` and `app.user_subject`: that one person.
// - `identity_memberships` with `app.user_id`: that person's memberships, in every organisation.
// - `identity_sessions` with `app.session_key` (one session), `app.user_id` (that person's sessions), or
//   `app.identity_sweep` = a time (only sessions that have ended by then, to remove them).
// - `identity_sign_in_attempts` with `app.attempt_key` (one attempt), `app.identity_sweep` (expired ones), or
//   `app.identity_attempts` = `count` (to count open attempts; each row is a digest, an encrypted blob and a time).
// - `identity_connections` with `app.identity_config` = `prune`: connections from the server's identity file, to remove
//   those no longer in it. Nothing can be written that way.
//
// Credentials, ID tokens and sign-in attempts are stored encrypted (AES-256-GCM, see `SecretBox`), or as a reference to
// an environment variable or file; sessions and attempts are keyed by the digest of their cookie value.

/** A person, as the provider's subject at the provider's issuer. Not tenant data: a person may belong to several. */
export const identityUsers = pgTable(
  'identity_users',
  {
    id: text('id').primaryKey(),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    name: text('name').notNull(),
    email: text('email'),
    createdAt: text('created_at').notNull(),
    lastSignInAt: text('last_sign_in_at'),
  },
  (t) => [uniqueIndex('identity_users_subject_idx').on(t.issuer, t.subject)],
);

/** A person's roles in an organisation. `seq` keeps the order they joined in. */
export const identityMemberships = pgTable(
  'identity_memberships',
  {
    orgId: orgId(),
    userId: text('user_id').notNull(),
    roles: jsonb('roles').notNull(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId] }),
    index('identity_memberships_user_idx').on(t.userId, t.seq),
  ],
);

/**
 * An organisation's connection to a provider. `data` holds everything but the credential; the credential is either
 * `credential_sealed` (encrypted) or `credential_ref` (where to read it). Connection ids are unique across organisations,
 * so a put for another organisation's id fails instead of creating a twin.
 */
export const identityConnections = pgTable(
  'identity_connections',
  {
    orgId: orgId(),
    id: text('id').primaryKey(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    source: text('source').notNull(),
    enabled: boolean('enabled').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    data: jsonb('data').notNull(),
    credentialSealed: text('credential_sealed'),
    credentialRef: jsonb('credential_ref'),
  },
  (t) => [index('identity_connections_org_idx').on(t.orgId, t.createdAt, t.seq)],
);

/** The lookup sign-in starts from: the email domains each enabled connection takes. Nothing else is in it. */
export const identityConnectionDomains = pgTable(
  'identity_connection_domains',
  {
    domain: text('domain').notNull(),
    orgId: orgId(),
    connectionId: text('connection_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.domain, t.orgId, t.connectionId] }),
    index('identity_connection_domains_connection_idx').on(t.connectionId),
    foreignKey({
      name: 'identity_connection_domains_connection_fk',
      columns: [t.connectionId],
      foreignColumns: [identityConnections.id],
    }).onDelete('cascade'),
  ],
);

/** A sign-in session, under the digest of its cookie value. Times are epoch milliseconds. */
export const identitySessions = pgTable(
  'identity_sessions',
  {
    key: text('key').primaryKey(),
    userId: text('user_id').notNull(),
    orgId: text('org_id').notNull(),
    connectionId: text('connection_id').notNull(),
    idTokenSealed: text('id_token_sealed'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
    lastSeenAt: bigint('last_seen_at', { mode: 'number' }).notNull(),
    idleMs: bigint('idle_ms', { mode: 'number' }).notNull(),
  },
  (t) => [
    index('identity_sessions_user_idx').on(t.userId),
    index('identity_sessions_expires_idx').on(t.expiresAt),
  ],
);

/** A sign-in in progress, under the digest of its cookie value; everything it holds is in `sealed`. */
export const identitySignInAttempts = pgTable(
  'identity_sign_in_attempts',
  {
    key: text('key').primaryKey(),
    sealed: text('sealed').notNull(),
    expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  },
  (t) => [index('identity_sign_in_attempts_expires_idx').on(t.expiresAt)],
);

// ---- Runner identity (ADR-0038, ADR-0035) ---------------------------------------------
//
// Runners as principals of an organisation, their one-time enrolment tokens and the organisation's attach settings
// (tenant tables, migration 0007), and the authorization server's own storage: artifacts (codes, grants, interactions,
// replay marks) and signing keys, which belong to no organisation. All under forced row-level security. The lookups the
// authorization server makes before it knows an organisation are narrow, named exceptions in each table's one policy:
//
// - `runner_records` with `app.runner_id` (one runner by id: the `client_id` of a request) or `app.runner_grant` (the
//   pending runner waiting under one grant).
// - `runner_enrolments` with `app.enrol_digest`: the one token with that digest, to spend it. The digest is a SHA-256 of
//   a 256-bit secret, so it cannot be guessed.
// - `oauth_artifacts` with `app.oauth_key` (one artifact), `app.oauth_grant` (a grant's), `app.oauth_uid`,
//   `app.oauth_user_code`, or `app.oauth_sweep` = a time (only what has expired by then).
// - `oauth_signing_keys` with `app.oauth_keys` = `all`.
//
// Artifacts and signing keys are stored encrypted (AES-256-GCM, `SecretBox`) under the identity key.

/** A runner: the OAuth client of one machine or sandbox, owned by the person who attached it. The id is unique overall. */
export const runnerRecords = pgTable(
  'runner_records',
  {
    orgId: orgId(),
    id: text('id').primaryKey(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    status: text('status').notNull(),
    ownerId: text('owner_id').notNull(),
    grantId: text('grant_id'),
    createdAt: text('created_at').notNull(),
    data: jsonb('data').notNull(),
  },
  (t) => [
    index('runner_records_org_idx').on(t.orgId, t.createdAt, t.seq),
    index('runner_records_owner_idx').on(t.orgId, t.ownerId),
    uniqueIndex('runner_records_grant_idx')
      .on(t.grantId)
      .where(sql`${t.grantId} is not null`),
  ],
);

/** A one-time enrolment token, by the digest of its value. */
export const runnerEnrolments = pgTable(
  'runner_enrolments',
  {
    orgId: orgId(),
    id: text('id').primaryKey(),
    digest: text('digest').notNull(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    usedAt: text('used_at'),
    data: jsonb('data').notNull(),
  },
  (t) => [
    uniqueIndex('runner_enrolments_digest_idx').on(t.digest),
    index('runner_enrolments_org_idx').on(t.orgId, t.createdAt),
  ],
);

/** An organisation's runner settings (enrolment on or off, the role that may attach). */
export const runnerSettings = pgTable('runner_settings', {
  orgId: text('org_id').primaryKey(),
  data: jsonb('data').notNull(),
});

/** What the authorization server keeps: one row per artifact, the payload sealed. */
export const oauthArtifacts = pgTable(
  'oauth_artifacts',
  {
    id: text('id').primaryKey(),
    model: text('model').notNull(),
    grantId: text('grant_id'),
    uid: text('uid'),
    userCode: text('user_code'),
    sealed: text('sealed').notNull(),
    expiresAt: bigint('expires_at', { mode: 'number' }),
  },
  (t) => [
    index('oauth_artifacts_grant_idx').on(t.grantId),
    index('oauth_artifacts_uid_idx').on(t.uid),
    index('oauth_artifacts_user_code_idx').on(t.userCode),
    index('oauth_artifacts_expires_idx').on(t.expiresAt),
  ],
);

/** The authorization server's signing keys, the private half sealed. */
export const oauthSigningKeys = pgTable('oauth_signing_keys', {
  kid: text('kid').primaryKey(),
  alg: text('alg').notNull(),
  sealed: text('sealed').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  retireAt: bigint('retire_at', { mode: 'number' }),
});

/**
 * An organisation's named secrets (ADR-0036, ADR-0035). Everything about a secret but its value is plain; the value is
 * `sealed` (AES-256-GCM under a key derived for the organisation, bound to the organisation and the key) or, when the
 * organisation keeps its secrets in an external manager, absent and read from there.
 */
export const orgSecrets = pgTable(
  'org_secrets',
  {
    orgId: orgId(),
    /** The name looked up by: upper case, non-alphanumerics as `_`. */
    key: text('key').notNull(),
    /** The name as given, for display. */
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    description: text('description').notNull().default(''),
    provider: text('provider'),
    env: text('env'),
    location: text('location').notNull().default('internal'),
    sealed: text('sealed'),
    createdBy: text('created_by').notNull(),
    createdAt: text('created_at').notNull(),
    updatedBy: text('updated_by').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastUsedAt: text('last_used_at'),
    lastUsedRunId: text('last_used_run_id'),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.key] })],
);

/** How an organisation keeps its secrets: internally, or in an external manager (its token sealed). */
export const orgSecretSettings = pgTable('org_secret_settings', {
  orgId: text('org_id').primaryKey(),
  data: jsonb('data').notNull(),
  sealedToken: text('sealed_token'),
});

/**
 * An organisation's tool catalogue: its decision about each tool (allowed, blocked, the description it pinned) and the
 * description of each tool it added itself. The tools that ship with Krama are not rows. No value of a secret is here:
 * a tool names the variables it reads.
 */
export const toolCatalogue = pgTable(
  'tool_catalogue',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    data: jsonb('data').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] })],
);

/**
 * The control-plane replicas that are running, each with the time of its last heartbeat (M13.6b). Not tenant data, so it
 * has no row-level security: it says which processes are alive, nothing about any organisation.
 */
export const replicas = pgTable('replicas', {
  id: text('id').primaryKey(),
  startedAt: text('started_at').notNull(),
  seenAt: text('seen_at').notNull(),
  info: jsonb('info').notNull(),
});

/**
 * Which replica drives a run, until `expires_at` (M13.6b). One row per run, kept after the run is released so the token only
 * grows. Tenant data under row-level security like `jobs`: the takeover scan sees the lapsed leases of every organisation
 * through `app.all_orgs = 'run_leases'`, which only this table honours.
 */
export const runLeases = pgTable(
  'run_leases',
  {
    orgId: orgId(),
    runId: text('run_id').notNull(),
    replicaId: text('replica_id').notNull(),
    token: bigint('token', { mode: 'number' }).notNull(),
    expiresAt: text('expires_at').notNull(),
    released: boolean('released').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.runId] }),
    index('run_leases_replica_idx').on(t.replicaId),
    index('run_leases_expiry_idx').on(t.expiresAt),
  ],
);

/**
 * Settings of the deployment itself, one document each (M13.6b): the staged rollout of runner versions is the first. Not
 * tenant data, so no row-level security: it belongs to the platform, and every replica must read and write the same one.
 */
export const deploymentSettings = pgTable('deployment_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/**
 * An organisation's JSON documents (its installed packs and agents, its pins, its git home, what it makes in the Studio)
 * when they are not files on one server's disk. `value` is `json` and not `jsonb`: the order of a pack's agents is part
 * of what was installed, and `jsonb` does not keep it. No value of a secret is here, only names.
 */
export const orgDocuments = pgTable(
  'org_documents',
  {
    orgId: orgId(),
    key: text('key').notNull(),
    /** Grows with every write. A write names the version it was made from. */
    version: bigint('version', { mode: 'number' }).notNull(),
    /** Absent once the document was removed; the row stays so the version never goes back. */
    value: json('value'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.key] })],
);

/** What one server at a time does for an organisation, such as changing one of its repositories, until `expires_at`. */
export const orgLeases = pgTable(
  'org_leases',
  {
    orgId: orgId(),
    name: text('name').notNull(),
    holder: text('holder').notNull(),
    token: bigint('token', { mode: 'number' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.name] })],
);

/**
 * The long-running operations of an organisation, for servers that share a database: any of them answers for one that
 * another runs. An open one whose `alive_until` has passed was being run by a server that is gone.
 */
export const orgOperations = pgTable(
  'org_operations',
  {
    orgId: orgId(),
    id: text('id').notNull(),
    /** Who asked for it: only they and an administrator of the organisation see it. */
    owner: text('owner').notNull(),
    open: boolean('open').notNull(),
    value: json('value').notNull(),
    aliveUntil: timestamp('alive_until', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index('org_operations_alive_idx').on(t.open, t.aliveUntil),
  ],
);

/**
 * The `Idempotency-Key`s of an organisation's callers, and what was answered. The row is made before the work starts, so
 * of two servers given the same request one does it. No answer and `alive_until` passed: the server that did it is gone.
 */
export const orgIdempotencyKeys = pgTable(
  'org_idempotency_keys',
  {
    orgId: orgId(),
    caller: text('caller').notNull(),
    key: text('key').notNull(),
    /** One use of the key: whoever made this row, and no later user of the same key, may answer it. */
    claim: text('claim').notNull(),
    fingerprint: text('fingerprint').notNull(),
    response: json('response'),
    aliveUntil: timestamp('alive_until', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.caller, t.key] }),
    index('org_idempotency_keys_expiry_idx').on(t.expiresAt),
  ],
);
