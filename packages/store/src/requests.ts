import type { OrgId } from '@kramahq/contract';
import {
  requireOrgId,
  type IdempotencyRecords,
  type OperationRecord,
  type OperationRecords,
  type UsedKey,
} from '@kramahq/engine';
import { sql, type SQL } from 'drizzle-orm';
import type { Db } from './db.js';
import { OrgDb, acrossOrgs, type RlsAccess } from './scope.js';

const rowsOf = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;
/** That long from now, by the database's clock: the servers' clocks may disagree. */
const fromNow = (ms: number): SQL => sql`now() + ${ms}::bigint * interval '1 millisecond'`;
const listOf = (values: readonly string[]): SQL =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );

/** Operations in the database, each written only while it is open: of two servers that end one, the first counts. */
export class PgOperationRecords implements OperationRecords {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
  ) {}

  private run<T>(orgId: OrgId, q: SQL): Promise<T[]> {
    return new OrgDb(this.db, requireOrgId(orgId), this.access).run(async (db) =>
      rowsOf<T>(await db.execute(q)),
    );
  }

  async add(orgId: OrgId, id: string, o: { owner: string; value: unknown; aliveMs: number }) {
    await this.run(
      orgId,
      sql`
        insert into org_operations (org_id, id, owner, open, value, alive_until, updated_at)
        values (${orgId}, ${id}, ${o.owner}, true, ${JSON.stringify(o.value)}::json, ${fromNow(o.aliveMs)}, now())`,
    );
  }

  async get(orgId: OrgId, id: string): Promise<OperationRecord | undefined> {
    const [row] = await this.run<OperationRecord>(
      orgId,
      sql`
        select owner, value, open, open and alive_until <= now() as lapsed from org_operations
        where org_id = ${orgId} and id = ${id}`,
    );
    return row && { owner: row.owner, value: row.value, open: row.open, lapsed: row.lapsed };
  }

  async write(
    orgId: OrgId,
    id: string,
    value: unknown,
    o: { end?: boolean; lapsed?: boolean } = {},
  ): Promise<boolean> {
    const rows = await this.run(
      orgId,
      sql`
        update org_operations
        set value = ${JSON.stringify(value)}::json, open = ${!o.end}, updated_at = now()
        where org_id = ${orgId} and id = ${id} and open
          ${o.lapsed ? sql`and alive_until <= now()` : sql``}
        returning id`,
    );
    return rows.length > 0;
  }

  async keepAlive(orgId: OrgId, ids: readonly string[], aliveMs: number): Promise<string[]> {
    if (!ids.length) return [];
    const rows = await this.run<{ id: string }>(
      orgId,
      sql`
        update org_operations set alive_until = ${fromNow(aliveMs)}
        where org_id = ${orgId} and id in (${listOf(ids)}) and open
        returning id`,
    );
    return rows.map((r) => r.id);
  }

  lapsed(limit: number): Promise<{ orgId: OrgId; id: string }[]> {
    return acrossOrgs(this.db, this.access, 'org_operations', async (db) =>
      rowsOf<{ org_id: string; id: string }>(
        await db.execute(sql`
          select org_id, id from org_operations where open and alive_until <= now()
          order by alive_until limit ${limit}`),
      ).map((r) => ({ orgId: r.org_id as OrgId, id: r.id })),
    );
  }

  async expire(endedMs: number): Promise<void> {
    await acrossOrgs(this.db, this.access, 'org_operations', (db) =>
      db.execute(sql`
        delete from org_operations where not open and updated_at <= ${fromNow(-endedMs)}`),
    );
  }
}

/** `Idempotency-Key`s in the database: taking one is one statement, so of two servers one gets it. */
export class PgIdempotencyRecords implements IdempotencyRecords {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
  ) {}

  private run<T>(orgId: OrgId, q: SQL): Promise<T[]> {
    return new OrgDb(this.db, requireOrgId(orgId), this.access).run(async (db) =>
      rowsOf<T>(await db.execute(q)),
    );
  }

  async claim(
    orgId: OrgId,
    q: {
      caller: string;
      key: string;
      claim: string;
      fingerprint: string;
      aliveMs: number;
      keepMs: number;
    },
  ): Promise<UsedKey | undefined> {
    for (;;) {
      const [mine] = await this.run(
        orgId,
        sql`
          insert into org_idempotency_keys
            (org_id, caller, key, claim, fingerprint, response, alive_until, expires_at)
          values (${orgId}, ${q.caller}, ${q.key}, ${q.claim}, ${q.fingerprint}, null,
            ${fromNow(q.aliveMs)}, ${fromNow(q.keepMs)})
          on conflict (org_id, caller, key) do update set
            claim = excluded.claim, fingerprint = excluded.fingerprint, response = null,
            alive_until = excluded.alive_until, expires_at = excluded.expires_at
          where org_idempotency_keys.expires_at <= now() and org_idempotency_keys.alive_until <= now()
          returning claim`,
      );
      if (mine) return undefined;
      const [row] = await this.run<{ fingerprint: string; response: unknown; lapsed: boolean }>(
        orgId,
        sql`
          select fingerprint, response, response is null and alive_until <= now() as lapsed
          from org_idempotency_keys
          where org_id = ${orgId} and caller = ${q.caller} and key = ${q.key}`,
      );
      // Given back between the two: ask for it again.
      if (!row) continue;
      return {
        fingerprint: row.fingerprint,
        ...(row.response === null ? {} : { response: row.response }),
        lapsed: row.lapsed,
      };
    }
  }

  async answer(orgId: OrgId, claim: string, response: unknown): Promise<void> {
    await this.run(
      orgId,
      sql`
        update org_idempotency_keys
        set response = ${JSON.stringify(response)}::json, alive_until = now()
        where org_id = ${orgId} and claim = ${claim}`,
    );
  }

  async abandon(orgId: OrgId, claim: string): Promise<void> {
    await this.run(
      orgId,
      sql`delete from org_idempotency_keys where org_id = ${orgId} and claim = ${claim}`,
    );
  }

  async keepAlive(orgId: OrgId, claims: readonly string[], aliveMs: number): Promise<void> {
    if (!claims.length) return;
    await this.run(
      orgId,
      sql`
        update org_idempotency_keys set alive_until = ${fromNow(aliveMs)}
        where org_id = ${orgId} and claim in (${listOf(claims)}) and response is null`,
    );
  }

  async expire(): Promise<void> {
    await acrossOrgs(this.db, this.access, 'org_idempotency_keys', (db) =>
      db.execute(sql`
        delete from org_idempotency_keys where expires_at <= now() and alive_until <= now()`),
    );
  }
}
