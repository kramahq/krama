import type { OrgId } from '@kramahq/contract';
import {
  DocumentConflictError,
  NO_DOCUMENT,
  requireOrgId,
  type DocumentStorage,
  type JsonDocument,
  type NamedLease,
  type NamedLeaseStore,
  type VersionedValue,
} from '@kramahq/engine';
import { sql } from 'drizzle-orm';
import type { Db } from './db.js';
import { OrgDb, type RlsAccess } from './scope.js';

const rowsOf = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

interface Row {
  version: string | number;
  value: unknown;
}

/**
 * An organisation's JSON documents in the database (what one server keeps in files), under forced row-level security like
 * every tenant table. A write is one statement that compares the version and sets the next, so of two servers that write
 * from the same version one is refused. A removed document leaves its row behind without a value: its version goes on
 * growing, so a server that still holds the old one cannot take the new one for it.
 */
export class PgDocuments implements DocumentStorage {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
  ) {}

  document<T>(orgId: OrgId, key: string): JsonDocument<T> {
    const org = requireOrgId(orgId);
    const scope = new OrgDb(this.db, org, this.access);
    const read = async (not: string): Promise<VersionedValue<T> | undefined> => {
      const [row] = rowsOf<Row>(
        await scope.run((db) =>
          db.execute(sql`
            select version, case when version <> ${not}::bigint then value end as value
            from org_documents where org_id = ${org} and key = ${key}`),
        ),
      );
      const version = row ? String(row.version) : NO_DOCUMENT;
      if (version === not) return undefined;
      return { value: (row?.value ?? undefined) as T | undefined, version };
    };
    const write = async (value: string | null, expected: string): Promise<string> => {
      const at = new Date().toISOString();
      const [row] = rowsOf<Row>(
        await scope.run((db) =>
          expected === NO_DOCUMENT
            ? db.execute(sql`
                insert into org_documents (org_id, key, version, value, updated_at)
                values (${org}, ${key}, 1, ${value}::json, ${at})
                on conflict (org_id, key) do nothing returning version`)
            : db.execute(sql`
                update org_documents
                set version = version + 1, value = ${value}::json, updated_at = ${at}
                where org_id = ${org} and key = ${key} and version = ${expected}::bigint
                returning version`),
        ),
      );
      if (!row) throw new DocumentConflictError(key);
      return String(row.version);
    };
    return {
      get: async () => (await read('-1'))!,
      // A version this server made up while it was between two is no number, and so never the one in the database.
      changedSince: (version) => read(/^\d+$/.test(version) ? version : '-1'),
      put: (value, expected) => write(JSON.stringify(value), expected),
      remove: (expected) => write(null, expected),
    };
  }

  async versions(orgId: OrgId): Promise<Map<string, { version: string; exists: boolean }>> {
    const org = requireOrgId(orgId);
    const rows = rowsOf<{ key: string; version: string | number; has: boolean }>(
      await new OrgDb(this.db, org, this.access).run((db) =>
        db.execute(sql`
          select key, version, value is not null as has from org_documents where org_id = ${org}`),
      ),
    );
    return new Map(rows.map((r) => [r.key, { version: String(r.version), exists: r.has }]));
  }

  async purge(orgId: OrgId, prefix: string, olderThanMs: number): Promise<void> {
    const org = requireOrgId(orgId);
    const before = new Date(Date.now() - olderThanMs).toISOString();
    await new OrgDb(this.db, org, this.access).run((db) =>
      db.execute(sql`
        delete from org_documents
        where org_id = ${org} and starts_with(key, ${prefix}) and updated_at < ${before}`),
    );
  }
}

/**
 * Named leases of an organisation in the database. Taking one is a compare-and-set on its row, as with run leases, and
 * the time is the database's: a lease is over when the database says so, whatever the servers' clocks say.
 */
export class PgNamedLeases implements NamedLeaseStore {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
  ) {}

  async acquire(q: {
    orgId: OrgId;
    name: string;
    holder: string;
    ttlMs: number;
  }): Promise<NamedLease | undefined> {
    const [row] = rowsOf<{ token: string | number }>(
      await new OrgDb(this.db, q.orgId, this.access).run((db) =>
        db.execute(sql`
          insert into org_leases (org_id, name, holder, token, expires_at)
          values (${q.orgId}, ${q.name}, ${q.holder}, 1, now() + ${q.ttlMs}::int * interval '1 millisecond')
          on conflict (org_id, name) do update set
            holder = excluded.holder, token = org_leases.token + 1, expires_at = excluded.expires_at
          where org_leases.expires_at <= now()
          returning token`),
      ),
    );
    return row && { token: Number(row.token) };
  }

  async renew(q: {
    orgId: OrgId;
    name: string;
    holder: string;
    token: number;
    ttlMs: number;
  }): Promise<boolean> {
    const rows = rowsOf(
      await new OrgDb(this.db, q.orgId, this.access).run((db) =>
        db.execute(sql`
          update org_leases set expires_at = now() + ${q.ttlMs}::int * interval '1 millisecond'
          where org_id = ${q.orgId} and name = ${q.name} and holder = ${q.holder}
            and token = ${q.token} and expires_at > now()
          returning token`),
      ),
    );
    return rows.length > 0;
  }

  async release(q: { orgId: OrgId; name: string; holder: string; token: number }): Promise<void> {
    // The row stays, lapsed, so the token never goes back.
    await new OrgDb(this.db, q.orgId, this.access).run((db) =>
      db.execute(sql`
        update org_leases set expires_at = now()
        where org_id = ${q.orgId} and name = ${q.name} and holder = ${q.holder}
          and token = ${q.token} and expires_at > now()`),
    );
  }
}
