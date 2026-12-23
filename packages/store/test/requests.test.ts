/** Operations and Idempotency-Keys that servers on one database keep for each other: embedded, and Postgres when given. */
import type { OrgId } from '@kramahq/contract';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { OrgDb, openOn, openPostgres, type OpenedStore } from '../src/index.js';
import { openFresh } from './fast-pglite.js';

const A = 'org_reqsA' as OrgId;
const B = 'org_reqsB' as OrgId;
const pgUrl = process.env.KRAMA_TEST_POSTGRES_URL;
const opened: OpenedStore[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.close().catch(() => undefined)));
});

const targets: [string, boolean, () => Promise<[OpenedStore, OpenedStore]>][] = [
  [
    'PGlite',
    false,
    async () => {
      const a = await openFresh();
      return [a, await openOn(a.db, async () => undefined)];
    },
  ],
  [
    'Postgres (KRAMA_TEST_POSTGRES_URL)',
    !pgUrl,
    async () => {
      const both = [await openPostgres(pgUrl!), await openPostgres(pgUrl!)] as const;
      opened.push(...both);
      await both[0].db.execute(sql`truncate org_operations, org_idempotency_keys`);
      return [...both];
    },
  ],
];

const ALIVE = 60_000;
/** A server that took something and was never heard of again. */
const GONE = -1;

for (const [name, skip, make] of targets)
  describe.skipIf(skip)(name, () => {
    it('shows an operation to every server, and lets only the first end it', async () => {
      const [a, b] = await make();
      await a.operations.add(A, 'op_1', { owner: 'u', value: { n: 1 }, aliveMs: ALIVE });
      expect(await b.operations.get(A, 'op_1')).toEqual({
        owner: 'u',
        value: { n: 1 },
        open: true,
        lapsed: false,
      });
      expect(await b.operations.get(B, 'op_1')).toBeUndefined();
      expect(await b.operations.write(B, 'op_1', { n: 0 }, { end: true })).toBe(false);
      expect(await a.operations.write(A, 'op_1', { n: 2 })).toBe(true);
      const ends = await Promise.all([
        a.operations.write(A, 'op_1', { by: 'a' }, { end: true }),
        b.operations.write(A, 'op_1', { by: 'b' }, { end: true }),
      ]);
      expect(ends.filter(Boolean)).toHaveLength(1);
      expect(await a.operations.get(A, 'op_1')).toMatchObject({
        value: { by: ends[0] ? 'a' : 'b' },
        open: false,
        lapsed: false,
      });
      expect(await a.operations.write(A, 'op_1', { n: 9 })).toBe(false);
      expect(await a.operations.keepAlive(A, ['op_1'], ALIVE)).toEqual([]);
    });

    it('finds the operations of a server that is gone in every organisation, and forgets old ones', async () => {
      const [a, b] = await make();
      await a.operations.add(A, 'op_gone', { owner: 'u', value: 1, aliveMs: GONE });
      await a.operations.add(B, 'op_gone', { owner: 'u', value: 1, aliveMs: GONE });
      await a.operations.add(A, 'op_here', { owner: 'u', value: 1, aliveMs: ALIVE });
      const lapsed = await b.operations.lapsed(10);
      expect(lapsed.map((x) => `${x.orgId} ${x.id}`).sort()).toEqual([
        `${A} op_gone`,
        `${B} op_gone`,
      ]);
      expect(await b.operations.lapsed(1)).toHaveLength(1);
      // One that is alive is not ended as lapsed, and one that says it is there after all is alive again.
      expect(await b.operations.write(A, 'op_here', 2, { end: true, lapsed: true })).toBe(false);
      expect(await a.operations.keepAlive(B, ['op_gone'], ALIVE)).toEqual(['op_gone']);
      expect(await b.operations.write(B, 'op_gone', 2, { end: true, lapsed: true })).toBe(false);
      expect(await b.operations.write(A, 'op_gone', 2, { end: true, lapsed: true })).toBe(true);
      expect(await b.operations.lapsed(10)).toEqual([]);

      await a.operations.expire(ALIVE);
      expect(await a.operations.get(A, 'op_gone')).toBeDefined();
      await a.operations.expire(-1000);
      expect(await a.operations.get(A, 'op_gone')).toBeUndefined();
      expect(await a.operations.get(A, 'op_here')).toBeDefined();
    });

    const use = (claim: string, more: object = {}) => ({
      caller: 'u',
      key: 'k',
      claim,
      fingerprint: 'f',
      aliveMs: ALIVE,
      keepMs: ALIVE,
      ...more,
    });

    it('gives a key to one of many that ask at the same moment, and each caller its own', async () => {
      const [a, b] = await make();
      const asked = await Promise.all(
        Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).idempotency.claim(A, use(`c${i}`))),
      );
      expect(asked.filter((x) => x === undefined)).toHaveLength(1);
      expect(asked.find((x) => x)).toEqual({ fingerprint: 'f', lapsed: false });
      const mine = `c${asked.indexOf(undefined)}`;
      expect(await a.idempotency.claim(A, use('other', { caller: 'v' }))).toBeUndefined();
      expect(await a.idempotency.claim(B, use('theirs'))).toBeUndefined();

      // Only the claim that has it can answer it.
      await b.idempotency.answer(A, 'other', { status: 500 });
      await b.idempotency.answer(A, mine, { status: 201 });
      expect(await a.idempotency.claim(A, use('again'))).toEqual({
        fingerprint: 'f',
        response: { status: 201 },
        lapsed: false,
      });
      await a.idempotency.abandon(B, mine);
      expect(await a.idempotency.claim(A, use('again'))).toBeDefined();
      await a.idempotency.abandon(A, mine);
      expect(await a.idempotency.claim(A, use('again'))).toBeUndefined();
    });

    it('keeps the key of a server that is gone until its time is over', async () => {
      const [a, b] = await make();
      await a.idempotency.claim(A, use('gone', { aliveMs: GONE }));
      await b.idempotency.expire();
      expect(await b.idempotency.claim(A, use('next'))).toEqual({ fingerprint: 'f', lapsed: true });
      await a.idempotency.keepAlive(A, ['gone'], ALIVE);
      expect(await b.idempotency.claim(A, use('next'))).toMatchObject({ lapsed: false });
      await a.idempotency.abandon(A, 'gone');

      // Past its time a key is free, unless the work under it still goes on.
      await a.idempotency.claim(A, use('long', { keepMs: GONE }));
      await b.idempotency.expire();
      expect(await b.idempotency.claim(A, use('next'))).toMatchObject({ lapsed: false });
      await a.idempotency.answer(A, 'long', { status: 200 });
      expect(await b.idempotency.claim(A, use('next', { keepMs: GONE }))).toBeUndefined();
      await b.idempotency.answer(A, 'next', { status: 200 });
      await a.idempotency.expire();
      const left = (await new OrgDb(a.db, A, a.rls).run((db) =>
        db.execute(sql`select key from org_idempotency_keys`),
      )) as unknown as { rows: unknown[] };
      expect(left.rows).toEqual([]);
    });
  });
