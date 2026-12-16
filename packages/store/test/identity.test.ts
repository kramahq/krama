import type { OrgId } from '@kramahq/contract';
import {
  identityDirectoryContract,
  sampleConnection,
  sessionStorageContract,
  signInAttemptStorageContract,
} from '@kramahq/engine/testing';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  IDENTITY_LOOKUP_TABLES,
  MIGRATIONS,
  SecretBox,
  TENANT_TABLES,
  migrate,
  openOn,
  openPostgres,
  pgIdentity,
  schema,
  type Db,
  type OpenedStore,
  type PgIdentity,
} from '../src/index.js';
import { openFresh } from './fast-pglite.js';

const ORG_A = 'org_idA' satisfies OrgId;
const ORG_B = 'org_idB' satisfies OrgId;
const IDENTITY_TABLES = [
  'identity_connections',
  'identity_connection_domains',
  'identity_memberships',
  ...IDENTITY_LOOKUP_TABLES,
];

const open: OpenedStore[] = [];
afterAll(async () => {
  await Promise.all(open.map((o) => o.close().catch(() => undefined)));
});
const openPg: OpenedStore[] = [];
afterEach(async () => {
  await Promise.all(openPg.splice(0).map((o) => o.close().catch(() => undefined)));
});

const h = { describe, it, expect } as never;
const pgUrl = process.env.KRAMA_TEST_POSTGRES_URL;
const box = new SecretBox(SecretBox.generateKey());
/** Test values only: never a credential of any real provider. */
const SECRET = `test-secret-${Math.random().toString(36).slice(2)}`;
const ENV = { KRAMA_TEST_IDP_SECRET: 'from-the-environment' } as Record<string, string>;

interface Opened {
  o: OpenedStore;
  id: PgIdentity;
}

/** Slow tests (building an old schema) run only with KRAMA_SLOW_TESTS=1, as CI and releases do. */
const slow = process.env.KRAMA_SLOW_TESTS === '1';

/** One embedded database for the whole file, emptied before each test: opening and migrating one takes seconds. */
let shared: Promise<OpenedStore> | undefined;
const emptied = async (o: OpenedStore) => {
  await o.db.execute(sql.raw(`truncate ${IDENTITY_TABLES.join(', ')} restart identity`));
  return o;
};

const targets: [string, () => Promise<Opened>, boolean][] = [
  [
    'PGlite',
    async () => {
      shared ??= openFresh().then((o) => (open.push(o), o));
      const o = await emptied(await shared);
      return { o, id: identityOn(o) };
    },
    false,
  ],
  [
    'Postgres',
    async () => {
      const o = await openPostgres(pgUrl!);
      openPg.push(o);
      await emptied(o);
      return { o, id: identityOn(o) };
    },
    !pgUrl,
  ],
];

const identityOn = (o: OpenedStore) =>
  pgIdentity(o.db, o.rls, {
    box,
    resolveRef: (ref) => (ref.env ? ENV[ref.env] : undefined),
  });

type Row = Record<string, unknown>;
const rowsOf = (res: unknown) => (res as { rows: Row[] }).rows;

/** Runs `fn` as the application does, as the plain role, with exactly these settings and nothing else. */
const asApp = <T>(o: OpenedStore, settings: Record<string, string>, fn: (db: Db) => Promise<T>) =>
  o.db.transaction(async (tx) => {
    const db = tx as unknown as Db;
    if (o.rls.role) await db.execute(sql.raw(`set local role ${o.rls.role}`));
    for (const [k, v] of Object.entries(settings))
      await db.execute(sql`select set_config(${k}, ${v}, true)`);
    return fn(db);
  });
const select = async (db: Db, table: string, cols = '*') =>
  rowsOf(await db.execute(sql.raw(`select ${cols} from ${table}`)));
const counts = async (db: Db) => {
  const out: Record<string, number> = {};
  for (const t of IDENTITY_TABLES) out[t] = (await select(db, t)).length;
  return out;
};

/** Two organisations, each with a connection, a member and a session; and attempts. */
async function populate({ o, id }: Opened) {
  const d = id.directory;
  await d
    .connections(ORG_A)
    .put(sampleConnection('idp_ia', ORG_A, { clientSecret: SECRET, allowedDomains: ['a.test'] }));
  await d.connections(ORG_B).put(
    sampleConnection('idp_ib', ORG_B, {
      clientSecret: `${SECRET}-b`,
      allowedDomains: ['b.test', 'shared.test'],
    }),
  );
  await d
    .connections(ORG_A)
    .put(sampleConnection('idp_ishared', ORG_A, { allowedDomains: ['shared.test'] }));
  await d.connections(ORG_B).put(
    sampleConnection('idp_ifile', ORG_B, {
      source: 'config',
      credentialRef: { env: 'KRAMA_TEST_IDP_SECRET' },
      clientSecret: 'resolved-at-start',
      allowedDomains: ['file.test'],
    }),
  );
  for (const [user, org] of [
    ['usr_a', ORG_A],
    ['usr_b', ORG_B],
  ] as const) {
    await d.putUser({
      id: user,
      issuer: 'https://idp.example.test',
      subject: `sub-${user}`,
      name: user,
      email: `${user}@example.test`,
      createdAt: '2026-12-16T00:00:00.000Z',
    });
    await d.setMembership(user, org, ['viewer']);
    await id.sessions.create({
      key: `key-${user}`,
      userId: user,
      orgId: org,
      connectionId: (org === ORG_A ? 'idp_ia' : 'idp_ib') as never,
      idToken: `eyJ.token-of-${user}.sig`,
      createdAt: 0,
      expiresAt: 10_000,
      lastSeenAt: 0,
      idleMs: 5_000,
    });
  }
  await id.sessions.create({
    key: 'key-ended',
    userId: 'usr_b',
    orgId: ORG_B,
    connectionId: 'idp_ib' as never,
    createdAt: 0,
    expiresAt: 100,
    lastSeenAt: 0,
    idleMs: 5_000,
  });
  const attempt = {
    connectionId: 'idp_ia' as never,
    orgId: ORG_A,
    state: 'state-of-a',
    nonce: 'nonce-of-a',
    codeVerifier: 'verifier-of-a',
    returnTo: '/',
  };
  await id.attempts.put('att-live', { ...attempt, expiresAt: 10_000 }, 0, 100);
  await id.attempts.put('att-old', { ...attempt, expiresAt: 100 }, 0, 100);
  return o;
}

for (const [name, make, skip] of targets) {
  describe.skipIf(skip)(`${name}: identity`, () => {
    identityDirectoryContract(h, async () => (await make()).id.directory);
    sessionStorageContract(h, async () => (await make()).id.sessions);
    signInAttemptStorageContract(h, async () => (await make()).id.attempts);

    it('has forced row-level security with one policy on every identity table', async () => {
      const { o } = await make();
      const rows = rowsOf(
        await o.db.execute(sql`
          select c.relname as name, c.relrowsecurity as rls, c.relforcerowsecurity as force,
            (select count(*)::int from pg_policies p where p.tablename = c.relname) as policies
          from pg_class c where c.relkind = 'r' and c.relnamespace = current_schema()::regnamespace`),
      );
      const yes = (v: unknown) => v === true || v === 't';
      for (const t of IDENTITY_TABLES) {
        const r = rows.find((x) => x['name'] === t);
        expect([t, yes(r?.['rls']), yes(r?.['force']), Number(r?.['policies'])]).toEqual([
          t,
          true,
          true,
          1,
        ]);
      }
      for (const t of [
        'identity_connections',
        'identity_connection_domains',
        'identity_memberships',
      ])
        expect(TENANT_TABLES as readonly string[]).toContain(t);
    });

    describe('the lookups made before an organisation is known show only what they name', () => {
      it('nothing at all without a setting', async () => {
        const o = await populate(await make());
        const seen = await asApp(o, {}, counts);
        expect(Object.values(seen).every((n) => n === 0)).toBe(true);
        // The rows are there (PGlite connects as a superuser, which row-level security does not hold).
        if (o.rls.role) expect((await counts(o.db))['identity_connections']).toBe(4);
      });

      it('an organisation sees its own connections, domains and members, and no lookup rows', async () => {
        const o = await populate(await make());
        const seen = await asApp(o, { 'app.org_id': ORG_A }, async (db) => ({
          connections: (await select(db, 'identity_connections', 'id')).map((r) => r['id']).sort(),
          domains: (await select(db, 'identity_connection_domains', 'org_id')).map(
            (r) => r['org_id'],
          ),
          members: (await select(db, 'identity_memberships', 'user_id')).map((r) => r['user_id']),
          users: (await select(db, 'identity_users')).length,
          sessions: (await select(db, 'identity_sessions')).length,
          attempts: (await select(db, 'identity_sign_in_attempts')).length,
        }));
        expect(seen).toEqual({
          connections: ['idp_ia', 'idp_ishared'],
          domains: [ORG_A, ORG_A],
          members: ['usr_a'],
          users: 0,
          sessions: 0,
          attempts: 0,
        });
      });

      it('a domain lookup sees the pairs of that domain only, and no connection', async () => {
        const o = await populate(await make());
        const seen = await asApp(o, { 'app.identity_domain': 'shared.test' }, async (db) => ({
          domains: await select(db, 'identity_connection_domains', 'domain, org_id, connection_id'),
          rest: await counts(db),
        }));
        expect(
          seen.domains.map((r) => [r['domain'], r['org_id'], r['connection_id']]).sort(),
        ).toEqual([
          ['shared.test', ORG_A, 'idp_ishared'],
          ['shared.test', ORG_B, 'idp_ib'],
        ]);
        expect({ ...seen.rest, identity_connection_domains: 0 }).toEqual(
          Object.fromEntries(IDENTITY_TABLES.map((t) => [t, 0])),
        );
        // `*` answers whether any connection exists: it shows the pairs, never a connection or a credential.
        const any = await asApp(o, { 'app.identity_domain': '*' }, counts);
        expect(any['identity_connection_domains']).toBe(5);
        expect(any['identity_connections']).toBe(0);
        // And the directory's own lookup finds both organisations' connections for the shared domain.
        const { id } = { id: identityOn(o) };
        expect((await id.directory.connectionsForDomain('shared.test')).map((c) => c.id)).toEqual([
          'idp_ib',
          'idp_ishared',
        ]);
      });

      it('a person lookup sees that person and their memberships only', async () => {
        const o = await populate(await make());
        const byId = await asApp(o, { 'app.user_id': 'usr_a' }, async (db) => ({
          users: (await select(db, 'identity_users', 'id')).map((r) => r['id']),
          members: (await select(db, 'identity_memberships', 'org_id')).map((r) => r['org_id']),
          sessions: (await select(db, 'identity_sessions', 'user_id')).map((r) => r['user_id']),
          connections: (await select(db, 'identity_connections')).length,
          domains: (await select(db, 'identity_connection_domains')).length,
          attempts: (await select(db, 'identity_sign_in_attempts')).length,
        }));
        expect(byId).toEqual({
          users: ['usr_a'],
          members: [ORG_A],
          sessions: ['usr_a'],
          connections: 0,
          domains: 0,
          attempts: 0,
        });
        const bySubject = await asApp(
          o,
          { 'app.user_issuer': 'https://idp.example.test', 'app.user_subject': 'sub-usr_b' },
          async (db) => ({
            users: (await select(db, 'identity_users', 'id')).map((r) => r['id']),
            members: (await select(db, 'identity_memberships')).length,
          }),
        );
        expect(bySubject).toEqual({ users: ['usr_b'], members: 0 });
        // Issuer and subject must both match: one alone shows no one.
        const half = await asApp(o, { 'app.user_subject': 'sub-usr_b' }, (db) =>
          select(db, 'identity_users'),
        );
        expect(half).toHaveLength(0);
      });

      it('a session lookup sees that session only', async () => {
        const o = await populate(await make());
        const seen = await asApp(o, { 'app.session_key': 'key-usr_b' }, async (db) => ({
          sessions: (await select(db, 'identity_sessions', 'key')).map((r) => r['key']),
          rest: await counts(db),
        }));
        expect(seen.sessions).toEqual(['key-usr_b']);
        expect({ ...seen.rest, identity_sessions: 0 }).toEqual(
          Object.fromEntries(IDENTITY_TABLES.map((t) => [t, 0])),
        );
        const attempt = await asApp(o, { 'app.attempt_key': 'att-live' }, (db) =>
          select(db, 'identity_sign_in_attempts', 'key'),
        );
        expect(attempt.map((r) => r['key'])).toEqual(['att-live']);
      });

      it('a sweep sees only what has ended by its time', async () => {
        const o = await populate(await make());
        const seen = await asApp(o, { 'app.identity_sweep': '500' }, async (db) => ({
          sessions: (await select(db, 'identity_sessions', 'key')).map((r) => r['key']),
          attempts: (await select(db, 'identity_sign_in_attempts', 'key')).map((r) => r['key']),
          users: (await select(db, 'identity_users')).length,
        }));
        expect(seen).toEqual({ sessions: ['key-ended'], attempts: ['att-old'], users: 0 });
      });

      it('pruning the identity file sees only connections from the file, and cannot write', async () => {
        const o = await populate(await make());
        const seen = await asApp(o, { 'app.identity_config': 'prune' }, (db) =>
          select(db, 'identity_connections', 'id'),
        );
        expect(seen.map((r) => r['id'])).toEqual(['idp_ifile']);
        await expect(
          asApp(o, { 'app.identity_config': 'prune' }, (db) =>
            db.execute(sql`update identity_connections set enabled = false where id = 'idp_ifile'`),
          ),
        ).rejects.toThrow();
        const id = identityOn(o);
        expect(await id.directory.pruneConfigConnections(['idp_ifile'])).toEqual([]);
        expect(await id.directory.pruneConfigConnections([])).toEqual(['idp_ifile']);
        expect(await id.directory.connections(ORG_B).get('idp_ifile')).toBeUndefined();
        expect(await id.directory.connectionsForDomain('file.test')).toEqual([]);
        expect((await id.directory.connections(ORG_A).list()).map((c) => c.id)).toEqual([
          'idp_ia',
          'idp_ishared',
        ]);
      });

      it('refuses rows written for another organisation, person or session than the one set', async () => {
        const o = await populate(await make());
        const refused = (settings: Record<string, string>, statement: string) =>
          expect(asApp(o, settings, (db) => db.execute(sql.raw(statement)))).rejects.toThrow();
        await refused(
          { 'app.org_id': ORG_A },
          `insert into identity_memberships (org_id, user_id, roles) values ('${ORG_B}', 'usr_x', '["admin"]')`,
        );
        await refused(
          { 'app.identity_domain': 'evil.test' },
          `insert into identity_connection_domains (domain, org_id, connection_id) values ('evil.test', '${ORG_B}', 'idp_ib')`,
        );
        await refused(
          { 'app.user_id': 'usr_a' },
          `insert into identity_memberships (org_id, user_id, roles) values ('${ORG_B}', 'usr_a', '["admin"]')`,
        );
        await refused(
          { 'app.session_key': 'mine' },
          `insert into identity_sessions (key, user_id, org_id, connection_id, created_at, expires_at, last_seen_at, idle_ms) values ('theirs', 'usr_a', '${ORG_A}', 'idp_ia', 0, 1, 0, 1)`,
        );
        // A person lookup cannot rename someone else.
        const changed = await asApp(o, { 'app.user_id': 'usr_a' }, async (db) =>
          rowsOf(
            await db.execute(
              sql`update identity_users set name = 'x' where id = 'usr_b' returning id`,
            ),
          ),
        );
        expect(changed).toEqual([]);
        expect((await identityOn(o).directory.getUser('usr_b'))?.name).toBe('usr_b');
      });
    });

    it('stores credentials, ID tokens and attempts only encrypted or by reference', async () => {
      const o = await populate(await make());
      // What anyone with the database sees (a superuser, or a backup).
      const raw = async (table: string) =>
        JSON.stringify(rowsOf(await o.db.execute(sql.raw(`select * from ${table}`))));
      if (!o.rls.role) return; // a plain-role connection cannot read the raw rows, which is the point
      const connections = await raw('identity_connections');
      expect(connections).not.toContain(SECRET);
      expect(connections).not.toContain('resolved-at-start');
      expect(connections).toContain('KRAMA_TEST_IDP_SECRET'); // the reference, not the value
      expect(connections).not.toContain('from-the-environment');
      const sessions = await raw('identity_sessions');
      expect(sessions).not.toContain('token-of-usr_a');
      const attempts = await raw('identity_sign_in_attempts');
      for (const v of ['state-of-a', 'nonce-of-a', 'verifier-of-a'])
        expect(attempts).not.toContain(v);

      // Read back through the directory: sealed ones decrypted, referenced ones read through the reference.
      const id = identityOn(o);
      expect((await id.directory.connections(ORG_A).get('idp_ia'))?.clientSecret).toBe(SECRET);
      expect(await id.directory.connections(ORG_B).get('idp_ifile')).toMatchObject({
        clientSecret: 'from-the-environment',
        credentialRef: { env: 'KRAMA_TEST_IDP_SECRET' },
      });
      expect((await id.sessions.use('key-usr_a', 1))?.idToken).toBe('eyJ.token-of-usr_a.sig');

      // A sealed credential moved to another organisation's row does not decrypt there.
      await o.db.execute(
        sql`update identity_connections set credential_sealed = (select credential_sealed from identity_connections where id = 'idp_ia') where id = 'idp_ib'`,
      );
      expect((await id.directory.connections(ORG_B).get('idp_ib'))?.clientSecret).toBeUndefined();
      // Another key reads nothing either.
      const other = pgIdentity(o.db, o.rls, { box: new SecretBox(SecretBox.generateKey()) });
      expect(
        (await other.directory.connections(ORG_A).get('idp_ia'))?.clientSecret,
      ).toBeUndefined();
      expect((await other.sessions.use('key-usr_a', 2))?.idToken).toBeUndefined();
    });
  });
}

describe.skipIf(!slow)('migration to identity in the database', () => {
  it('adds the identity tables to a database of the previous schema, which keeps its data', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema }) as unknown as Db;
    expect(
      await migrate(
        db,
        MIGRATIONS.filter((m) => m.name < '0005'),
      ),
    ).toHaveLength(5);
    await db.execute(sql`
      insert into projects (org_id, id, version, name, data)
      values ('org_local', 'proj_old', 1, 'Old', '{"id":"proj_old","name":"Old"}'::jsonb)`);
    const o = await openOn(db, () => client.close());
    open.push(o);
    expect(o.applied).toEqual(MIGRATIONS.map((m) => m.name).filter((n) => n >= '0005'));
    expect((await o.store.local().projects.get('proj_old'))?.version).toBe(1);
    const id = identityOn(o);
    await id.directory.connections('org_local').put(sampleConnection('idp_m1', 'org_local'));
    expect(await id.directory.hasConnections()).toBe(true);
    expect((await id.directory.connectionsForDomain('example.test')).map((c) => c.id)).toEqual([
      'idp_m1',
    ]);
  });
});

describe('SecretBox', () => {
  it('opens what it sealed, for the same context only', () => {
    const b = new SecretBox(SecretBox.generateKey());
    const s = b.seal('value', 'ctx');
    expect(s).not.toContain('value');
    expect(s).not.toBe(b.seal('value', 'ctx')); // a fresh nonce each time
    expect(b.open(s, 'ctx')).toBe('value');
    expect(() => b.open(s, 'other')).toThrow();
    expect(() => new SecretBox(SecretBox.generateKey()).open(s, 'ctx')).toThrow(/another key/);
    const tampered = s.slice(0, -2) + (s.at(-2) === 'A' ? 'B' : 'A') + s.slice(-1);
    expect(() => b.open(tampered, 'ctx')).toThrow();
  });

  it('reads keys as base64 or base64url, 32 bytes only', () => {
    const k = SecretBox.generateKey();
    expect(SecretBox.parseKey(k.toString('base64')).equals(k)).toBe(true);
    expect(SecretBox.parseKey(k.toString('base64url')).equals(k)).toBe(true);
    expect(() => SecretBox.parseKey('c2hvcnQ=')).toThrow(/32 bytes/);
  });
});
