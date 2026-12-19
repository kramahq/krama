/**
 * Runner identity storage (ADR-0038): the same contract run against the in-memory fakes (fast, always) and the database
 * (embedded Postgres, seconds: KRAMA_SLOW_TESTS=1, as CI and releases do), plus what only the database can show: forced
 * row-level security with narrow lookups, and nothing secret in the clear.
 */
import type { OrgId } from '@kramahq/contract';
import type { OAuthStorage, RunnerRecord, RunnerStore, SigningKeyStorage } from '@kramahq/engine';
import { MemoryOAuthStorage, MemoryRunnerStore, MemorySigningKeys } from '@kramahq/engine/testing';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SecretBox,
  openPglite,
  pgRunnerIdentity,
  type Db,
  type OpenedStore,
} from '../src/index.js';

const ORG_A = 'org_rA' satisfies OrgId;
const ORG_B = 'org_rB' satisfies OrgId;
const AT = '2026-12-16T10:00:00.000Z';
const LATER = '2026-12-16T12:00:00.000Z';

const runner = (id: string, org: OrgId, over: Partial<RunnerRecord> = {}): RunnerRecord => ({
  id,
  orgId: org,
  name: `machine ${id}`,
  kind: 'client',
  status: 'pending',
  attachedVia: 'browser',
  ownerId: 'usr_1',
  grantId: `grant_${id}`,
  createdAt: AT,
  pendingUntil: LATER,
  ...over,
});
const key = (thumb: string) => ({
  thumbprint: thumb,
  jwk: { kty: 'OKP', crv: 'Ed25519', x: thumb },
  alg: 'EdDSA' as const,
  addedAt: AT,
});
const token = (id: string, org: OrgId, digest: string, over = {}) => ({
  id,
  orgId: org,
  digest,
  createdBy: 'usr_admin',
  kind: 'client' as const,
  createdAt: AT,
  expiresAt: LATER,
  ...over,
});

interface Stores {
  runners: RunnerStore;
  oauth: OAuthStorage;
  keys: SigningKeyStorage;
}

function contract(make: () => Promise<Stores>) {
  it('keeps one organisation’s runners from another, by id and by list', async () => {
    const { runners } = await make();
    const a = runners.forOrg(ORG_A);
    const b = runners.forOrg(ORG_B);
    await a.put(runner('rnr_a1', ORG_A));
    await b.put(runner('rnr_b1', ORG_B));
    expect((await a.list()).map((r) => r.id)).toEqual(['rnr_a1']);
    expect(await a.get('rnr_b1')).toBeUndefined();
    await expect(b.put(runner('rnr_a1', ORG_B))).rejects.toThrow(/taken/);
    await expect(a.put(runner('rnr_x', ORG_B))).rejects.toThrow(/not of organisation/);
    expect(await b.revoke('rnr_a1', 'u', AT)).toBeUndefined();
    expect((await a.get('rnr_a1'))!.status).toBe('pending');
    // The authorization server finds a runner by id before it knows the organisation.
    expect((await runners.byId('rnr_b1'))!.orgId).toBe(ORG_B);
    expect(await runners.byId('rnr_nobody')).toBeUndefined();
  });

  it('activates a pending runner once, under its grant, and drops what only a pending one has', async () => {
    const { runners } = await make();
    const a = runners.forOrg(ORG_A);
    await a.put(runner('rnr_p', ORG_A));
    expect((await runners.pendingByGrant('grant_rnr_p'))!.id).toBe('rnr_p');
    expect(
      await a.activate('rnr_p', 'grant_other', { key: key('k1'), name: 'n', attachedAt: AT }),
    ).toBeUndefined();
    // Two registrations at once: one wins.
    const both = await Promise.all([
      a.activate('rnr_p', 'grant_rnr_p', { key: key('k1'), name: 'first', attachedAt: AT }),
      a.activate('rnr_p', 'grant_rnr_p', { key: key('k2'), name: 'second', attachedAt: AT }),
    ]);
    expect(both.filter(Boolean)).toHaveLength(1);
    const now = (await a.get('rnr_p'))!;
    expect(now).toMatchObject({ status: 'active', attachedAt: AT });
    expect(now.grantId).toBeUndefined();
    expect(now.pendingUntil).toBeUndefined();
    expect(await runners.pendingByGrant('grant_rnr_p')).toBeUndefined();
    expect(
      await a.activate('rnr_p', 'grant_rnr_p', { key: key('k3'), name: 'third', attachedAt: AT }),
    ).toBeUndefined();
  });

  it('replaces the key of an active runner only, and revokes for good', async () => {
    const { runners } = await make();
    const a = runners.forOrg(ORG_A);
    await a.put(runner('rnr_k', ORG_A));
    expect(await a.replaceKey('rnr_k', key('new'), LATER)).toBeUndefined(); // still pending
    await a.activate('rnr_k', 'grant_rnr_k', { key: key('old'), name: 'n', attachedAt: AT });
    expect((await a.replaceKey('rnr_k', key('new'), LATER))!.key!.thumbprint).toBe('new');
    expect((await a.get('rnr_k'))!.keyRotatedAt).toBe(LATER);
    const gone = (await a.revoke('rnr_k', 'usr_admin', LATER))!;
    expect(gone).toMatchObject({ status: 'revoked', revokedBy: 'usr_admin', revokedAt: LATER });
    expect(await a.replaceKey('rnr_k', key('again'), LATER)).toBeUndefined();
    // Revoking again keeps the first record of it.
    expect((await a.revoke('rnr_k', 'someone_else', '2027-01-01T00:00:00.000Z'))!.revokedBy).toBe(
      'usr_admin',
    );
  });

  it('spends an enrolment token exactly once, even when two runners try at the same moment', async () => {
    const { runners } = await make();
    const a = runners.forOrg(ORG_A);
    await a.putEnrolment(token('ret_1', ORG_A, 'digest-1'));
    const tries = await Promise.all(
      Array.from({ length: 8 }, (_, i) => runners.spendEnrolment('digest-1', AT, `rnr_try${i}`)),
    );
    expect(tries.filter(Boolean)).toHaveLength(1);
    const won = tries.find(Boolean)!;
    expect(won).toMatchObject({ id: 'ret_1', orgId: ORG_A, createdBy: 'usr_admin' });
    expect((await a.listEnrolments())[0]).toMatchObject({ usedAt: AT, runnerId: won.runnerId });
    expect(await runners.spendEnrolment('digest-1', AT, 'rnr_late')).toBeUndefined();
    expect(await runners.spendEnrolment('no-such-digest', AT, 'rnr_x')).toBeUndefined();
    // One that has run out is not spent, and stays unused.
    await a.putEnrolment(token('ret_2', ORG_A, 'digest-2'));
    expect(
      await runners.spendEnrolment('digest-2', '2026-12-16T13:00:00.000Z', 'rnr_y'),
    ).toBeUndefined();
    expect((await a.listEnrolments()).find((t) => t.id === 'ret_2')!.usedAt).toBeUndefined();
  });

  it('revokes an unused enrolment token so it is never spent, and leaves a used one or another organisation’s alone', async () => {
    const { runners } = await make();
    const a = runners.forOrg(ORG_A);
    await a.putEnrolment(token('ret_r1', ORG_A, 'digest-r1'));
    await a.putEnrolment(token('ret_r2', ORG_A, 'digest-r2'));
    expect(await runners.forOrg(ORG_B).revokeEnrolment('ret_r1', 'usr_b', AT)).toBeUndefined();
    expect(await a.revokeEnrolment('ret_nobody', 'usr_admin', AT)).toBeUndefined();
    const gone = (await a.revokeEnrolment('ret_r1', 'usr_admin', AT))!;
    expect(gone).toMatchObject({ id: 'ret_r1', revokedAt: AT, revokedBy: 'usr_admin' });
    expect(gone.usedAt).toBeUndefined();
    expect(await runners.spendEnrolment('digest-r1', AT, 'rnr_after')).toBeUndefined();
    // Revoking again keeps the first record of it.
    expect((await a.revokeEnrolment('ret_r1', 'someone_else', LATER))!.revokedBy).toBe('usr_admin');
    // A used token is not revoked: the runner it attached is what to revoke.
    await runners.spendEnrolment('digest-r2', AT, 'rnr_used');
    const used = (await a.revokeEnrolment('ret_r2', 'usr_admin', AT))!;
    expect(used.usedAt).toBe(AT);
    expect(used.revokedAt).toBeUndefined();
    const listed = await a.listEnrolments();
    expect(listed.find((t) => t.id === 'ret_r1')).toMatchObject({ revokedAt: AT });
    expect(listed.find((t) => t.id === 'ret_r2')!.revokedAt).toBeUndefined();
  });

  it('renames a runner that is not revoked, and keeps the latest time it was seen', async () => {
    const { runners } = await make();
    const a = runners.forOrg(ORG_A);
    await a.put(runner('rnr_n', ORG_A, { status: 'active' }));
    expect(await runners.forOrg(ORG_B).rename('rnr_n', 'theirs')).toBeUndefined();
    expect((await a.rename('rnr_n', 'Build box'))!.name).toBe('Build box');
    expect((await a.get('rnr_n'))!.name).toBe('Build box');
    await a.markSeen('rnr_n', LATER);
    await a.markSeen('rnr_n', AT); // older: changes nothing
    expect((await a.get('rnr_n'))!.lastSeenAt).toBe(LATER);
    await a.revoke('rnr_n', 'usr_admin', LATER);
    expect(await a.rename('rnr_n', 'Too late')).toBeUndefined();
    expect((await a.get('rnr_n'))!.name).toBe('Build box');
  });

  it('has enrolment off and the operator role for attaching until an administrator says otherwise', async () => {
    const { runners } = await make();
    const a = runners.forOrg(ORG_A);
    expect(await a.settings()).toMatchObject({ enrolmentEnabled: false, attachRole: 'operator' });
    await a.putSettings({
      enrolmentEnabled: true,
      attachRole: 'admin',
      updatedAt: AT,
      updatedBy: 'u',
    });
    expect(await a.settings()).toMatchObject({ enrolmentEnabled: true, attachRole: 'admin' });
    expect((await runners.forOrg(ORG_B).settings()).enrolmentEnabled).toBe(false);
  });

  it('stores artifacts the way the authorization server asks, and forgets them when they expire or their grant ends', async () => {
    const { oauth } = await make();
    const now = Date.now();
    await oauth.upsert({
      model: 'AuthorizationCode',
      id: 'c1',
      payload: { a: 1 },
      grantId: 'g1',
      expiresAt: now + 60_000,
    });
    await oauth.upsert({
      model: 'AccessToken',
      id: 't1',
      payload: { b: 2 },
      grantId: 'g1',
      expiresAt: now + 60_000,
    });
    await oauth.upsert({
      model: 'Interaction',
      id: 'i1',
      payload: { uid: 'u1' },
      uid: 'u1',
      expiresAt: now + 60_000,
    });
    await oauth.upsert({
      model: 'DeviceCode',
      id: 'd1',
      payload: { code: 1 },
      userCode: 'ABCD',
      expiresAt: now + 60_000,
    });
    await oauth.upsert({ model: 'Short', id: 's1', payload: {}, expiresAt: now + 1_000 });
    expect((await oauth.find('AuthorizationCode', 'c1', now))!.payload).toEqual({ a: 1 });
    expect(await oauth.find('AccessToken', 'c1', now)).toBeUndefined(); // the model is part of the name
    expect((await oauth.findByUid('Interaction', 'u1', now))!.id).toBe('i1');
    expect((await oauth.findByUserCode('DeviceCode', 'ABCD', now))!.id).toBe('d1');
    await oauth.consume('AuthorizationCode', 'c1', now);
    expect((await oauth.find('AuthorizationCode', 'c1', now))!.payload['consumed']).toBe(
      Math.floor(now / 1000),
    );
    expect(await oauth.find('Short', 's1', now + 2_000)).toBeUndefined(); // expired is gone
    expect(await oauth.sweep(now + 2_000)).toBeGreaterThanOrEqual(1);
    await oauth.revokeByGrantId('g1');
    expect(await oauth.find('AuthorizationCode', 'c1', now)).toBeUndefined();
    expect(await oauth.find('AccessToken', 't1', now)).toBeUndefined();
    expect(await oauth.find('Interaction', 'i1', now)).toBeDefined();
    await oauth.destroy('Interaction', 'i1');
    expect(await oauth.find('Interaction', 'i1', now)).toBeUndefined();
  });

  it('lets exactly one of many callers claim a replay mark, and again once it has run out', async () => {
    const { oauth } = await make();
    const now = Date.now();
    const tries = await Promise.all(
      Array.from({ length: 10 }, () => oauth.claimOnce('dpop:jkt:jti-1', now, 60_000)),
    );
    expect(tries.filter(Boolean)).toHaveLength(1);
    expect(await oauth.claimOnce('dpop:jkt:jti-1', now + 59_000, 60_000)).toBe(false);
    expect(await oauth.claimOnce('dpop:jkt:jti-1', now + 61_000, 60_000)).toBe(true);
    expect(await oauth.claimOnce('dpop:jkt:jti-2', now, 60_000)).toBe(true);
  });

  it('keeps signing keys in order, with their retirement', async () => {
    const { keys } = await make();
    await keys.add({
      kid: 'k1',
      alg: 'ES256',
      privateJwk: { kty: 'EC', d: 'secret-one' },
      createdAt: 1,
    });
    await keys.add({
      kid: 'k2',
      alg: 'ES256',
      privateJwk: { kty: 'EC', d: 'secret-two' },
      createdAt: 2,
    });
    await keys.retire('k1', 99);
    const all = await keys.list();
    expect(all.map((k) => [k.kid, k.retireAt])).toEqual([
      ['k1', 99],
      ['k2', undefined],
    ]);
    expect(all[1]!.privateJwk['d']).toBe('secret-two');
    await keys.remove('k1');
    expect((await keys.list()).map((k) => k.kid)).toEqual(['k2']);
  });
}

describe('the in-memory runner stores', () => {
  contract(async () => ({
    runners: new MemoryRunnerStore(),
    oauth: new MemoryOAuthStorage(),
    keys: new MemorySigningKeys(),
  }));
});

const slow = process.env.KRAMA_SLOW_TESTS === '1';
const box = new SecretBox(SecretBox.generateKey());
let shared: Promise<OpenedStore> | undefined;
const opened: OpenedStore[] = [];
afterAll(async () => {
  await Promise.all(opened.map((o) => o.close()));
});
const TABLES = [
  'runner_records',
  'runner_enrolments',
  'runner_settings',
  'oauth_artifacts',
  'oauth_signing_keys',
];
const onDb = async () => {
  shared ??= openPglite().then((o) => (opened.push(o), o));
  const o = await shared;
  await o.db.execute(sql.raw(`truncate ${TABLES.join(', ')} restart identity`));
  return { o, ...pgRunnerIdentity(o.db, o.rls, box) };
};

describe.skipIf(!slow)('the runner stores in the database', () => {
  contract(async () => {
    const s = await onDb();
    return { runners: s.runners, oauth: s.oauth, keys: s.signingKeys };
  });

  type Row = Record<string, unknown>;
  const rowsOf = (res: unknown) => (res as { rows: Row[] }).rows;
  const asApp = <T>(o: OpenedStore, settings: Record<string, string>, fn: (db: Db) => Promise<T>) =>
    o.db.transaction(async (tx) => {
      const db = tx as unknown as Db;
      if (o.rls.role) await db.execute(sql.raw(`set local role ${o.rls.role}`));
      for (const [k, v] of Object.entries(settings))
        await db.execute(sql`select set_config(${k}, ${v}, true)`);
      return fn(db);
    });
  const count = async (db: Db, t: string) =>
    Number(rowsOf(await db.execute(sql.raw(`select count(*)::int as n from ${t}`)))[0]!['n']);
  const all = (db: Db) =>
    Promise.all(TABLES.map(async (t) => [t, await count(db, t)] as const)).then(Object.fromEntries);

  const fill = async () => {
    const s = await onDb();
    const a = s.runners.forOrg(ORG_A);
    await a.put(runner('rnr_a1', ORG_A));
    await s.runners.forOrg(ORG_B).put(runner('rnr_b1', ORG_B));
    await a.putEnrolment(token('ret_1', ORG_A, 'digest-1'));
    await a.putSettings({ enrolmentEnabled: true, attachRole: 'operator' });
    await s.oauth.upsert({
      model: 'AccessToken',
      id: 't1',
      payload: { jti: 't1' },
      grantId: 'g1',
      uid: 'u1',
      userCode: 'UC',
    });
    await s.signingKeys.add({
      kid: 'k1',
      alg: 'ES256',
      privateJwk: { kty: 'EC', d: 'PRIVATE-KEY-MATERIAL' },
      createdAt: 1,
    });
    return s;
  };

  it('is under forced row-level security with one policy each, and a query that names nothing sees nothing', async () => {
    const s = await fill();
    const rows = rowsOf(
      await s.o.db.execute(sql`
        select c.relname as name, c.relrowsecurity as rls, c.relforcerowsecurity as force,
          (select count(*)::int from pg_policies p where p.tablename = c.relname) as policies
        from pg_class c where c.relkind = 'r' and c.relnamespace = current_schema()::regnamespace`),
    );
    const yes = (v: unknown) => v === true || v === 't';
    for (const t of TABLES) {
      const r = rows.find((x) => x['name'] === t);
      expect([t, yes(r?.['rls']), yes(r?.['force']), Number(r?.['policies'])]).toEqual([
        t,
        true,
        true,
        1,
      ]);
    }
    expect(Object.values(await asApp(s.o, {}, all)).every((n) => n === 0)).toBe(true);
    if (s.o.rls.role) expect(await count(s.o.db, 'runner_records')).toBe(2); // they are there; the policy hides them
  });

  it('shows an organisation its own runners, and a lookup only the one row it names', async () => {
    const s = await fill();
    expect(
      await asApp(s.o, { 'app.org_id': ORG_A }, async (db) => ({
        runners: await count(db, 'runner_records'),
        tokens: await count(db, 'runner_enrolments'),
        settings: await count(db, 'runner_settings'),
        artifacts: await count(db, 'oauth_artifacts'),
        keys: await count(db, 'oauth_signing_keys'),
      })),
    ).toEqual({ runners: 1, tokens: 1, settings: 1, artifacts: 0, keys: 0 });
    expect(
      await asApp(s.o, { 'app.runner_id': 'rnr_b1' }, (db) => count(db, 'runner_records')),
    ).toBe(1);
    expect(
      await asApp(s.o, { 'app.runner_grant': 'grant_rnr_a1' }, (db) => count(db, 'runner_records')),
    ).toBe(1);
    expect(
      await asApp(s.o, { 'app.enrol_digest': 'digest-1' }, (db) => count(db, 'runner_enrolments')),
    ).toBe(1);
    expect(
      await asApp(s.o, { 'app.enrol_digest': 'digest-1' }, (db) => count(db, 'runner_records')),
    ).toBe(0);
    expect(
      await asApp(s.o, { 'app.oauth_key': 'AccessToken:t1' }, (db) => count(db, 'oauth_artifacts')),
    ).toBe(1);
    expect(
      await asApp(s.o, { 'app.oauth_grant': 'g1' }, (db) => count(db, 'oauth_artifacts')),
    ).toBe(1);
    expect(await asApp(s.o, { 'app.oauth_uid': 'u1' }, (db) => count(db, 'oauth_artifacts'))).toBe(
      1,
    );
    expect(
      await asApp(s.o, { 'app.oauth_user_code': 'UC' }, (db) => count(db, 'oauth_artifacts')),
    ).toBe(1);
    expect(
      await asApp(s.o, { 'app.oauth_key': 'AccessToken:other' }, (db) =>
        count(db, 'oauth_artifacts'),
      ),
    ).toBe(0);
    expect(
      await asApp(s.o, { 'app.oauth_keys': 'all' }, (db) => count(db, 'oauth_signing_keys')),
    ).toBe(1);
    // Being able to see one row by its id is not being able to change it: the new row must be the organisation's own.
    await expect(
      asApp(s.o, { 'app.runner_id': 'rnr_b1' }, (db) =>
        db.execute(sql`update runner_records set status = 'active' where id = 'rnr_b1'`),
      ),
    ).rejects.toThrow();
    expect((await s.runners.byId('rnr_b1'))!.status).toBe('pending');
  });

  it('keeps no secret in the clear: artifacts and signing keys are sealed, and unreadable with another key', async () => {
    const s = await fill();
    const raw = JSON.stringify(rowsOf(await s.o.db.execute(sql`select * from oauth_artifacts`)));
    expect(raw).not.toContain('"jti":"t1"');
    const keys = JSON.stringify(
      rowsOf(await s.o.db.execute(sql`select * from oauth_signing_keys`)),
    );
    expect(keys).not.toContain('PRIVATE-KEY-MATERIAL');
    const other = pgRunnerIdentity(s.o.db, s.o.rls, new SecretBox(SecretBox.generateKey()));
    expect(await other.signingKeys.list()).toEqual([]);
    expect(await other.oauth.find('AccessToken', 't1', Date.now())).toBeUndefined();
    // The token digest is a digest, and a runner record holds a public key and nothing private.
    const records = JSON.stringify(rowsOf(await s.o.db.execute(sql`select * from runner_records`)));
    expect(records).not.toMatch(/"d":/);
  });
});
