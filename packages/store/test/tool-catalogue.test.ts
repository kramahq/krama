/**
 * The tool catalogue's rows in the database: an organisation reads and writes only its own, under forced row-level
 * security. Embedded Postgres from the migrated template (fast).
 */
import type { ToolCatalogueRow } from '@kramahq/engine';
import type { OrgId } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { PgToolCatalogueStore } from '../src/index.js';
import { openFresh } from './fast-pglite.js';

const A = 'org_toolA' as OrgId;
const B = 'org_toolB' as OrgId;
const row = (id: string, over: Partial<ToolCatalogueRow> = {}): ToolCatalogueRow => ({
  id,
  status: 'candidate',
  updatedAt: '2026-12-18T10:00:00.000Z',
  ...over,
});

describe('tool catalogue store', () => {
  it('keeps a row, replaces it, and deletes it', async () => {
    const o = await openFresh();
    const a = new PgToolCatalogueStore(o.db, o.rls).forOrg(A);
    await a.put(row('web-search'));
    await a.put(row('web-search', { status: 'allowed', allowedBy: 'u_1', approval: 'ask' }));
    expect(await a.get('web-search')).toEqual(
      row('web-search', { status: 'allowed', allowedBy: 'u_1', approval: 'ask' }),
    );
    expect((await a.list()).map((r) => r.id)).toEqual(['web-search']);
    expect(await a.delete('web-search')).toBe(true);
    expect(await a.delete('web-search')).toBe(false);
    expect(await a.get('web-search')).toBeUndefined();
  });

  it('shows an organisation only its own rows, with the same id free in each', async () => {
    const o = await openFresh();
    const s = new PgToolCatalogueStore(o.db, o.rls);
    await s.forOrg(A).put(row('desk', { status: 'allowed' }));
    await s.forOrg(B).put(row('desk', { status: 'blocked' }));
    await s.forOrg(B).put(row('only-b'));
    expect((await s.forOrg(A).list()).map((r) => [r.id, r.status])).toEqual([['desk', 'allowed']]);
    expect(await s.forOrg(A).get('only-b')).toBeUndefined();
    expect(await s.forOrg(A).delete('only-b')).toBe(false);
    expect((await s.forOrg(B).get('desk'))?.status).toBe('blocked');
  });
});
