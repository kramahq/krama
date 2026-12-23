import type { OrgId } from '@kramahq/contract';
import {
  DocumentConflictError,
  LiveDocument,
  NO_DOCUMENT,
  updateDocument,
  type JsonDocument,
  type NamedLeaseStore,
} from '../ports/documents.js';
import type { Harness } from './contracts.js';

/** What every kind of JSON document must do. `make` gives two handles on one document that does not exist yet. */
export function jsonDocumentContract(
  h: Harness,
  make: () => Promise<[JsonDocument<Notes>, JsonDocument<Notes>]>,
): void {
  const { describe, it, expect } = h;
  const refused = async (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => e instanceof DocumentConflictError,
    );

  describe('a JSON document', () => {
    it('starts with no value, and is read back as it was written, its keys in the order they had', async () => {
      const [a, b] = await make();
      expect(await a.get()).toEqual({ value: undefined, version: NO_DOCUMENT });
      const version = await a.put({ z: 1, a: 'é\u0000', list: [{ y: null, b: 2 }] }, NO_DOCUMENT);
      const read = await b.get();
      expect(read.version).toBe(version);
      expect(JSON.stringify(read.value)).toBe(
        JSON.stringify({ z: 1, a: 'é\u0000', list: [{ y: null, b: 2 }] }),
      );
      expect(await b.changedSince(version)).toBe(undefined);
      expect(await b.changedSince(NO_DOCUMENT)).toEqual(read);
    });

    it('refuses a write from a version that is not the one now, and leaves what is there', async () => {
      const [a, b] = await make();
      const first = await a.put({ by: 'a' }, NO_DOCUMENT);
      expect(await refused(b.put({ by: 'b' }, NO_DOCUMENT))).toBe(true);
      const second = await b.put({ by: 'b' }, first);
      expect(await refused(a.put({ by: 'a again' }, first))).toBe(true);
      expect(await refused(a.remove(first))).toBe(true);
      expect(await a.get()).toEqual({ value: { by: 'b' }, version: second });
    });

    it('is gone once removed, and can be written anew', async () => {
      const [a, b] = await make();
      const gone = await a.remove(await a.put({ n: 1 }, NO_DOCUMENT));
      expect(await b.get()).toEqual({ value: undefined, version: gone });
      await b.put({ n: 2 }, gone);
      expect((await a.get()).value).toEqual({ n: 2 });
    });

    it('loses no change when two writers change it at once', async () => {
      const [a, b] = await make();
      const add = (doc: JsonDocument<Notes>, name: string) =>
        updateDocument(doc, (v) => ({ ...v, [name]: true }));
      await Promise.all([0, 1, 2].flatMap((n) => [add(a, `a${n}`), add(b, `b${n}`)]));
      expect(Object.keys((await a.get()).value!).sort()).toEqual(
        ['a0', 'a1', 'a2', 'b0', 'b1', 'b2'], //
      );
    });

    it('is taken in by a service that holds it, and never written over by one that has not', async () => {
      const [a, b] = await make();
      let seenByA: Notes | undefined;
      let seenByB: Notes | undefined;
      const liveA = await LiveDocument.open(a, (v) => void (seenByA = v));
      const liveB = await LiveDocument.open(b, (v) => void (seenByB = v));
      const old = liveB.version;
      await liveA.save({ n: 1 }, liveA.version);
      expect(seenByA).toEqual({ n: 1 });
      expect(await refused(liveB.save({ n: 2 }, old))).toBe(true);
      expect(await liveB.refresh()).toBe(true);
      expect(seenByB).toEqual({ n: 1 });
      expect(await liveB.refresh()).toBe(false);
      await liveB.save({ n: 2 }, liveB.version);
      expect((await a.get()).value).toEqual({ n: 2 });
    });
  });
}

type Notes = Record<string, unknown>;

/** What every store of named leases must do. */
export function namedLeaseStoreContract(h: Harness, make: () => Promise<NamedLeaseStore>): void {
  const { describe, it, expect } = h;
  const A = 'org_leaseA' as OrgId;
  const B = 'org_leaseB' as OrgId;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  describe('named leases', () => {
    it('are held by one at a time, each organisation having its own', async () => {
      const s = await make();
      const q = { orgId: A, name: 'repository', ttlMs: 60_000 };
      const got = await Promise.all(['x', 'y'].map((holder) => s.acquire({ ...q, holder })));
      expect(got.filter(Boolean).length).toBe(1);
      expect(Boolean(await s.acquire({ ...q, orgId: B, holder: 'z' }))).toBe(true);
      const holder = got[0] ? 'x' : 'y';
      const { token } = (got[0] ?? got[1])!;
      expect(await s.renew({ ...q, holder, token })).toBe(true);
      await s.release({ ...q, holder, token });
      expect(await s.renew({ ...q, holder, token })).toBe(false);
      expect((await s.acquire({ ...q, holder: 'z' }))!.token > token).toBe(true);
    });

    it('pass to another when the holder is gone, and the old holder cannot renew or release them', async () => {
      const s = await make();
      const q = { orgId: A, name: 'crashed' };
      const old = (await s.acquire({ ...q, holder: 'x', ttlMs: 30 }))!;
      await wait(60);
      const next = (await s.acquire({ ...q, holder: 'y', ttlMs: 60_000 }))!;
      expect(next.token > old.token).toBe(true);
      expect(await s.renew({ ...q, holder: 'x', token: old.token, ttlMs: 60_000 })).toBe(false);
      await s.release({ ...q, holder: 'x', token: old.token });
      expect(await s.acquire({ ...q, holder: 'x', ttlMs: 60_000 })).toBe(undefined);
    });
  });
}
