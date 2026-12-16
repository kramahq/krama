import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { RunnerKeyAlg } from '@kramahq/runner-protocol';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, type JWK } from 'jose';

/** A runner's device key. The private half stays on this machine and is never sent anywhere. */
export interface DeviceKey {
  alg: RunnerKeyAlg;
  privateJwk: JWK;
  publicJwk: JWK;
  /** RFC 7638 SHA-256 thumbprint, base64url: the key's identity. */
  thumbprint: string;
  /** ISO time it was made; rotation is decided by its age. */
  createdAt: string;
}

/** Generates a new key: Ed25519 (`EdDSA`) by default, or ECDSA P-256 (`ES256`) where Ed25519 is not available. */
export async function generateDeviceKey(
  alg: RunnerKeyAlg = 'EdDSA',
  now: () => Date = () => new Date(),
): Promise<DeviceKey> {
  const { privateKey, publicKey } = await generateKeyPair(alg, {
    extractable: true,
    ...(alg === 'EdDSA' ? { crv: 'Ed25519' } : {}),
  });
  const publicJwk = await exportJWK(publicKey);
  const privateJwk = await exportJWK(privateKey);
  const thumbprint = await calculateJwkThumbprint(publicJwk);
  // `kid` is the thumbprint: the same name everywhere the key is mentioned.
  return {
    alg,
    privateJwk: { ...privateJwk, alg, use: 'sig', kid: thumbprint },
    publicJwk: { ...publicJwk, alg, use: 'sig', kid: thumbprint },
    thumbprint,
    createdAt: now().toISOString(),
  };
}

/** Everything a runner holds once attached: its key, who it is, and where the server said to go. */
export interface RunnerIdentity {
  version: 1;
  /** The server's public URL: the issuer. */
  issuer: string;
  /** The runner's id (`rnr_...`): its OAuth `client_id`. */
  clientId: string;
  orgId: string;
  name: string;
  kind: 'client' | 'hosted';
  /** The runner connect endpoint: the audience to ask access tokens for. */
  resource: string;
  key: DeviceKey;
  attachedAt: string;
}

/**
 * Where the device key is kept. A file with owner-only permissions is the first implementation; the OS stores (macOS
 * Keychain, Windows DPAPI and Credential Manager, the Linux Secret Service) are the CLI's to add behind this same interface.
 */
export interface KeyStore {
  load(): Promise<RunnerIdentity | undefined>;
  /** Replaces what is held, all or nothing. */
  save(identity: RunnerIdentity): Promise<void>;
  /** Forgets the identity (the runner was revoked, or is being removed). */
  delete(): Promise<void>;
}

/** Keeps the identity in memory only: tests, and a runner that is attached afresh on every start. */
export class MemoryKeyStore implements KeyStore {
  private held: RunnerIdentity | undefined;
  async load() {
    return this.held && structuredClone(this.held);
  }
  async save(identity: RunnerIdentity) {
    this.held = structuredClone(identity);
  }
  async delete() {
    this.held = undefined;
  }
}

/**
 * One JSON file, readable by its owner only: the directory is made `0700` and the file `0600` (on Windows the file
 * lives under the user's profile, whose access list already excludes other users, and the mode bits do nothing). A
 * write goes to a new file that is then renamed over the old, so a crash never leaves half a key.
 */
export class FileKeyStore implements KeyStore {
  constructor(private readonly path: string) {}

  async load(): Promise<RunnerIdentity | undefined> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
    const v = JSON.parse(text) as RunnerIdentity;
    if (v.version !== 1 || !v.key?.privateJwk)
      throw new Error(`${this.path} is not a runner identity`);
    return v;
  }

  async save(identity: RunnerIdentity): Promise<void> {
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(tmp, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await chmod(tmp, 0o600).catch(() => undefined); // no-op on Windows
      await rename(tmp, this.path);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async delete(): Promise<void> {
    await rm(this.path, { force: true });
  }
}
