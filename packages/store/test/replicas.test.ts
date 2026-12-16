import { ORG_LOCAL } from '@kramahq/contract';
import { jobsAcrossOrgs } from '@kramahq/engine';
import {
  leaderLeaseStoreContract,
  replicaBusContract,
  replicaDirectoryContract,
  runLeaseStoreContract,
} from '@kramahq/engine/testing';
import type { EventEnvelope, OrgId } from '@kramahq/contract';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { PgReplicaBus, openPostgres, type OpenedStore } from '../src/index.js';
import { openFresh } from './fast-pglite.js';

const h = { describe, it, expect } as never;
const open: OpenedStore[] = [];
const track = async (p: Promise<OpenedStore>) => {
  const o = await p;
  open.push(o);
  return o;
};
afterAll(async () => {
  await Promise.all(open.map((o) => o.close().catch(() => undefined)));
});

const settle = () => new Promise<void>((r) => setTimeout(r, 40));

describe('PGlite (in-memory)', () => {
  runLeaseStoreContract(h, async () => (await track(openFresh())).leases);
  leaderLeaseStoreContract(h, async () => (await track(openFresh())).leader);
  replicaDirectoryContract(h, async () => {
    const s = await track(openFresh());
    await s.db.execute(sql`truncate replicas`);
    return s.replicas;
  });
  // The bus on the embedded database's own LISTEN/NOTIFY: the same code as on Postgres.
  replicaBusContract(h, async (ids) => {
    const s = await track(openFresh());
    return Promise.all(ids.map((replicaId) => PgReplicaBus.open(s.notifier(), { replicaId })));
  });

  it('shows a subscriber on one replica the events another replica appends, once each', async () => {
    const a = await track(openFresh());
    // A second store on the same database is a second replica.
    const b = await openOnSame(a);
    const busA = await PgReplicaBus.open(a.notifier(), { replicaId: 'rep_a' });
    const busB = await PgReplicaBus.open(b.notifier(), { replicaId: 'rep_b' });
    for (const [store, bus] of [
      [a, busA],
      [b, busB],
    ] as const) {
      store.events.connectReplicas((orgId, seq) => void bus.publish('events', { orgId, seq }));
      bus.subscribe('events', (m) => {
        const { orgId, seq } = m as { orgId: OrgId; seq: number };
        void store.events.deliverRemote(orgId, seq);
      });
    }
    const seenOnB: string[] = [];
    const seenOnA: string[] = [];
    b.events.forOrg(ORG_LOCAL).subscribe((e) => seenOnB.push(e.type), ['runs']);
    a.events.forOrg(ORG_LOCAL).subscribe((e) => seenOnA.push(e.type));
    const draft = (type: string) => ({ type, subject: { type: 'run', id: 'run_1' }, data: {} });
    await a.events.forOrg(ORG_LOCAL).append(draft('run.created'));
    await a.events.forOrg(ORG_LOCAL).append(draft('agent.idle'));
    await b.events.forOrg(ORG_LOCAL).append(draft('run.updated'));
    await settle();
    expect(seenOnB).toEqual(['run.created', 'run.updated']); // topic `runs` only; its own once
    expect(seenOnA).toEqual(['run.created', 'agent.idle', 'run.updated']);
  });

  it('keeps the runner rollout in the database, one for every replica', async () => {
    const a = await track(openFresh());
    const b = await openOnSame(a);
    expect(await a.rollout.get()).toMatchObject({
      percentage: 100,
      stopped: false,
      recommended: {},
    });
    await a.rollout.put({
      minimum: '1.2.0',
      recommended: { stable: '1.4.0' },
      percentage: 25,
      stopped: false,
    });
    expect(await b.rollout.get()).toEqual({
      minimum: '1.2.0',
      recommended: { stable: '1.4.0' },
      percentage: 25,
      stopped: false,
    });
    await b.rollout.put({ recommended: {}, percentage: 100, stopped: true });
    expect(await a.rollout.get()).toMatchObject({ stopped: true });
  });

  it('hands each due job to one timer loop when several replicas claim at once', async () => {
    const a = await track(openFresh());
    const b = await openOnSame(a);
    const jobs = a.store.forOrg(ORG_LOCAL).jobs!;
    for (let i = 0; i < 12; i++)
      await jobs.enqueue({ kind: 'test.job', dueAt: '2030-01-01T00:00:00.000Z', payload: { i } });
    const now = new Date('2030-01-02T00:00:00.000Z');
    const [fromA, fromB] = await Promise.all([
      jobsAcrossOrgs(a.store).claimDue(now, 8, 60_000),
      jobsAcrossOrgs(b.store).claimDue(now, 8, 60_000),
    ]);
    const ids = [...fromA, ...fromB].map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length); // no job was handed to both
    expect(ids).toHaveLength(12); // together they took all that was due
    // A second round finds nothing left while the leases hold.
    expect(await jobsAcrossOrgs(a.store).claimDue(now, 8, 60_000)).toEqual([]);
  });

  it('catches up on what it missed when the notification channel comes back', async () => {
    const a = await track(openFresh());
    const b = await openOnSame(a);
    const got: EventEnvelope[] = [];
    b.events.forOrg(ORG_LOCAL).subscribe((e) => got.push(e));
    // B has heard of event 1 (so it has a place to resume from), then misses the next two.
    const first = await a.events
      .forOrg(ORG_LOCAL)
      .append({ type: 'run.created', subject: { type: 'run', id: 'run_1' } });
    await b.events.deliverRemote(ORG_LOCAL, Number(first.id));
    await a.events
      .forOrg(ORG_LOCAL)
      .append({ type: 'run.updated', subject: { type: 'run', id: 'run_1' } });
    await a.events
      .forOrg(ORG_LOCAL)
      .append({ type: 'run.stopped', subject: { type: 'run', id: 'run_1' } });
    await b.events.catchUp();
    expect(got.map((e) => e.type)).toEqual(['run.created', 'run.updated', 'run.stopped']);
    await b.events.catchUp(); // again: nothing twice
    expect(got).toHaveLength(3);
  });
});

/** A second store on the same embedded database, as a second replica would have. */
async function openOnSame(a: OpenedStore): Promise<OpenedStore> {
  const { openOn } = await import('../src/index.js');
  return track(openOn(a.db, async () => undefined));
}

// Real Postgres: the same contracts, over LISTEN/NOTIFY on a pool of its own.
const pgUrl = process.env.KRAMA_TEST_POSTGRES_URL;
describe.skipIf(!pgUrl)('Postgres (KRAMA_TEST_POSTGRES_URL)', () => {
  const pgOpen: OpenedStore[] = [];
  afterEach(async () => {
    await Promise.all(pgOpen.splice(0).map((o) => o.close().catch(() => undefined)));
  });
  const store = async () => {
    const s = await openPostgres(pgUrl!);
    pgOpen.push(s);
    return s;
  };
  runLeaseStoreContract(h, async () => {
    const s = await store();
    await s.db.execute(sql`delete from run_leases`);
    return s.leases;
  });
  leaderLeaseStoreContract(h, async () => {
    const s = await store();
    await s.db.execute(sql`delete from deployment_settings where key like 'leader:%'`);
    return s.leader;
  });
  replicaDirectoryContract(h, async () => {
    const s = await store();
    await s.db.execute(sql`delete from replicas`);
    return s.replicas;
  });
  replicaBusContract(
    h,
    async (ids) => {
      // One pool (and one listening connection) for each replica, as separate processes have.
      const buses: PgReplicaBus[] = [];
      for (const replicaId of ids) {
        const s = await store();
        buses.push(await PgReplicaBus.open(s.notifier(), { replicaId }));
      }
      return buses;
    },
    () => new Promise((r) => setTimeout(r, 400)),
  );
});
