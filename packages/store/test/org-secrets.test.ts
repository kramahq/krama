/**
 * The per-organisation secret store (ADR-0036): values sealed under a key of the organisation and bound to it and to
 * the secret's name, and kept apart by forced row-level security. Embedded Postgres from the migrated template (fast).
 */
import { createHash } from 'node:crypto';
import { OrgSecretExists, type OrgSecretRecord } from '@kramahq/engine';
import type { OrgId } from '@kramahq/contract';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { PgOrgSecretStore, SecretBox, secretContext, type OpenedStore } from '../src/index.js';
import { openFresh } from './fast-pglite.js';

const A = 'org_secA' as OrgId;
const B = 'org_secB' as OrgId;
const AT = '2026-12-16T10:00:00.000Z';
const ROOT = Buffer.alloc(32, 7);
const VALUE = 'sk-ant-api03-THIS-IS-A-TEST-VALUE-0001';
// Each organisation has its own key, derived from the deployment's.
const boxFor = (org: OrgId) =>
  new SecretBox(createHash('sha256').update(ROOT).update(org).digest());

const rec = (org: OrgId, name: string, over: Partial<OrgSecretRecord> = {}): OrgSecretRecord => ({
  orgId: org,
  name,
  key: '',
  kind: 'apiKey',
  description: 'for tests',
  location: 'internal',
  createdBy: 'usr_1',
  createdAt: AT,
  updatedBy: 'usr_1',
  updatedAt: AT,
  ...over,
});
const stores = async (): Promise<{ o: OpenedStore; s: PgOrgSecretStore }> => {
  const o = await openFresh();
  return { o, s: new PgOrgSecretStore(o.db, o.rls, boxFor) };
};
const rows = async (o: OpenedStore) =>
  (
    (await o.db.execute(
      sql`select org_id, key, sealed from org_secrets order by org_id, key`,
    )) as unknown as {
      rows: { org_id: string; key: string; sealed: string | null }[];
    }
  ).rows;

describe('org secret store', () => {
  it('keeps a value sealed, opens it for its own organisation, and finds a name however it is spelled', async () => {
    const { o, s } = await stores();
    await s.forOrg(A).create(rec(A, 'anthropic-api-key'), VALUE);
    const [row] = await rows(o);
    expect(row!.sealed).not.toContain(VALUE);
    expect(JSON.stringify(row)).not.toContain(VALUE);
    const opened = await s.forOrg(A).open('ANTHROPIC_API_KEY');
    expect(opened?.value).toBe(VALUE);
    expect(opened?.record.name).toBe('anthropic-api-key');
    expect(opened?.record.key).toBe('ANTHROPIC_API_KEY');
    await expect(s.forOrg(A).create(rec(A, 'Anthropic.API.Key'), 'x')).rejects.toBeInstanceOf(
      OrgSecretExists,
    );
  });

  it('keeps no value in the row of a secret held by an external manager', async () => {
    const { o, s } = await stores();
    await s.forOrg(A).create(rec(A, 'ext', { location: 'vault' }), 'must-not-be-stored');
    const [row] = await rows(o);
    expect(row!.sealed).toBeNull();
    expect((await s.forOrg(A).open('ext'))?.value).toBeUndefined();
  });

  it('replaces a value, records use, and removes a secret', async () => {
    const { s } = await stores();
    const repo = s.forOrg(A);
    await repo.create(rec(A, 'k'), 'one');
    await repo.update('k', { by: 'usr_2', at: '2026-12-17T00:00:00.000Z', value: 'two' });
    await repo.markUsed('k', '2026-12-18T00:00:00.000Z', 'run_1');
    const got = await repo.open('k');
    expect(got?.value).toBe('two');
    expect(got?.record).toMatchObject({
      updatedBy: 'usr_2',
      createdBy: 'usr_1',
      lastUsedAt: '2026-12-18T00:00:00.000Z',
      lastUsedRunId: 'run_1',
    });
    expect(await repo.delete('k')).toBe(true);
    expect(await repo.delete('k')).toBe(false);
    expect(await repo.open('k')).toBeUndefined();
  });

  it('does not decrypt a value copied to another row or to another organisation', async () => {
    const { o, s } = await stores();
    await s.forOrg(A).create(rec(A, 'one'), VALUE);
    await s.forOrg(A).create(rec(A, 'two'), 'other');
    await s.forOrg(B).create(rec(B, 'one'), 'b-value');
    const [a1] = (await rows(o)).filter((r) => r.org_id === A && r.key === 'ONE');
    // Into another name of the same organisation: the binding to the name refuses it.
    await o.db.execute(
      sql`update org_secrets set sealed = ${a1!.sealed} where org_id = ${A} and key = 'TWO'`,
    );
    await expect(s.forOrg(A).open('two')).rejects.toThrow();
    // Into another organisation's row of the same name: its key and binding differ.
    await o.db.execute(
      sql`update org_secrets set sealed = ${a1!.sealed} where org_id = ${B} and key = 'ONE'`,
    );
    await expect(s.forOrg(B).open('one')).rejects.toThrow();
    // The sealed form is also bound by its context, not only by where it sits.
    const sealed = boxFor(A).seal(VALUE, secretContext(A, 'ONE'));
    expect(() => boxFor(A).open(sealed, secretContext(A, 'TWO'))).toThrow();
    expect(() => boxFor(B).open(sealed, secretContext(B, 'ONE'))).toThrow();
  });

  it('shows an organisation its own secrets and settings only, with the policy as the backstop', async () => {
    const { o, s } = await stores();
    await s.forOrg(A).create(rec(A, 'shared-name'), 'a');
    await s.forOrg(B).create(rec(B, 'shared-name'), 'b');
    await s.forOrg(B).create(rec(B, 'only-b'), 'b2');
    expect((await s.forOrg(A).list()).map((r) => r.name)).toEqual(['shared-name']);
    expect((await s.forOrg(B).list()).map((r) => r.name)).toEqual(['only-b', 'shared-name']);
    expect(await s.forOrg(A).open('only-b')).toBeUndefined();
    expect(await s.forOrg(A).delete('only-b')).toBe(false);
    expect((await s.forOrg(B).open('only-b'))?.value).toBe('b2');
    await s.forOrg(A).putSettings(
      {
        backend: 'vault',
        vault: { address: 'https://v.example.com', mount: 'secret', pathPrefix: 'k/a' },
      },
      'hvs.token-a',
    );
    expect((await s.forOrg(B).settings()).backend).toBe('internal');
    expect(await s.forOrg(B).openToken()).toBeUndefined();
    expect(await s.forOrg(A).openToken()).toBe('hvs.token-a');
    // Without an organisation set on the transaction, the policy shows nothing and refuses writes.
    const bare = await o.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('role', ${o.rls.role ?? 'krama_app'}, true)`);
      return (await tx.execute(sql`select count(*)::int as n from org_secrets`)) as unknown as {
        rows: { n: number }[];
      };
    });
    expect(bare.rows[0]!.n).toBe(0);
  });
});
