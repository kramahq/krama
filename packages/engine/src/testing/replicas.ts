import type { OrgId } from '@kramahq/contract';
import type {
  ReplicaBus,
  ReplicaDirectory,
  ReplicaRecord,
  RunLease,
  RunLeaseStore,
} from '../ports/replicas.js';
import type { LeaderLease, LeaderLeaseStore } from '../ports/leader.js';
import type { Harness } from './contracts.js';

/** Run leases in memory: the fake of `RunLeaseStore`, with the same rules as the SQL. */
export class MemoryRunLeaseStore implements RunLeaseStore {
  private readonly rows = new Map<string, RunLease & { released: boolean }>();

  async acquire(q: {
    orgId: OrgId;
    runId: string;
    replicaId: string;
    now: Date;
    ttlMs: number;
  }): Promise<RunLease | undefined> {
    const key = `${q.orgId}/${q.runId}`;
    const at = q.now.toISOString();
    const expiresAt = new Date(q.now.getTime() + q.ttlMs).toISOString();
    const row = this.rows.get(key);
    if (!row) {
      const made = {
        orgId: q.orgId,
        runId: q.runId,
        replicaId: q.replicaId,
        token: 1,
        expiresAt,
        released: false,
      };
      this.rows.set(key, made);
      return { ...made };
    }
    const live = !row.released && row.expiresAt > at;
    if (live && row.replicaId !== q.replicaId) return undefined;
    // The same replica keeps its token while its lease is live; anyone else (or itself after a lapse) takes the next.
    const token = live ? row.token : row.token + 1;
    Object.assign(row, { replicaId: q.replicaId, token, expiresAt, released: false });
    return { ...row };
  }

  async renew(q: { replicaId: string; now: Date; ttlMs: number }) {
    const at = q.now.toISOString();
    const out: { orgId: OrgId; runId: string; token: number }[] = [];
    for (const row of this.rows.values()) {
      if (row.replicaId !== q.replicaId || row.released || row.expiresAt <= at) continue;
      row.expiresAt = new Date(q.now.getTime() + q.ttlMs).toISOString();
      out.push({ orgId: row.orgId, runId: row.runId, token: row.token });
    }
    return out;
  }

  async release(q: { orgId: OrgId; runId: string; replicaId: string; token: number }) {
    const row = this.rows.get(`${q.orgId}/${q.runId}`);
    if (row && row.replicaId === q.replicaId && row.token === q.token) row.released = true;
  }

  async abandon(q: { orgId: OrgId; runId: string; replicaId: string; token: number; now: Date }) {
    const row = this.rows.get(`${q.orgId}/${q.runId}`);
    if (row && row.replicaId === q.replicaId && row.token === q.token && !row.released)
      row.expiresAt = q.now.toISOString();
  }

  async get(orgId: OrgId, runId: string): Promise<RunLease | undefined> {
    const row = this.rows.get(`${orgId}/${runId}`);
    return row && !row.released ? { ...row } : undefined;
  }

  async lapsed(now: Date, limit: number): Promise<RunLease[]> {
    const at = now.toISOString();
    return [...this.rows.values()]
      .filter((r) => !r.released && r.expiresAt <= at)
      .sort((a, b) => (a.expiresAt < b.expiresAt ? -1 : 1))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }
}

export class MemoryReplicaDirectory implements ReplicaDirectory {
  private readonly rows = new Map<string, ReplicaRecord>();

  async heartbeat(r: { id: string; now: Date; info: Record<string, unknown> }): Promise<void> {
    const seenAt = r.now.toISOString();
    const row = this.rows.get(r.id);
    this.rows.set(r.id, { id: r.id, startedAt: row?.startedAt ?? seenAt, seenAt, info: r.info });
  }
  async live(since: Date): Promise<ReplicaRecord[]> {
    return [...this.rows.values()].filter((r) => r.seenAt >= since.toISOString());
  }
  async remove(id: string): Promise<void> {
    this.rows.delete(id);
  }
}

const ORG = 'org_leases' as OrgId;
const OTHER = 'org_leases2' as OrgId;
const T0 = new Date('2026-12-16T10:00:00.000Z');
const after = (ms: number) => new Date(T0.getTime() + ms);

/** What every `RunLeaseStore` must do: one holder at a time, a token that only grows, leases that lapse. */
export function runLeaseStoreContract(
  h: Harness,
  make: () => RunLeaseStore | Promise<RunLeaseStore>,
): void {
  const { describe, it, expect } = h;
  describe('Run leases', () => {
    it('gives a free run to the first replica and keeps it from the others while the lease lives', async () => {
      const s = await make();
      const a = await s.acquire({
        orgId: ORG,
        runId: 'run_l1',
        replicaId: 'a',
        now: T0,
        ttlMs: 1000,
      });
      expect(a).toMatchObject({ replicaId: 'a', token: 1, runId: 'run_l1' });
      expect(
        await s.acquire({
          orgId: ORG,
          runId: 'run_l1',
          replicaId: 'b',
          now: after(500),
          ttlMs: 1000,
        }),
      ).toBeUndefined();
      // The holder asking again extends the lease and keeps its token.
      const again = await s.acquire({
        orgId: ORG,
        runId: 'run_l1',
        replicaId: 'a',
        now: after(800),
        ttlMs: 1000,
      });
      expect(again?.token).toBe(1);
      expect(again?.expiresAt).toBe(after(1800).toISOString());
      expect(
        await s.acquire({
          orgId: ORG,
          runId: 'run_l1',
          replicaId: 'b',
          now: after(1500),
          ttlMs: 1000,
        }),
      ).toBeUndefined();
    });

    it('hands a lapsed run to the next replica with a larger token, and the old holder cannot renew it', async () => {
      const s = await make();
      await s.acquire({ orgId: ORG, runId: 'run_l2', replicaId: 'a', now: T0, ttlMs: 1000 });
      const b = await s.acquire({
        orgId: ORG,
        runId: 'run_l2',
        replicaId: 'b',
        now: after(2000),
        ttlMs: 1000,
      });
      expect(b).toMatchObject({ replicaId: 'b', token: 2 });
      expect(await s.renew({ replicaId: 'a', now: after(2100), ttlMs: 1000 })).toEqual([]);
      // A stale release does nothing to the new holder's lease.
      await s.release({ orgId: ORG, runId: 'run_l2', replicaId: 'a', token: 1 });
      expect((await s.get(ORG, 'run_l2'))?.replicaId).toBe('b');
    });

    it('renews every live lease of a replica in one go and drops the ones that lapsed', async () => {
      const s = await make();
      await s.acquire({ orgId: ORG, runId: 'run_l3', replicaId: 'a', now: T0, ttlMs: 1000 });
      await s.acquire({ orgId: OTHER, runId: 'run_l4', replicaId: 'a', now: T0, ttlMs: 5000 });
      const kept = await s.renew({ replicaId: 'a', now: after(2000), ttlMs: 1000 });
      expect(kept).toEqual([{ orgId: OTHER, runId: 'run_l4', token: 1 }]);
    });

    it('lists lapsed leases of every organisation, oldest first, and not released or live ones', async () => {
      const s = await make();
      await s.acquire({ orgId: ORG, runId: 'run_l5', replicaId: 'a', now: T0, ttlMs: 1000 });
      await s.acquire({
        orgId: OTHER,
        runId: 'run_l6',
        replicaId: 'a',
        now: after(100),
        ttlMs: 1000,
      });
      await s.acquire({ orgId: ORG, runId: 'run_l7', replicaId: 'a', now: T0, ttlMs: 9000 });
      const l8 = await s.acquire({
        orgId: ORG,
        runId: 'run_l8',
        replicaId: 'a',
        now: T0,
        ttlMs: 1000,
      });
      await s.release({ orgId: ORG, runId: 'run_l8', replicaId: 'a', token: l8!.token });
      const lapsed = await s.lapsed(after(3000), 10);
      expect(lapsed.map((l) => l.runId)).toEqual(['run_l5', 'run_l6']);
    });

    it('lets a replica that is stopping abandon a run, so it shows as lapsed at once and the next holder has a larger token', async () => {
      const s = await make();
      const a = await s.acquire({
        orgId: ORG,
        runId: 'run_la',
        replicaId: 'a',
        now: T0,
        ttlMs: 60_000,
      });
      await s.abandon({
        orgId: ORG,
        runId: 'run_la',
        replicaId: 'a',
        token: a!.token,
        now: after(10),
      });
      expect((await s.lapsed(after(10), 10)).map((l) => l.runId)).toEqual(['run_la']);
      expect(
        await s.acquire({
          orgId: ORG,
          runId: 'run_la',
          replicaId: 'b',
          now: after(20),
          ttlMs: 1000,
        }),
      ).toMatchObject({ replicaId: 'b', token: 2 });
    });

    it('frees a released run for anyone, and its token keeps growing', async () => {
      const s = await make();
      const a = await s.acquire({
        orgId: ORG,
        runId: 'run_l9',
        replicaId: 'a',
        now: T0,
        ttlMs: 1000,
      });
      await s.release({ orgId: ORG, runId: 'run_l9', replicaId: 'a', token: a!.token });
      expect(await s.get(ORG, 'run_l9')).toBeUndefined();
      const b = await s.acquire({
        orgId: ORG,
        runId: 'run_l9',
        replicaId: 'b',
        now: after(10),
        ttlMs: 1000,
      });
      expect(b?.token).toBe(2);
    });
  });
}

/** What every `ReplicaDirectory` must do: say who was seen lately. */
export function replicaDirectoryContract(
  h: Harness,
  make: () => ReplicaDirectory | Promise<ReplicaDirectory>,
): void {
  const { describe, it, expect } = h;
  describe('Replica directory', () => {
    it('lists the replicas seen since a time, and forgets one removed', async () => {
      const d = await make();
      await d.heartbeat({ id: 'a', now: T0, info: { v: 1 } });
      await d.heartbeat({ id: 'b', now: after(5000), info: {} });
      expect((await d.live(after(1000))).map((r) => r.id)).toEqual(['b']);
      await d.heartbeat({ id: 'a', now: after(6000), info: { v: 2 } });
      const live = await d.live(after(1000));
      expect(live.map((r) => r.id).sort()).toEqual(['a', 'b']);
      expect(live.find((r) => r.id === 'a')?.info).toEqual({ v: 2 });
      await d.remove('b');
      expect((await d.live(T0)).map((r) => r.id)).toEqual(['a']);
    });
  });
}

/**
 * What every `ReplicaBus` must do: reach the other replicas and not the sender, one replica when it is named, in the
 * order sent. `make` returns connected buses with the given ids.
 */
export function replicaBusContract(
  h: Harness,
  make: (ids: string[]) => Promise<ReplicaBus[]> | ReplicaBus[],
  settle: () => Promise<void> = () => new Promise((r) => setTimeout(r, 30)),
): void {
  const { describe, it, expect } = h;
  describe('Replica bus', () => {
    it('delivers a broadcast to every other replica and never to the sender', async () => {
      const [a, b, c] = await make(['bus_a', 'bus_b', 'bus_c']);
      const got: string[] = [];
      for (const bus of [a!, b!, c!])
        bus.subscribe('t', (m, from) => got.push(`${bus.replicaId}<-${from}:${JSON.stringify(m)}`));
      await a!.publish('t', { n: 1 });
      await settle();
      expect(got.sort()).toEqual(['bus_b<-bus_a:{"n":1}', 'bus_c<-bus_a:{"n":1}']);
    });

    it('delivers a direct message to the named replica only, in the order sent', async () => {
      const [a, b, c] = await make(['bus_d', 'bus_e', 'bus_f']);
      const seen: unknown[] = [];
      b!.subscribe('t', (m) => seen.push(m));
      c!.subscribe('t', () => seen.push('wrong'));
      for (let i = 0; i < 20; i++) await a!.publish('t', i, 'bus_e');
      await settle();
      expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i));
    });

    it('carries a message larger than one notification', async () => {
      const [a, b] = await make(['bus_g', 'bus_h']);
      const got: string[] = [];
      b!.subscribe('big', (m) => got.push((m as { s: string }).s));
      const s = 'x'.repeat(40_000);
      await a!.publish('big', { s });
      await settle();
      await settle();
      expect(got).toEqual([s]);
    });

    it('keeps topics apart and stops delivering after unsubscribe', async () => {
      const [a, b] = await make(['bus_i', 'bus_j']);
      const got: string[] = [];
      const off = b!.subscribe('one', () => got.push('one'));
      b!.subscribe('two', () => got.push('two'));
      await a!.publish('two', 1);
      await a!.publish('one', 1);
      await settle();
      off();
      await a!.publish('one', 2);
      await settle();
      expect(got.sort()).toEqual(['one', 'two']);
    });
  });
}

/** Named leader leases in memory: the fake of `LeaderLeaseStore`, with the same rules as the SQL. */
export class MemoryLeaderLeaseStore implements LeaderLeaseStore {
  private readonly rows = new Map<string, LeaderLease & { released: boolean }>();

  async acquire(q: { name: string; replicaId: string; now: Date; ttlMs: number }) {
    const at = q.now.toISOString();
    const expiresAt = new Date(q.now.getTime() + q.ttlMs).toISOString();
    const row = this.rows.get(q.name);
    if (!row) {
      const made = { name: q.name, replicaId: q.replicaId, token: 1, expiresAt, released: false };
      this.rows.set(q.name, made);
      return { ...made };
    }
    const live = !row.released && row.expiresAt > at;
    if (live && row.replicaId !== q.replicaId) return undefined;
    const token = live ? row.token : row.token + 1;
    Object.assign(row, { replicaId: q.replicaId, token, expiresAt, released: false });
    return { ...row };
  }

  async release(q: { name: string; replicaId: string; token: number }) {
    const row = this.rows.get(q.name);
    if (row && row.replicaId === q.replicaId && row.token === q.token) row.released = true;
  }

  async get(name: string) {
    const row = this.rows.get(name);
    return row && !row.released ? { ...row } : undefined;
  }
}

/** What every `LeaderLeaseStore` must do: one leader at a time, a token that only grows, a lease that lapses. */
export function leaderLeaseStoreContract(
  h: Harness,
  make: () => LeaderLeaseStore | Promise<LeaderLeaseStore>,
): void {
  const { describe, it, expect } = h;
  describe('Leader leases', () => {
    it('gives the lease to the first replica, keeps the others out while it lives, and passes it on when it lapses', async () => {
      const s = await make();
      expect(
        await s.acquire({ name: 'pools', replicaId: 'a', now: T0, ttlMs: 1000 }),
      ).toMatchObject({ replicaId: 'a', token: 1 });
      expect(
        await s.acquire({ name: 'pools', replicaId: 'b', now: after(500), ttlMs: 1000 }),
      ).toBeUndefined();
      // The holder asking again extends the lease and keeps its token.
      expect(
        await s.acquire({ name: 'pools', replicaId: 'a', now: after(800), ttlMs: 1000 }),
      ).toMatchObject({ replicaId: 'a', token: 1, expiresAt: after(1800).toISOString() });
      expect(
        await s.acquire({ name: 'pools', replicaId: 'b', now: after(1700), ttlMs: 1000 }),
      ).toBeUndefined();
      // Lapsed: another replica takes it, with a larger token.
      const b = await s.acquire({ name: 'pools', replicaId: 'b', now: after(1900), ttlMs: 1000 });
      expect(b).toMatchObject({ replicaId: 'b', token: 2 });
      // The old holder's release is for a lease that is no longer its own: nothing happens.
      await s.release({ name: 'pools', replicaId: 'a', token: 1 });
      expect((await s.get('pools'))?.replicaId).toBe('b');
    });

    it('lets another replica lead at once when the leader gives the lease up, and keeps names apart', async () => {
      const s = await make();
      const a = await s.acquire({ name: 'x', replicaId: 'a', now: T0, ttlMs: 10_000 });
      expect(await s.acquire({ name: 'y', replicaId: 'b', now: T0, ttlMs: 10_000 })).toMatchObject({
        replicaId: 'b',
        token: 1,
      });
      await s.release({ name: 'x', replicaId: 'a', token: a!.token });
      expect(await s.get('x')).toBeUndefined();
      expect(
        await s.acquire({ name: 'x', replicaId: 'b', now: after(1), ttlMs: 10_000 }),
      ).toMatchObject({ replicaId: 'b', token: 2 });
    });
  });
}
