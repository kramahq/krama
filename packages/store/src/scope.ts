import { requireOrgId } from '@kramahq/engine';
import type { OrgId } from '@kramahq/contract';
import { sql } from 'drizzle-orm';
import type { Db } from './db.js';

/** The tables that hold tenant data. Each has `org_id` and the row-level security policy of migration 0004. */
export const TENANT_TABLES = [
  'runs',
  'decisions',
  'steps',
  'projects',
  'artifacts',
  'audit',
  'usage_entries',
  'memory_records',
  'events',
  'audit_records',
  'audit_heads',
  'schedules',
  'jobs',
  'identity_connections',
  'identity_connection_domains',
  'identity_memberships',
  'org_quotas',
  'org_counters',
  'runner_records',
  'runner_enrolments',
  'runner_settings',
  'org_secrets',
  'org_secret_settings',
  'run_leases',
  'tool_catalogue',
  'org_documents',
  'org_leases',
  'org_operations',
  'org_idempotency_keys',
] as const;

/**
 * The identity tables that belong to no one organisation, because sign-in reads them before it knows one: people,
 * sessions and sign-in attempts. Each is under forced row-level security that shows only what a lookup names (migration
 * 0005).
 */
export const IDENTITY_LOOKUP_TABLES = [
  'identity_users',
  'identity_sessions',
  'identity_sign_in_attempts',
  'oauth_artifacts',
  'oauth_signing_keys',
] as const;

/** The role a connection that would bypass row-level security drops to inside every transaction. */
export const APP_ROLE = 'krama_app';

/**
 * How this connection is kept under row-level security. A superuser, or a role with `BYPASSRLS`, is never subject to it,
 * not even with `FORCE ROW LEVEL SECURITY`; such a connection takes on `role` (a plain role) at the start of every
 * transaction. A connection that is already subject to it (a plain role that owns the tables) has no `role`.
 */
export interface RlsAccess {
  role?: string;
}

interface Row {
  rolsuper: unknown;
  rolbypassrls: unknown;
}
const rowsOf = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;
const yes = (v: unknown) => v === true || v === 't';

/**
 * Makes sure tenant queries on this connection are subject to row-level security, after the migrations have run. If the
 * connecting role bypasses it (the PGlite default user is a superuser, and so is many a hosted `postgres`), a plain
 * `krama_app` role is created when missing and given the table privileges, and every org transaction switches to it.
 * Creating the role needs a superuser or `CREATEROLE`; an operator who connects as a plain role needs none of this.
 */
export async function prepareRls(db: Db): Promise<RlsAccess> {
  const [me] = rowsOf<Row>(
    await db.execute(sql`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`),
  );
  if (!me || (!yes(me.rolsuper) && !yes(me.rolbypassrls))) return {};
  await db.transaction(async (tx) => {
    // Roles belong to the cluster, so two databases (or two servers starting at once) may race to create it.
    await tx.execute(sql`select pg_advisory_xact_lock(727275)`);
    const [has] = rowsOf<{ n: unknown }>(
      await tx.execute(sql`select count(*)::int as n from pg_roles where rolname = ${APP_ROLE}`),
    );
    if (Number(has?.n ?? 0) === 0)
      await tx.execute(sql.raw(`create role ${APP_ROLE} nologin nosuperuser nobypassrls`));
    const [where] = rowsOf<{ s: unknown }>(await tx.execute(sql`select current_schema() as s`));
    const schema = `"${String(where?.s ?? 'public').replace(/"/g, '""')}"`;
    await tx.execute(sql.raw(`grant usage on schema ${schema} to ${APP_ROLE}`));
    await tx.execute(
      sql.raw(
        `grant select, insert, update, delete on all tables in schema ${schema} to ${APP_ROLE}`,
      ),
    );
    await tx.execute(
      sql.raw(`grant usage, select on all sequences in schema ${schema} to ${APP_ROLE}`),
    );
    // Whoever connects must be able to take the role on (a superuser always can).
    if (!yes(me.rolsuper)) await tx.execute(sql.raw(`grant ${APP_ROLE} to current_user`));
  });
  return { role: APP_ROLE };
}

/**
 * Starts a transaction's scope: the plain role (when needed) and these `app.*` settings, all for this transaction only.
 * Called again in the same transaction, it changes them (the identity-key rotation goes organisation by organisation).
 */
export async function setScope(
  tx: Db,
  access: RlsAccess,
  settings: Record<string, string>,
): Promise<void> {
  return enter(tx, access, settings);
}

/** Starts a transaction's tenant scope: the plain role (when needed) and the organisation, both for this transaction only. */
async function enter(tx: Db, access: RlsAccess, settings: Record<string, string>): Promise<void> {
  const parts = Object.entries(settings).map(([k, v]) => sql`set_config(${k}, ${v}, true)`);
  if (access.role) parts.unshift(sql`set_config('role', ${access.role}, true)`);
  await tx.execute(sql`select ${sql.join(parts, sql`, `)}`);
}

/**
 * The database as one organisation sees it. Every query runs in a transaction that has set `app.org_id` to the
 * organisation (and dropped to the plain role), so row-level security shows it that organisation's rows and nothing else;
 * the repositories also name the organisation in every statement, so the two checks back each other up.
 */
export class OrgDb {
  readonly orgId: OrgId;
  constructor(
    private readonly root: Db,
    orgId: OrgId,
    private readonly access: RlsAccess,
    private readonly tx?: Db,
  ) {
    this.orgId = requireOrgId(orgId);
  }

  /** Runs `fn` in this organisation's transaction: the one this scope is bound to, or a new one. */
  run<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.tx ? fn(this.tx) : this.transaction((db) => fn(db));
  }

  /** Runs `fn` in a transaction of its own: a savepoint inside the bound transaction, or a new transaction. */
  transaction<T>(fn: (db: Db, scope: OrgDb) => Promise<T>): Promise<T> {
    if (this.tx)
      return this.tx.transaction((t) => fn(t as unknown as Db, this.bound(t as unknown as Db)));
    return this.root.transaction(async (t) => {
      const db = t as unknown as Db;
      await enter(db, this.access, { 'app.org_id': this.orgId });
      return fn(db, this.bound(db));
    });
  }

  private bound(tx: Db): OrgDb {
    return new OrgDb(this.root, this.orgId, this.access, tx);
  }
}

/**
 * A transaction that sees the due jobs of every organisation, for the timer loop only: `app.all_orgs = 'jobs'` is honoured
 * by the policy of the `jobs` table and of no other, so it cannot widen what anything else sees.
 */
export function acrossOrgJobs<T>(root: Db, access: RlsAccess, fn: (db: Db) => Promise<T>) {
  return acrossOrgs(root, access, 'jobs', fn);
}

/**
 * A transaction that sees one table's rows of every organisation: `app.all_orgs` names the table, and only that table's
 * policy honours it (`jobs` for the timer loop, `run_leases` for the takeover scan, the other two
 * for what a server that is gone left open).
 */
export function acrossOrgs<T>(
  root: Db,
  access: RlsAccess,
  table: 'jobs' | 'run_leases' | 'org_operations' | 'org_idempotency_keys',
  fn: (db: Db) => Promise<T>,
) {
  return root.transaction(async (t) => {
    const db = t as unknown as Db;
    await enter(db, access, { 'app.all_orgs': table });
    return fn(db);
  });
}

/**
 * A transaction under row-level security (the plain role, when needed) with these `app.*` settings and no organisation.
 * For the identity lookups that run before an organisation is known; each setting opens exactly one narrow exception in
 * one identity table's policy (see migration 0005), and none widens what a tenant table shows.
 */
export function withLookup<T>(
  root: Db,
  access: RlsAccess,
  settings: Record<`app.${string}`, string>,
  fn: (db: Db) => Promise<T>,
): Promise<T> {
  return root.transaction(async (t) => {
    const db = t as unknown as Db;
    await enter(db, access, settings);
    return fn(db);
  });
}
