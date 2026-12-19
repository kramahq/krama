import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CredentialRef, StoredConnection } from '@kramahq/engine';
import type { OrgId } from '@kramahq/contract';
import {
  IdentityKeyMismatch,
  SecretBox,
  checkIdentityKey,
  pgIdentity,
  type IdentityKeyCheck,
  type IdentityKeyRing,
  pgRunnerIdentity,
  type OpenedStore,
  type PgIdentity,
  type PgRunnerIdentity,
} from '@kramahq/store';
import { deriveKey } from '../runner-auth/keys.js';

/** Where the key that encrypts identity secrets came from. */
export type IdentityKeySource = 'environment' | 'file';

/**
 * The key that encrypts what identity keeps secret in the database (provider credentials, ID tokens, sign-in attempts):
 * the one given (`KRAMA_IDENTITY_KEY`), else `<home>/identity.key`, created on first start and readable by its owner
 * only. Every replica of a server that shares one database must be given the same key.
 */
export function identityKey(
  home: string,
  given?: Uint8Array,
): { key: Uint8Array; source: IdentityKeySource } {
  if (given) return { key: given, source: 'environment' };
  const path = join(home, 'identity.key');
  try {
    writeFileSync(path, `${SecretBox.generateKey().toString('base64url')}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  return { key: SecretBox.parseKey(readFileSync(path, 'utf8')), source: 'file' };
}

const refKey = (ref: CredentialRef) =>
  JSON.stringify(ref.env ? { env: ref.env } : { file: ref.file });

/**
 * The credentials of the identity file's connections, by reference: the values this process read at start (from the
 * environment or a key file). The database keeps only the references.
 */
export class ConfigCredentials {
  private readonly values = new Map<string, string>();

  /** Learns the credentials of the identity file's connections, as read at start. */
  add(connections: readonly StoredConnection[]): void {
    for (const c of connections) {
      if (!c.credentialRef) continue;
      const value =
        c.clientAuth === 'client_secret_basic'
          ? c.clientSecret
          : c.privateKeyJwk && JSON.stringify(c.privateKeyJwk);
      if (value) this.values.set(refKey(c.credentialRef), value);
    }
  }

  resolve = (ref: CredentialRef): string | undefined => this.values.get(refKey(ref));
}

export interface IdentityStorage extends PgIdentity, PgRunnerIdentity {
  keySource: IdentityKeySource;
  /**
   * The identity key's box (it seals with the identity key and also opens with the previous ones) and each
   * organisation's secret box, for the key check and rotation at start (issue #90).
   */
  keyRing: IdentityKeyRing;
  /** The box an organisation's secrets are sealed in: a key derived for it from the identity key (ADR-0036). */
  orgSecretBox(orgId: OrgId): SecretBox;
  /** What the database's references to identity-file credentials resolve to in this process. */
  credentials: ConfigCredentials;
  /** A key for one purpose, derived from the identity key (HKDF-SHA256), so that no secret serves two jobs. */
  deriveKey(purpose: string): Buffer;
}

/** Identity on the server's database: people, connections, sessions and sign-in attempts. */
export function openIdentity(
  db: OpenedStore,
  o: { home: string; key?: Uint8Array | undefined; previous?: readonly Uint8Array[] | undefined },
): IdentityStorage {
  const { key, source } = identityKey(o.home, o.key);
  const previous = o.previous ?? [];
  const credentials = new ConfigCredentials();
  const box = new SecretBox(key, previous);
  const orgBoxes = new Map<OrgId, SecretBox>();
  const orgSecretBox = (orgId: OrgId): SecretBox => {
    let b = orgBoxes.get(orgId);
    if (!b) {
      const purpose = `org-secrets:${orgId}`;
      b = new SecretBox(
        deriveKey(key, purpose),
        previous.map((p) => deriveKey(p, purpose)),
      );
      orgBoxes.set(orgId, b);
    }
    return b;
  };
  return {
    ...pgIdentity(db.db, db.rls, { box, resolveRef: credentials.resolve }),
    ...pgRunnerIdentity(db.db, db.rls, box),
    deriveKey: (purpose) => deriveKey(key, purpose),
    keySource: source,
    keyRing: { box, orgBox: orgSecretBox },
    orgSecretBox,
    credentials,
  };
}

/**
 * A server's identity key is not the one the database's secrets are sealed with (issue #90). Every replica sharing a
 * database must be given the same `KRAMA_IDENTITY_KEY`; a new key is introduced with the old one in
 * `KRAMA_IDENTITY_KEY_PREVIOUS`.
 */
export class IdentityKeyError extends Error {
  constructor(cause: IdentityKeyMismatch, source: IdentityKeySource, home: string) {
    super(
      `${cause.message} (${source === 'environment' ? 'KRAMA_IDENTITY_KEY' : `${join(home, 'identity.key')}`}). ` +
        'Every server that shares a database needs the same key: set KRAMA_IDENTITY_KEY on each to the one the database ' +
        'was sealed with. To change keys, start with the new key in KRAMA_IDENTITY_KEY and the old one in ' +
        'KRAMA_IDENTITY_KEY_PREVIOUS (docs/identity-key.md).',
      { cause },
    );
    this.name = 'IdentityKeyError';
  }
}

/** Checks the identity key against the database, rotating from a previous key; see `checkIdentityKey`. */
export async function checkKey(
  db: OpenedStore,
  storage: IdentityStorage,
  home: string,
): Promise<IdentityKeyCheck> {
  try {
    return await checkIdentityKey(db.db, db.rls, storage.keyRing);
  } catch (e) {
    if (e instanceof IdentityKeyMismatch) throw new IdentityKeyError(e, storage.keySource, home);
    throw e;
  }
}

const comparable = (c: StoredConnection) => {
  const { createdAt, updatedAt, clientSecret, privateKeyJwk, ...rest } = c;
  void [createdAt, updatedAt, clientSecret, privateKeyJwk];
  return JSON.stringify(rest, Object.keys(rest).sort());
};

/**
 * Brings the database in line with the server's identity file at start: its connections are written (credentials as
 * references only), and connections from the file that it no longer names are removed, in whatever organisation. A
 * connection that has not changed is left alone, so its `updatedAt` stays. Every replica sharing a database should be
 * started with the same identity file.
 */
export async function syncIdentityFile(
  storage: IdentityStorage,
  connections: readonly StoredConnection[],
): Promise<void> {
  storage.credentials.add(connections);
  await storage.directory.pruneConfigConnections(connections.map((c) => c.id));
  for (const c of connections) {
    const repo = storage.directory.connections(c.orgId);
    const held = await repo.get(c.id);
    if (held && held.source === 'config' && comparable(held) === comparable(c)) continue;
    await repo.put({ ...c, createdAt: held?.createdAt ?? c.createdAt });
  }
}
