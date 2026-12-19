import type { OrgId } from '@kramahq/contract';
import { and, eq, isNotNull, ne, sql } from 'drizzle-orm';
import type { Db } from './db.js';
import { secretContext, tokenContext } from './org-secrets.js';
import {
  deploymentSettings,
  identityConnections,
  identitySessions,
  identitySignInAttempts,
  oauthArtifacts,
  oauthSigningKeys,
  orgSecretSettings,
  orgSecrets,
  organizations,
} from './schema.js';
import { setScope, type RlsAccess } from './scope.js';
import { SecretBox } from './secret-box.js';

/**
 * The deployment's identity key (issue #90): which key the database's secrets are sealed with, checked when a server
 * starts, and rotation from an old key to a new one.
 *
 * The database keeps a check record in `deployment_settings` under `identity-key-check`: the fingerprint of the key and a
 * short value sealed with it. A server whose key is not that key, and does not name it as a previous key, is refused
 * at start (`IdentityKeyMismatch`) instead of starting and failing to read every secret another replica wrote. A server
 * that names it as a previous key rotates: every value sealed under the identity key, or under a key derived from it for
 * an organisation, is opened and sealed again with the new key, and the record moves to the new key, all in one
 * transaction. Values that no key given can open are left as they are and counted.
 */

const CHECK_KEY = 'identity-key-check';
const CHECK_CONTEXT = 'deployment_settings/identity-key-check';
const CHECK_TEXT = 'krama-identity-key';

/** The keys a server holds: the box seals with the current key and also opens with the previous ones. */
export interface IdentityKeyRing {
  box: SecretBox;
  /** The box for one organisation's secrets: keys derived for it from the current and the previous identity keys. */
  orgBox(orgId: OrgId): SecretBox;
}

export interface IdentityKeyCheck {
  /** `recorded`: the database named no key yet; `matched`: the same key; `rotated`: moved from a previous key. */
  state: 'recorded' | 'matched' | 'rotated';
  /** The fingerprint of the current key. */
  keyId: string;
  /** The fingerprint the database named before a rotation. */
  from?: string;
  /** Values sealed again with the current key, by table. */
  resealed: Record<string, number>;
  /** Values that no key given could open, by table: left as they are. */
  unreadable: Record<string, number>;
}

/** The database's secrets are sealed with a key this server was not given. */
export class IdentityKeyMismatch extends Error {
  constructor(
    /** The fingerprint the database names. */
    readonly databaseKeyId: string,
    /** The fingerprint of the key this server holds. */
    readonly givenKeyId: string,
  ) {
    super(
      `The database's identity secrets are sealed with key ${databaseKeyId}, but this server holds key ${givenKeyId}`,
    );
    this.name = 'IdentityKeyMismatch';
  }
}

interface Check {
  keyId: string;
  check: string;
}

/**
 * Checks the server's identity key against the database, rotating when the database names one of the previous keys.
 * Runs under an advisory lock, so replicas starting at once agree on one record.
 */
export async function checkIdentityKey(
  db: Db,
  access: RlsAccess,
  ring: IdentityKeyRing,
): Promise<IdentityKeyCheck> {
  const { box } = ring;
  return db.transaction(async (t) => {
    const tx = t as unknown as Db;
    await tx.execute(sql`select pg_advisory_xact_lock(727276)`);
    const [row] = await tx
      .select({ value: deploymentSettings.value })
      .from(deploymentSettings)
      .where(eq(deploymentSettings.key, CHECK_KEY));
    const held = row?.value as Check | undefined;
    const previous = new Set(box.previousKeyIds);
    const write = () => {
      const value: Check = { keyId: box.keyId, check: box.seal(CHECK_TEXT, CHECK_CONTEXT) };
      const updatedAt = new Date().toISOString();
      return tx
        .insert(deploymentSettings)
        .values({ key: CHECK_KEY, value, updatedAt })
        .onConflictDoUpdate({ target: deploymentSettings.key, set: { value, updatedAt } });
    };

    if (held && held.keyId !== box.keyId && !previous.has(held.keyId))
      throw new IdentityKeyMismatch(held.keyId, box.keyId);
    if (held && held.keyId === box.keyId) {
      // The record is the one this key wrote: anything else would be a damaged record, not another key.
      box.open(held.check, CHECK_CONTEXT);
      // With previous keys named, values a not-yet-restarted replica sealed with an old key are moved too.
      const r = previous.size ? await reseal(tx, access, ring) : { resealed: {}, unreadable: {} };
      return { state: 'matched', keyId: box.keyId, ...r };
    }
    if (!held) {
      // No record yet (a new database, or one from before this check): judge by what is sealed in it. Values exist and
      // none is under a key this server holds: it is the wrong key.
      const inUse = await sealedKeyIds(tx, access);
      const known = [...inUse.keys()].filter((id) => id === box.keyId || previous.has(id));
      if (inUse.size && !known.length) {
        const [most] = [...inUse.entries()].sort((a, b) => b[1] - a[1]);
        throw new IdentityKeyMismatch(most![0], box.keyId);
      }
    }
    const r = await reseal(tx, access, ring);
    await write();
    return held
      ? { state: 'rotated', keyId: box.keyId, from: held.keyId, ...r }
      : { state: 'recorded', keyId: box.keyId, ...r };
  });
}

/** The fingerprints the values sealed under the identity key name, with how many each. Organisation secrets aside. */
async function sealedKeyIds(tx: Db, access: RlsAccess): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const add = (rows: { id: string | null; n: number }[]) => {
    for (const r of rows) if (r.id) out.set(r.id, (out.get(r.id) ?? 0) + Number(r.n));
  };
  const count = sql<number>`count(*)::int`;
  const idOf = (col: unknown) => sql<string>`split_part(${col}, '.', 2)`;
  await setScope(tx, access, { 'app.key_rotation': 'all', 'app.oauth_keys': 'all' });
  const s = identitySessions;
  add(
    await tx
      .select({ id: idOf(s.idTokenSealed), n: count })
      .from(s)
      .where(isNotNull(s.idTokenSealed))
      .groupBy(idOf(s.idTokenSealed)),
  );
  const a = identitySignInAttempts;
  add(
    await tx
      .select({ id: idOf(a.sealed), n: count })
      .from(a)
      .groupBy(idOf(a.sealed)),
  );
  const o = oauthArtifacts;
  add(
    await tx
      .select({ id: idOf(o.sealed), n: count })
      .from(o)
      .where(ne(o.sealed, ''))
      .groupBy(idOf(o.sealed)),
  );
  const k = oauthSigningKeys;
  add(
    await tx
      .select({ id: idOf(k.sealed), n: count })
      .from(k)
      .groupBy(idOf(k.sealed)),
  );
  const c = identityConnections;
  for (const org of await orgIds(tx)) {
    await setScope(tx, access, { 'app.org_id': org });
    add(
      await tx
        .select({ id: idOf(c.credentialSealed), n: count })
        .from(c)
        .where(and(eq(c.orgId, org), isNotNull(c.credentialSealed)))
        .groupBy(idOf(c.credentialSealed)),
    );
  }
  return out;
}

const orgIds = async (tx: Db): Promise<OrgId[]> =>
  (await tx.select({ id: organizations.id }).from(organizations)).map((r) => r.id as OrgId);

/**
 * Seals again with the current key every value sealed under a previous one: the identity key's (sessions' ID tokens,
 * sign-in attempts, the authorization server's artifacts and signing keys, provider credentials) and each organisation's
 * derived key (its secrets and its Vault token). A value under the current key is left alone.
 */
async function reseal(
  tx: Db,
  access: RlsAccess,
  ring: IdentityKeyRing,
): Promise<Pick<IdentityKeyCheck, 'resealed' | 'unreadable'>> {
  const resealed: Record<string, number> = {};
  const unreadable: Record<string, number> = {};
  /** The new sealed form of a value, or `undefined` when it is already current or cannot be opened. */
  const again = (
    table: string,
    box: SecretBox,
    sealed: string | null,
    context: string,
  ): string | undefined => {
    if (!sealed || SecretBox.keyIdOf(sealed) === box.keyId) return undefined;
    try {
      const plain = box.open(sealed, context);
      resealed[table] = (resealed[table] ?? 0) + 1;
      return box.seal(plain, context);
    } catch {
      unreadable[table] = (unreadable[table] ?? 0) + 1;
      return undefined;
    }
  };

  await setScope(tx, access, { 'app.key_rotation': 'all', 'app.oauth_keys': 'all' });
  const { box } = ring;
  const s = identitySessions;
  for (const r of await tx
    .select({ key: s.key, sealed: s.idTokenSealed })
    .from(s)
    .where(isNotNull(s.idTokenSealed))) {
    const next = again('identity_sessions', box, r.sealed, `identity_sessions/${r.key}`);
    if (next) await tx.update(s).set({ idTokenSealed: next }).where(eq(s.key, r.key));
  }
  const a = identitySignInAttempts;
  for (const r of await tx.select({ key: a.key, sealed: a.sealed }).from(a)) {
    const next = again(
      'identity_sign_in_attempts',
      box,
      r.sealed,
      `identity_sign_in_attempts/${r.key}`,
    );
    if (next) await tx.update(a).set({ sealed: next }).where(eq(a.key, r.key));
  }
  const o = oauthArtifacts;
  for (const r of await tx.select({ id: o.id, sealed: o.sealed }).from(o).where(ne(o.sealed, ''))) {
    const next = again('oauth_artifacts', box, r.sealed, `oauth_artifacts/${r.id}`);
    if (next) await tx.update(o).set({ sealed: next }).where(eq(o.id, r.id));
  }
  const k = oauthSigningKeys;
  for (const r of await tx.select({ kid: k.kid, sealed: k.sealed }).from(k)) {
    const next = again('oauth_signing_keys', box, r.sealed, `oauth_signing_keys/${r.kid}`);
    if (next) await tx.update(k).set({ sealed: next }).where(eq(k.kid, r.kid));
  }

  const c = identityConnections;
  const sec = orgSecrets;
  const set = orgSecretSettings;
  for (const org of await orgIds(tx)) {
    await setScope(tx, access, { 'app.org_id': org });
    for (const r of await tx
      .select({ id: c.id, data: c.data, sealed: c.credentialSealed })
      .from(c)
      .where(and(eq(c.orgId, org), isNotNull(c.credentialSealed)))) {
      const method = (r.data as { clientAuth?: string }).clientAuth ?? '';
      const next = again(
        'identity_connections',
        box,
        r.sealed,
        `identity_connections/${org}/${r.id}/${method}`,
      );
      if (next)
        await tx
          .update(c)
          .set({ credentialSealed: next })
          .where(and(eq(c.orgId, org), eq(c.id, r.id)));
    }
    const orgBox = ring.orgBox(org);
    for (const r of await tx
      .select({ key: sec.key, sealed: sec.sealed })
      .from(sec)
      .where(and(eq(sec.orgId, org), isNotNull(sec.sealed)))) {
      const next = again('org_secrets', orgBox, r.sealed, secretContext(org, r.key));
      if (next)
        await tx
          .update(sec)
          .set({ sealed: next })
          .where(and(eq(sec.orgId, org), eq(sec.key, r.key)));
    }
    const [tokenRow] = await tx
      .select({ sealed: set.sealedToken })
      .from(set)
      .where(eq(set.orgId, org));
    const token = again('org_secret_settings', orgBox, tokenRow?.sealed ?? null, tokenContext(org));
    if (token) await tx.update(set).set({ sealedToken: token }).where(eq(set.orgId, org));
  }
  return { resealed, unreadable };
}
