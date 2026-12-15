import { hkdfSync } from 'node:crypto';

/** A purpose-bound key from the identity key (HKDF-SHA256, RFC 5869), so one secret never serves two jobs. */
export function deriveKey(identityKey: Uint8Array, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', identityKey, Buffer.alloc(0), `krama:${purpose}`, 32));
}
