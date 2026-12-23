import { ORG_LOCAL, type MemoryRecord, type OrgId } from '@kramahq/contract';
import { canonicalJson, jobsAcrossOrgs, sealRecord } from '@kramahq/engine';
import {
  ORG_A,
  ORG_B,
  auditLedgerIsolationContract,
  eventLogIsolationContract,
  memoryStoreIsolationContract,
  sampleRun,
  storeIsolationContract,
} from '@kramahq/engine/testing';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  MIGRATIONS,
  TENANT_TABLES,
  migrate,
  OrgDb,
  openOn,
  openPostgres,
  schema,
  type Db,
  type OpenedStore,
} from '../src/index.js';
import { openFresh } from './fast-pglite.js';

const open: OpenedStore[] = [];
const track = async (p: Promise<OpenedStore>) => {
  const o = await p;
  open.push(o);
  return o;
};
afterAll(async () => {
  await Promise.all(open.map((o) => o.close().catch(() => undefined)));
});
const openPg: OpenedStore[] = [];
const trackPg = async (p: Promise<OpenedStore>) => {
  const o = await p;
  openPg.push(o);
  return o;
};
afterEach(async () => {
  await Promise.all(openPg.splice(0).map((o) => o.close().catch(() => undefined)));
});

const h = { describe, it, expect } as never;
const pgUrl = process.env.KRAMA_TEST_POSTGRES_URL;

/** Empties every tenant table of a shared Postgres (the audit tables refuse it unless their guard triggers are off). */
async function emptyPostgres(o: OpenedStore) {
  await o.db.execute(sql`alter table audit_records disable trigger user`);
  await o.db.execute(sql`alter table audit_heads disable trigger user`);
  await o.db.execute(sql.raw(`truncate ${TENANT_TABLES.join(', ')} restart identity`));
  await o.db.execute(sql`alter table audit_records enable trigger user`);
  await o.db.execute(sql`alter table audit_heads enable trigger user`);
  return o;
}

const memory: MemoryRecord = {
  id: 'mem_iso1',
  scope: { type: 'project', id: 'proj_1' },
  type: 'semantic',
  content: 'secret of A',
  tags: [],
  status: 'active',
  trust: 'trusted',
  confidence: { initial: 1, current: 1 },
  provenance: { method: 'human' },
  contentHash: 'h',
  version: 1,
  access: { read: [], write: [] },
  createdAt: '2026-10-03T00:00:00.000Z',
  updatedAt: '2026-10-03T00:00:00.000Z',
  links: {},
} as never;

const targets: [string, () => Promise<OpenedStore>, boolean][] = [
  ['PGlite', () => track(openFresh()), false],
  ['Postgres', async () => emptyPostgres(await trackPg(openPostgres(pgUrl!))), !pgUrl],
];

for (const [name, make, skip] of targets) {
  describe.skipIf(skip)(`${name}: organisations are isolated`, () => {
    storeIsolationContract(h, async () => (await make()).store);
    eventLogIsolationContract(h, async () => (await make()).events);
    auditLedgerIsolationContract(h, async () => (await make()).ledger);
    memoryStoreIsolationContract(h, async () => (await make()).memory, memory);
  });

  describe.skipIf(skip)(`${name}: row-level security`, () => {
    /** Runs `fn` as the application does outside a tenant transaction: as the plain role, with no organisation set. */
    const plain = <T>(o: OpenedStore, fn: (db: Db) => Promise<T>) =>
      o.db.transaction(async (tx) => {
        if (o.rls.role) await tx.execute(sql.raw(`set local role ${o.rls.role}`));
        return fn(tx as unknown as Db);
      });
    const count = async (db: Db, table: string) =>
      Number(
        (
          (await db.execute(sql.raw(`select count(*)::int as n from ${table}`))) as unknown as {
            rows: { n: unknown }[];
          }
        ).rows[0]!.n,
      );

    it('is enabled and forced on every tenant table', async () => {
      const o = await make();
      const rows = (
        (await o.db.execute(sql`
          select c.relname as name, c.relrowsecurity as rls, c.relforcerowsecurity as force,
            (select count(*)::int from pg_policies p where p.tablename = c.relname) as policies
          from pg_class c where c.relkind = 'r' and c.relnamespace = current_schema()::regnamespace
        `)) as unknown as {
          rows: { name: string; rls: unknown; force: unknown; policies: unknown }[];
        }
      ).rows;
      const yes = (v: unknown) => v === true || v === 't';
      for (const table of TENANT_TABLES) {
        const r = rows.find((x) => x.name === table);
        expect(r, table).toBeDefined();
        expect([table, yes(r!.rls), yes(r!.force), Number(r!.policies)]).toEqual([
          table,
          true,
          true,
          1,
        ]);
      }
    });

    it('shows a query without the organisation setting no rows at all', async () => {
      const o = await make();
      const a = o.store.forOrg(ORG_A);
      await a.runs.put(sampleRun('run_rls1'));
      await a.audit.append({
        id: 'aud_rls1',
        at: '2026-10-03T00:00:00.000Z',
        actor: { type: 'user', id: 'u1' },
        action: 'x',
        subject: { type: 'run', id: 'run_rls1' },
      });
      await a.jobs.enqueue({ kind: 'k', dueAt: '2026-10-03T00:00:00.000Z', payload: {} });
      await o.events
        .forOrg(ORG_A)
        .append({ type: 'run.created', subject: { type: 'run', id: 'run_rls1' }, data: {} });
      await o.ledger
        .forOrg(ORG_A)
        .append({ chain: 'control', actor: { type: 'user', id: 'u1' }, kind: 'x', source: 'api' });
      await o.memory.forOrg(ORG_A).put(memory);

      const seen = await plain(o, async (db) => {
        const out: Record<string, number> = {};
        for (const t of TENANT_TABLES) out[t] = await count(db, t);
        return out;
      });
      expect(Object.values(seen).every((n) => n === 0)).toBe(true);
      // The rows are there: a superuser (which PGlite connects as) bypasses row-level security, which is why every tenant
      // transaction drops to the plain role first.
      if (o.rls.role) expect(await count(o.db, 'runs')).toBeGreaterThan(0);
      // A raw query that names another organisation sees nothing either; the right one sees its rows.
      const asOrg = (org: OrgId) =>
        plain(o, async (db) => {
          await db.execute(sql`select set_config('app.org_id', ${org}, true)`);
          return count(db, 'runs');
        });
      expect(await asOrg(ORG_B)).toBe(0);
      expect(await asOrg(ORG_A)).toBe(1);
    });

    it('holds every tenant transaction to the policies, even a query that forgets the organisation', async () => {
      const o = await make();
      await o.store.forOrg(ORG_A).runs.put(sampleRun('run_rls2'));
      await o.store.forOrg(ORG_B).runs.put(sampleRun('run_rls3'));
      const asB = new OrgDb(o.db, ORG_B, o.rls);
      const [who] = (
        (await asB.run((db) =>
          db.execute(
            sql`select current_user as "user", current_setting('app.org_id', true) as org`,
          ),
        )) as unknown as { rows: { user: string; org: string }[] }
      ).rows;
      expect(who?.org).toBe(ORG_B);
      if (o.rls.role) expect(who?.user).toBe(o.rls.role);
      // No `where org_id = ...`: row-level security alone keeps A's run out.
      const ids = (
        (await asB.run((db) => db.execute(sql`select id from runs`))) as unknown as {
          rows: { id: string }[];
        }
      ).rows.map((r) => r.id);
      expect(ids).toEqual(['run_rls3']);
    });

    it('refuses a row written for another organisation than the one set', async () => {
      const o = await make();
      await expect(
        plain(o, async (db) => {
          await db.execute(sql`select set_config('app.org_id', ${ORG_A}, true)`);
          await db.execute(
            sql`insert into projects (org_id, id, version, name, data) values (${ORG_B}, 'proj_x', 1, 'x', '{}')`,
          );
        }),
      ).rejects.toThrow();
      expect(await o.store.forOrg(ORG_B).projects.get('proj_x')).toBeUndefined();
    });
  });

  describe.skipIf(skip)(`${name}: jobs across organisations`, () => {
    const at = (m: number) => new Date(Date.UTC(2026, 9, 3, 9, m)).toISOString();

    it('claims fairly between organisations and finishes each job in its own', async () => {
      const o = await make();
      const [a, b] = [o.store.forOrg(ORG_A).jobs, o.store.forOrg(ORG_B).jobs];
      for (let i = 0; i < 5; i++) await a.enqueue({ kind: 'k', dueAt: at(i), payload: { i } });
      const late = await b.enqueue({ kind: 'k', dueAt: at(30), payload: {} });
      const all = jobsAcrossOrgs(o.store);
      expect(all).toBe(o.store.allOrgJobs);

      const got = await all.claimDue(new Date(at(59)), 2, 60_000);
      expect(got.map((j) => j.orgId).sort()).toEqual([ORG_A, ORG_B]);
      expect(got.find((j) => j.orgId === ORG_B)?.id).toBe(late.id);
      expect(got.every((j) => j.status === 'claimed' && j.attempts === 1)).toBe(true);

      await all.complete(late.id);
      const fromA = got.find((j) => j.orgId === ORG_A)!;
      await all.fail(fromA.id, 'boom', at(40));
      expect((await b.get(late.id))?.status).toBe('done');
      expect(await a.get(fromA.id)).toMatchObject({ status: 'pending', lastError: 'boom' });
      // What is left: A's four other jobs, one at a time and oldest first.
      const next = await all.claimDue(new Date(at(59)), 10, 60_000);
      expect(next).toHaveLength(5);
      expect(next.every((j) => j.orgId === ORG_A)).toBe(true);
    });
  });
}

describe('organisations', () => {
  it('holds the built-in organisation and keeps those added', async () => {
    const o = await track(openFresh());
    expect((await o.store.organizations.list()).map((x) => x.id)).toEqual([ORG_LOCAL]);
    await o.store.organizations.add({
      id: ORG_A,
      name: 'A',
      createdAt: '2026-12-16T00:00:00.000Z',
    });
    await o.store.organizations.add({
      id: ORG_A,
      name: 'again',
      createdAt: '2027-01-01T00:00:00.000Z',
    });
    expect(await o.store.organizations.list()).toEqual([
      { id: ORG_LOCAL, name: 'Local', createdAt: '1970-01-01T00:00:00.000Z' },
      { id: ORG_A, name: 'A', createdAt: '2026-12-16T00:00:00.000Z' },
    ]);
    expect(await o.store.organizations.get('org_none')).toBeUndefined();
  });
});

describe('migration to organisations', () => {
  it('moves what a database already holds into org_local, and it keeps working', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema }) as unknown as Db;
    const before = MIGRATIONS.filter((m) => m.name < '0004');
    expect(await migrate(db, before)).toEqual([
      '0000_init',
      '0001_events',
      '0002_audit_ledger',
      '0003_triggers',
    ]);
    // Data as a local install wrote it before organisations existed.
    const run = sampleRun('run_old', { title: 'Before organisations' });
    await db.execute(sql`
      insert into runs (id, version, status, pack_id, title, created_at, idempotency_key, data)
      values ('run_old', 3, ${run.run.status}, ${run.run.pack.id}, ${run.run.title}, ${run.run.createdAt}, 'idem-old',
        ${JSON.stringify(run)}::jsonb)`);
    await db.execute(sql`
      insert into jobs (id, kind, due_at, payload, status, dedupe_key, attempts, created_at)
      values ('job_old', 'run.wake', '2026-10-03T09:00:00.000Z', '{}'::jsonb, 'pending', 'wake:run_old', 0,
        '2026-10-03T08:00:00.000Z')`);
    await db.execute(sql`
      insert into events (type, at, run_id, subject_type, subject_id, data)
      values ('run.created', '2026-10-03T08:00:00.000Z', 'run_old', 'run', 'run_old', '{"data":{}}'::jsonb)`);
    const o = await openOn(db, () => client.close());
    open.push(o);

    expect(o.applied).toEqual([
      '0004_organizations',
      '0005_identity',
      '0006_quotas',
      '0007_runner_identity',
      '0008_org_secrets',
      '0009_replicas',
      '0010_deployment_settings',
      '0011_tool_catalogue',
      '0012_key_rotation',
      '0013_org_documents',
      '0014_org_requests',
    ]);
    const local = o.store.forOrg(ORG_LOCAL);
    expect(await local.runs.get('run_old')).toMatchObject({
      version: 3,
      value: { run: { title: 'Before organisations' } },
    });
    expect((await local.runs.findByIdempotencyKey('idem-old'))?.value.run.id).toBe('run_old');
    const v = (await local.runs.get('run_old'))!;
    expect((await local.runs.put(v.value, v.version)).version).toBe(4);
    expect(await o.store.forOrg(ORG_A).runs.get('run_old')).toBeUndefined();

    const events = o.events.forOrg(ORG_LOCAL);
    expect((await events.read()).map((e) => e.type)).toEqual(['run.created']);
    expect(await o.events.forOrg(ORG_A).read()).toEqual([]);

    // The old job still de-duplicates and is claimed by the timer loop for org_local.
    expect(
      (
        await local.jobs.enqueue({
          kind: 'run.wake',
          dueAt: '2026-10-04T00:00:00.000Z',
          payload: {},
          dedupeKey: 'wake:run_old',
        })
      ).id,
    ).toBe('job_old');
    const claimed = await o.store.allOrgJobs.claimDue(
      new Date('2026-10-03T10:00:00.000Z'),
      10,
      1000,
    );
    expect(claimed.map((j) => [j.id, j.orgId])).toEqual([['job_old', ORG_LOCAL]]);
    expect((await o.store.organizations.list()).map((x) => x.id)).toEqual([ORG_LOCAL]);
  });

  it('carries the audit chains of an existing database over, still verifiable', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema }) as unknown as Db;
    await migrate(
      db,
      MIGRATIONS.filter((m) => m.name < '0004'),
    );
    // Two records sealed and stored the way the ledger did before organisations.
    let head: { seq: number; hash: string } | undefined;
    for (const n of [1, 2]) {
      const r = sealRecord(
        {
          chain: 'control',
          actor: { type: 'user', id: 'u1' },
          kind: 'run.created',
          source: 'api',
          sourceEventId: `e${n}`,
        },
        `2026-10-03T09:0${n}:00.000Z`,
        `aud_old${n}`,
        head,
      );
      await db.execute(sql`
        insert into audit_records (chain, seq, id, at, kind, actor_id, source_event_id, record)
        values (${r.chain}, ${r.seq}, ${r.id}, ${r.at}, ${r.kind}, 'u1', ${r.sourceEventId!}, ${canonicalJson(r)})`);
      head = { seq: r.seq, hash: r.hash };
    }
    await db.execute(
      sql`insert into audit_heads (chain, seq, hash) values ('control', ${head!.seq}, ${head!.hash})`,
    );

    const o = await openOn(db, () => client.close());
    open.push(o);
    const ledger = o.ledger.forOrg(ORG_LOCAL);
    expect(await ledger.verify('control')).toMatchObject({ ok: true });
    expect(await ledger.head('control')).toEqual(head);
    // A repeated sender id is still a duplicate, and the chain goes on from where it was.
    const again = await ledger.append({
      chain: 'control',
      actor: { type: 'user', id: 'u1' },
      kind: 'run.created',
      source: 'api',
      sourceEventId: 'e2',
    });
    expect(again.duplicate).toBe(true);
    const next = await ledger.append({
      chain: 'control',
      actor: { type: 'user', id: 'u1' },
      kind: 'run.created',
      source: 'api',
    });
    expect(next.record.seq).toBe(3);
    expect((await ledger.verify('control')).ok).toBe(true);
    expect(await o.ledger.forOrg(ORG_A).chains()).toEqual([]);
  });
});
