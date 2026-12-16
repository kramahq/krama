import {
  DEFAULT_ROLLOUT_CONFIG,
  type LeaderLease,
  type LeaderLeaseStore,
  type ReplicaDirectory,
  type ReplicaRecord,
  type RolloutConfig,
  type RunLease,
  type RunLeaseStore,
} from '@kramahq/engine';
import type { OrgId } from '@kramahq/contract';
import { sql } from 'drizzle-orm';
import type { Db } from './db.js';
import { OrgDb, acrossOrgs, type RlsAccess } from './scope.js';

const rowsOf = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;
const iso = (d: Date) => d.toISOString();

interface LeaseRow {
  org_id: string;
  run_id: string;
  replica_id: string;
  token: string | number;
  expires_at: string;
}
const lease = (r: LeaseRow): RunLease => ({
  orgId: r.org_id as OrgId,
  runId: r.run_id,
  replicaId: r.replica_id,
  token: Number(r.token),
  expiresAt: r.expires_at,
});

/** Released leases are kept this long (so a token never goes back), then purged. */
const KEEP_RELEASED_MS = 24 * 3_600_000;

/**
 * Run leases on the database (M13.6b). Taking a run is one statement that is a compare-and-set on the row, so two replicas
 * asking at once cannot both get it, whatever their clocks say within the lease time. The clock is the caller's (replicas'
 * clocks must agree within a fraction of the lease time, as for the job queue's leases).
 */
export class PgRunLeases implements RunLeaseStore {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
  ) {}

  async acquire(q: {
    orgId: OrgId;
    runId: string;
    replicaId: string;
    now: Date;
    ttlMs: number;
  }): Promise<RunLease | undefined> {
    const now = iso(q.now);
    const expires = iso(new Date(q.now.getTime() + q.ttlMs));
    const res = await new OrgDb(this.db, q.orgId, this.access).run((db) =>
      db.execute(sql`
        insert into run_leases (org_id, run_id, replica_id, token, expires_at, released)
        values (${q.orgId}, ${q.runId}, ${q.replicaId}, 1, ${expires}, false)
        on conflict (org_id, run_id) do update set
          replica_id = excluded.replica_id,
          token = case
            when not run_leases.released and run_leases.expires_at > ${now}
              and run_leases.replica_id = excluded.replica_id then run_leases.token
            else run_leases.token + 1 end,
          expires_at = excluded.expires_at,
          released = false
        where run_leases.released or run_leases.expires_at <= ${now}
          or run_leases.replica_id = excluded.replica_id
        returning org_id, run_id, replica_id, token, expires_at`),
    );
    const row = rowsOf<LeaseRow>(res)[0];
    return row ? lease(row) : undefined;
  }

  async renew(q: { replicaId: string; now: Date; ttlMs: number }) {
    const expires = iso(new Date(q.now.getTime() + q.ttlMs));
    const res = await acrossOrgs(this.db, this.access, 'run_leases', (db) =>
      db.execute(sql`
        update run_leases set expires_at = ${expires}
        where replica_id = ${q.replicaId} and not released and expires_at > ${iso(q.now)}
        returning org_id, run_id, token`),
    );
    return rowsOf<LeaseRow>(res).map((r) => ({
      orgId: r.org_id as OrgId,
      runId: r.run_id,
      token: Number(r.token),
    }));
  }

  async release(q: { orgId: OrgId; runId: string; replicaId: string; token: number }) {
    await new OrgDb(this.db, q.orgId, this.access).run((db) =>
      db.execute(sql`
        update run_leases set released = true
        where org_id = ${q.orgId} and run_id = ${q.runId}
          and replica_id = ${q.replicaId} and token = ${q.token}`),
    );
  }

  async abandon(q: {
    orgId: OrgId;
    runId: string;
    replicaId: string;
    token: number;
    now: Date;
  }): Promise<void> {
    await new OrgDb(this.db, q.orgId, this.access).run((db) =>
      db.execute(sql`
        update run_leases set expires_at = ${iso(q.now)}
        where org_id = ${q.orgId} and run_id = ${q.runId} and replica_id = ${q.replicaId}
          and token = ${q.token} and not released and expires_at > ${iso(q.now)}`),
    );
  }

  async get(orgId: OrgId, runId: string): Promise<RunLease | undefined> {
    const res = await new OrgDb(this.db, orgId, this.access).run((db) =>
      db.execute(sql`
        select org_id, run_id, replica_id, token, expires_at from run_leases
        where org_id = ${orgId} and run_id = ${runId} and not released`),
    );
    const row = rowsOf<LeaseRow>(res)[0];
    return row ? lease(row) : undefined;
  }

  async lapsed(now: Date, limit: number): Promise<RunLease[]> {
    return acrossOrgs(this.db, this.access, 'run_leases', async (db) => {
      await db.execute(sql`
        delete from run_leases
        where released and expires_at <= ${iso(new Date(now.getTime() - KEEP_RELEASED_MS))}`);
      const res = await db.execute(sql`
        select org_id, run_id, replica_id, token, expires_at from run_leases
        where not released and expires_at <= ${iso(now)}
        order by expires_at, org_id, run_id limit ${limit}`);
      return rowsOf<LeaseRow>(res).map(lease);
    });
  }
}

interface ReplicaRow {
  id: string;
  started_at: string;
  seen_at: string;
  info: Record<string, unknown>;
}

/** The replicas that are alive, on the database. */
export class PgReplicaDirectory implements ReplicaDirectory {
  constructor(private readonly db: Db) {}

  async heartbeat(r: { id: string; now: Date; info: Record<string, unknown> }): Promise<void> {
    const at = iso(r.now);
    await this.db.execute(sql`
      insert into replicas (id, started_at, seen_at, info)
      values (${r.id}, ${at}, ${at}, ${JSON.stringify(r.info)}::jsonb)
      on conflict (id) do update set seen_at = excluded.seen_at, info = excluded.info`);
  }

  async live(since: Date): Promise<ReplicaRecord[]> {
    const res = await this.db.execute(
      sql`select id, started_at, seen_at, info from replicas where seen_at >= ${iso(since)} order by id`,
    );
    return rowsOf<ReplicaRow>(res).map((r) => ({
      id: r.id,
      startedAt: r.started_at,
      seenAt: r.seen_at,
      info: r.info,
    }));
  }

  async remove(id: string): Promise<void> {
    await this.db.execute(sql`delete from replicas where id = ${id}`);
  }
}

/**
 * The runner-version rollout (`RolloutStore`) in the database, so every replica reads and writes the same one. One row; a
 * missing row is the default rollout.
 */
export class PgRolloutStore {
  constructor(private readonly db: Db) {}

  async get(): Promise<RolloutConfig> {
    const res = await this.db.execute(
      sql`select value from deployment_settings where key = 'runner-rollout'`,
    );
    const row = rowsOf<{ value: Partial<RolloutConfig> }>(res)[0];
    if (!row) return { ...DEFAULT_ROLLOUT_CONFIG, recommended: {} };
    return {
      ...DEFAULT_ROLLOUT_CONFIG,
      ...row.value,
      recommended: { ...(row.value.recommended ?? {}) },
    };
  }

  async put(config: RolloutConfig): Promise<void> {
    await this.db.execute(sql`
      insert into deployment_settings (key, value, updated_at)
      values ('runner-rollout', ${JSON.stringify(config)}::jsonb, ${new Date().toISOString()})
      on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`);
  }
}

/**
 * Named leader leases (`LeaderLeaseStore`) in `deployment_settings`, under the key `leader:<name>`: work that one replica
 * does at a time and that belongs to no organisation. Taking the lease is one statement, a compare-and-set on the row, so two
 * replicas asking together cannot both get it. A given-up lease keeps its row, so the token only grows.
 */
export class PgLeaderLeases implements LeaderLeaseStore {
  constructor(private readonly db: Db) {}

  async acquire(q: { name: string; replicaId: string; now: Date; ttlMs: number }) {
    const now = iso(q.now);
    const expires = iso(new Date(q.now.getTime() + q.ttlMs));
    const key = `leader:${q.name}`;
    const first = JSON.stringify({
      replicaId: q.replicaId,
      token: 1,
      expiresAt: expires,
      released: false,
    });
    const res = await this.db.execute(sql`
      insert into deployment_settings (key, value, updated_at)
      values (${key}, ${first}::jsonb, ${now})
      on conflict (key) do update set
        value = jsonb_build_object(
          'replicaId', ${q.replicaId}::text,
          'token', case
            when deployment_settings.value ->> 'released' = 'false'
              and deployment_settings.value ->> 'expiresAt' > ${now}
              and deployment_settings.value ->> 'replicaId' = ${q.replicaId}
            then (deployment_settings.value ->> 'token')::bigint
            else (deployment_settings.value ->> 'token')::bigint + 1 end,
          'expiresAt', ${expires}::text,
          'released', false),
        updated_at = ${now}
      where deployment_settings.value ->> 'released' = 'true'
        or deployment_settings.value ->> 'expiresAt' <= ${now}
        or deployment_settings.value ->> 'replicaId' = ${q.replicaId}
      returning value`);
    const row = rowsOf<{ value: LeaseDoc }>(res)[0];
    return row ? leaderLease(q.name, row.value) : undefined;
  }

  async release(q: { name: string; replicaId: string; token: number }) {
    await this.db.execute(sql`
      update deployment_settings
      set value = jsonb_set(value, '{released}', 'true'::jsonb)
      where key = ${`leader:${q.name}`}
        and value ->> 'replicaId' = ${q.replicaId}
        and (value ->> 'token')::bigint = ${q.token}`);
  }

  async get(name: string) {
    const res = await this.db.execute(sql`
      select value from deployment_settings
      where key = ${`leader:${name}`} and value ->> 'released' = 'false'`);
    const row = rowsOf<{ value: LeaseDoc }>(res)[0];
    return row ? leaderLease(name, row.value) : undefined;
  }
}

interface LeaseDoc {
  replicaId: string;
  token: number | string;
  expiresAt: string;
}
const leaderLease = (name: string, v: LeaseDoc): LeaderLease => ({
  name,
  replicaId: v.replicaId,
  token: Number(v.token),
  expiresAt: v.expiresAt,
});
