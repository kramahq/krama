/** The JSON documents and named leases of organisations in the database: embedded, and Postgres when a test one is given. */
import type { OrgId } from '@kramahq/contract';
import { NO_DOCUMENT } from '@kramahq/engine';
import { jsonDocumentContract, namedLeaseStoreContract } from '@kramahq/engine/testing';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { OrgDb, openOn, openPostgres, type OpenedStore } from '../src/index.js';
import { openFresh } from './fast-pglite.js';

const h = { describe, it, expect } as never;
const A = 'org_docsA' as OrgId;
const B = 'org_docsB' as OrgId;
const pgUrl = process.env.KRAMA_TEST_POSTGRES_URL;
const opened: OpenedStore[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.close().catch(() => undefined)));
});

/** Two stores on one database, as two servers have. */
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
      await both[0].db.execute(sql`truncate org_documents, org_leases`);
      return [...both];
    },
  ],
];

for (const [name, skip, make] of targets)
  describe.skipIf(skip)(name, () => {
    jsonDocumentContract(h, async () => {
      const [a, b] = await make();
      return [a.documents.document(A, 'notes.json'), b.documents.document(A, 'notes.json')];
    });
    namedLeaseStoreContract(h, async () => (await make())[0].orgLeases);

    it('keeps the documents of two organisations apart, in the statement and in the policy', async () => {
      const [a, b] = await make();
      const mine = a.documents.document<{ of: string }>(A, 'packs/registry.json');
      const theirs = b.documents.document<{ of: string }>(B, 'packs/registry.json');
      await mine.put({ of: 'A' }, NO_DOCUMENT);
      expect((await theirs.get()).value).toBeUndefined();
      await theirs.put({ of: 'B' }, NO_DOCUMENT);
      expect((await mine.get()).value).toEqual({ of: 'A' });
      expect([...(await a.documents.versions(A)).keys()]).toEqual(['packs/registry.json']);
      // A query that names no organisation sees only the one its transaction is for.
      const rows = (await new OrgDb(b.db, B, b.rls).run((db) =>
        db.execute(sql`select org_id from org_documents`),
      )) as unknown as { rows: { org_id: string }[] };
      expect(rows.rows).toEqual([{ org_id: B }]);
    });

    it('says which documents there are, and forgets the old ones under a prefix', async () => {
      const [a] = await make();
      const doc = (key: string) => a.documents.document(A, key);
      await doc('kept.json').put(1, NO_DOCUMENT);
      await doc('previews/one').put(1, NO_DOCUMENT);
      await doc('gone.json').remove(await doc('gone.json').put(1, NO_DOCUMENT));
      expect(await a.documents.versions(A)).toEqual(
        new Map([
          ['kept.json', { version: '1', exists: true }],
          ['previews/one', { version: '1', exists: true }],
          ['gone.json', { version: '2', exists: false }],
        ]),
      );
      await a.documents.purge(A, 'previews/', 60_000);
      expect((await a.documents.versions(A)).has('previews/one')).toBe(true);
      await a.documents.purge(A, 'previews/', -60_000);
      expect((await a.documents.versions(A)).size).toBe(2);
    });
  });
