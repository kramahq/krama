/**
 * The identity key check and rotation (issue #90): a server whose key is not the one the database's secrets are sealed
 * with is refused, and a server given the old key as a previous one moves every sealed value to the new key in one go:
 * the identity key's own (provider credentials, sessions' ID tokens, sign-in attempts, the authorization server's
 * artifacts and signing keys) and each organisation's derived key (its secrets and Vault token).
 */
import { createHash } from 'node:crypto';
import type { OrgId } from '@kramahq/contract';
import { sampleConnection } from '@kramahq/engine/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  IDENTITY_LOOKUP_TABLES,
  IdentityKeyMismatch,
  PgOrgSecretStore,
  SecretBox,
  checkIdentityKey,
  pgIdentity,
  pgRunnerIdentity,
  type IdentityKeyRing,
  type OpenedStore,
} from '../src/index.js';
import { openFresh } from './fast-pglite.js';

const ORG = 'org_keyA' satisfies OrgId;
const NOW = 1_800_000_000_000;
const A = SecretBox.generateKey();
const B = SecretBox.generateKey();
const C = SecretBox.generateKey();

/** A key derived for an organisation, as the server derives its secret keys (any derivation does for the store). */
const derive = (key: Uint8Array, org: string) =>
  createHash('sha256').update(key).update(`org-secrets:${org}`).digest();
const ring = (key: Uint8Array, previous: Uint8Array[] = []): IdentityKeyRing => ({
  box: new SecretBox(key, previous),
  orgBox: (org) =>
    new SecretBox(
      derive(key, org),
      previous.map((p) => derive(p, org)),
    ),
});

let o: OpenedStore;
afterAll(() => o?.close());
beforeEach(async () => {
  o = await openFresh();
  await o.db.execute(
    sql.raw(`truncate ${[...IDENTITY_LOOKUP_TABLES, 'deployment_settings'].join(', ')}`),
  );
  await o.store.organizations.add({ id: ORG, name: 'Key test', createdAt: '2026-12-19T00:00:00Z' });
});

/** One of every value sealed under the identity key or an organisation's key, sealed with `key`. */
async function seed(key: Uint8Array) {
  const r = ring(key);
  const id = pgIdentity(o.db, o.rls, { box: r.box });
  const runner = pgRunnerIdentity(o.db, o.rls, r.box);
  await id.directory
    .connections(ORG)
    .put(sampleConnection('idp_key1', ORG, { clientSecret: 'provider-secret-1' }));
  await id.sessions.create({
    key: 'sess_1',
    userId: 'u_1',
    orgId: ORG,
    connectionId: 'idp_key1' as never,
    idToken: 'id-token-1',
    createdAt: NOW,
    expiresAt: NOW + 3_600_000,
    lastSeenAt: NOW,
    idleMs: 3_600_000,
  });
  await id.attempts.put(
    'att_1',
    {
      connectionId: 'idp_key1' as never,
      orgId: ORG,
      state: 's',
      nonce: 'n',
      codeVerifier: 'verifier-1',
      returnTo: '/',
      expiresAt: NOW + 600_000,
    } as never,
    NOW,
    10,
  );
  await runner.oauth.upsert({ model: 'Grant', id: 'g1', payload: { refresh: 'refresh-1' } });
  await runner.signingKeys.add({
    kid: 'kid1',
    alg: 'ES256',
    privateJwk: { kid: 'kid1', d: 'private-1' },
    createdAt: NOW,
  });
  const secrets = new PgOrgSecretStore(o.db, o.rls, r.orgBox).forOrg(ORG);
  await secrets.create(
    {
      orgId: ORG,
      name: 'API_KEY',
      key: 'API_KEY',
      kind: 'apiKey',
      description: '',
      location: 'internal',
      createdBy: 'u_1',
      createdAt: '2026-12-19T00:00:00Z',
      updatedBy: 'u_1',
      updatedAt: '2026-12-19T00:00:00Z',
    },
    'secret-value-1',
  );
  await secrets.putSettings({ backend: 'internal' }, 'vault-token-1');
}

/** Everything `seed` wrote, read back with `key` and no previous key. */
async function readAll(key: Uint8Array) {
  const r = ring(key);
  const id = pgIdentity(o.db, o.rls, { box: r.box });
  const runner = pgRunnerIdentity(o.db, o.rls, r.box);
  const secrets = new PgOrgSecretStore(o.db, o.rls, r.orgBox).forOrg(ORG);
  return {
    credential: (await id.directory.connections(ORG).get('idp_key1'))?.clientSecret,
    idToken: (await id.sessions.use('sess_1', NOW + 1))?.idToken,
    grant: (await runner.oauth.find('Grant', 'g1', NOW))?.payload['refresh'],
    signingKeys: (await runner.signingKeys.list()).map((k) => k.privateJwk['d']),
    secret: (await secrets.open('API_KEY'))?.value,
    token: await secrets.openToken(),
    attempt: (await id.attempts.take('att_1', NOW + 1))?.codeVerifier,
  };
}

const EVERYTHING = {
  credential: 'provider-secret-1',
  idToken: 'id-token-1',
  grant: 'refresh-1',
  signingKeys: ['private-1'],
  secret: 'secret-value-1',
  token: 'vault-token-1',
  attempt: 'verifier-1',
};

describe('the identity key check', () => {
  it('records the key on a new database, then knows it, and refuses another key', async () => {
    const first = await checkIdentityKey(o.db, o.rls, ring(A));
    expect(first).toMatchObject({ state: 'recorded', keyId: new SecretBox(A).keyId });
    expect((await checkIdentityKey(o.db, o.rls, ring(A))).state).toBe('matched');
    const e = await checkIdentityKey(o.db, o.rls, ring(B)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(IdentityKeyMismatch);
    expect(e).toMatchObject({
      databaseKeyId: new SecretBox(A).keyId,
      givenKeyId: new SecretBox(B).keyId,
    });
    // Nothing was changed by the refused server.
    expect((await checkIdentityKey(o.db, o.rls, ring(A))).state).toBe('matched');
  });

  it('refuses a key that opens none of the secrets a database from before the check holds', async () => {
    await seed(A); // written before any check record existed
    await expect(checkIdentityKey(o.db, o.rls, ring(B))).rejects.toBeInstanceOf(
      IdentityKeyMismatch,
    );
    expect((await checkIdentityKey(o.db, o.rls, ring(A))).state).toBe('recorded');
  });

  it('rotates to a new key given the old one as previous: every sealed value moves, in one go', async () => {
    await checkIdentityKey(o.db, o.rls, ring(A));
    await seed(A);
    const r = await checkIdentityKey(o.db, o.rls, ring(B, [A]));
    expect(r).toMatchObject({
      state: 'rotated',
      from: new SecretBox(A).keyId,
      keyId: new SecretBox(B).keyId,
      unreadable: {},
    });
    expect(r.resealed).toEqual({
      identity_sessions: 1,
      identity_sign_in_attempts: 1,
      oauth_artifacts: 1,
      oauth_signing_keys: 1,
      identity_connections: 1,
      org_secrets: 1,
      org_secret_settings: 1,
    });
    // The new key alone reads everything; the old one no longer starts a server.
    expect(await readAll(B)).toEqual(EVERYTHING);
    await expect(checkIdentityKey(o.db, o.rls, ring(A))).rejects.toBeInstanceOf(
      IdentityKeyMismatch,
    );
    expect((await checkIdentityKey(o.db, o.rls, ring(B))).state).toBe('matched');
  });

  it('moves what a replica still on the old key wrote after the rotation, while the old key is named', async () => {
    await checkIdentityKey(o.db, o.rls, ring(A));
    await checkIdentityKey(o.db, o.rls, ring(B, [A]));
    await seed(A); // an old replica, not restarted yet
    const r = await checkIdentityKey(o.db, o.rls, ring(B, [A]));
    expect(r.state).toBe('matched');
    expect(Object.values(r.resealed).reduce((a, b) => a + b, 0)).toBe(7);
    expect(await readAll(B)).toEqual(EVERYTHING);
  });

  it('counts and leaves alone what no key given can open', async () => {
    await checkIdentityKey(o.db, o.rls, ring(A));
    await seed(C); // a third key, given to no server
    const r = await checkIdentityKey(o.db, o.rls, ring(B, [A]));
    expect(r.state).toBe('rotated');
    expect(r.resealed).toEqual({});
    expect(r.unreadable).toMatchObject({ identity_sessions: 1, org_secrets: 1 });
  });
});

describe('a box with previous keys', () => {
  it('opens what they sealed and seals with the current key only', () => {
    const old = new SecretBox(A);
    const sealed = old.seal('v', 'ctx');
    const box = new SecretBox(B, [A]);
    expect(box.open(sealed, 'ctx')).toBe('v');
    expect(SecretBox.keyIdOf(box.seal('v', 'ctx'))).toBe(box.keyId);
    expect(SecretBox.keyIdOf(sealed)).toBe(old.keyId);
    expect(box.previousKeyIds).toEqual([old.keyId]);
    expect(() => new SecretBox(B).open(sealed, 'ctx')).toThrow(/another key/);
    expect(SecretBox.keyIdOf('not sealed')).toBeUndefined();
  });
});
