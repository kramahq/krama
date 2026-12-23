/** The files a single server keeps its documents in, and the locks between servers. */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrgId } from '@kramahq/contract';
import { NO_DOCUMENT, type NamedLeaseStore } from '@kramahq/engine';
import { jsonDocumentContract } from '@kramahq/engine/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { fileDocument } from '../src/documents.js';
import { BusyError, LeaseLocks } from '../src/org-locks.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama documents '));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('a document in a file', () => {
  jsonDocumentContract({ describe, it, expect } as never, async () => {
    const file = join(tmp(), 'packs', 'registry.json');
    return [fileDocument(file), fileDocument(file)];
  });

  it('is the file it has always been, and leaves nothing beside it', async () => {
    const dir = tmp();
    await fileDocument(join(dir, 'lock.json')).put({ version: 1, sources: {} }, NO_DOCUMENT);
    expect(readFileSync(join(dir, 'lock.json'), 'utf8')).toBe(
      '{\n  "version": 1,\n  "sources": {}\n}\n',
    );
    expect(readdirSync(dir)).toEqual(['lock.json']);
  });

  it('is written while others keep reading it', async () => {
    const file = join(tmp(), 'registry.json');
    const doc = fileDocument<{ n: number }>(file);
    let version = await doc.put({ n: 0 }, NO_DOCUMENT);
    let reading = true;
    const readers = Array.from({ length: 8 }, async () => {
      while (reading) expect((await fileDocument<{ n: number }>(file).get()).value).toBeDefined();
    });
    for (let n = 1; n <= 100; n++) version = await doc.put({ n }, version);
    reading = false;
    await Promise.all(readers);
    expect((await doc.get()).value).toEqual({ n: 100 });
  });

  it('says a file that is not JSON is broken, unless it is one that may be started over', async () => {
    const file = join(tmp(), 'registry.json');
    writeFileSync(file, '{"packs": [');
    await expect(fileDocument(file).get()).rejects.toThrow();
    const doc = fileDocument(file, { lenient: true });
    const { value, version } = await doc.get();
    expect(value).toBeUndefined();
    await doc.put({ packs: [] }, version);
    expect((await doc.get()).value).toEqual({ packs: [] });
  });
});

/** Leases as the database keeps them, on a clock the test moves. */
class Leases implements NamedLeaseStore {
  now = 0;
  private rows = new Map<string, { holder: string; token: number; until: number }>();
  async acquire(q: { orgId: OrgId; name: string; holder: string; ttlMs: number }) {
    const key = `${q.orgId}/${q.name}`;
    const row = this.rows.get(key);
    if (row && row.until > this.now) return undefined;
    const token = (row?.token ?? 0) + 1;
    this.rows.set(key, { holder: q.holder, token, until: this.now + q.ttlMs });
    return { token };
  }
  async renew(q: { orgId: OrgId; name: string; holder: string; token: number; ttlMs: number }) {
    const row = this.rows.get(`${q.orgId}/${q.name}`);
    if (row?.token !== q.token || row.until <= this.now) return false;
    row.until = this.now + q.ttlMs;
    return true;
  }
  async release(q: { orgId: OrgId; name: string; token: number }) {
    const row = this.rows.get(`${q.orgId}/${q.name}`);
    if (row?.token === q.token) row.until = this.now;
  }
}

describe('a lock between servers', () => {
  const A = 'org_locksAa' as OrgId;
  const B = 'org_locksBb' as OrgId;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('lets one server at a time in, whoever asks, and keeps organisations apart', async () => {
    const leases = new Leases();
    const servers = [new LeaseLocks(leases, { pollMs: 1 }), new LeaseLocks(leases, { pollMs: 1 })];
    let inside = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, ++inside);
      await wait(2);
      inside--;
    };
    await Promise.all(
      [0, 1, 0, 1, 0, 1].map((n) => servers[n]!.run(A, 'packages', work)), //
    );
    expect(most).toBe(1);
    await servers[0]!.run(A, 'packages', () =>
      servers[1]!.run(B, 'packages', async () => undefined),
    );
  });

  it('gives up on a server that does not finish, and takes over from one that crashed', async () => {
    const leases = new Leases();
    // A server that took the lock and is no more: nobody renews it.
    await leases.acquire({ orgId: A, name: 'packages', holder: 'gone', ttlMs: 30_000 });
    const locks = new LeaseLocks(leases, { pollMs: 1, waitMs: 20 });
    await expect(locks.run(A, 'packages', async () => 1)).rejects.toThrow(BusyError);
    leases.now = 30_001;
    expect(await locks.run(A, 'packages', async () => 1)).toBe(1);
  });

  it('holds on for as long as the work takes', async () => {
    const leases = new Leases();
    const locks = new LeaseLocks(leases, { ttlMs: 1000, renewEveryMs: 1 });
    await locks.run(A, 'packages', async () => {
      for (let i = 0; i < 4; i++) {
        leases.now += 600;
        await wait(10);
      }
      expect(await leases.acquire({ orgId: A, name: 'packages', holder: 'b', ttlMs: 1 })).toBe(
        undefined,
      );
    });
  });
});
