import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const VERSION = 'k1';

/**
 * Encrypts small secrets for storage (AES-256-GCM, a fresh 96-bit nonce each time). Each value is bound to a context
 * (the table, organisation and row it belongs to) as additional authenticated data, so a value copied into another row
 * or organisation does not decrypt. The key never leaves the process; the stored form names only a short fingerprint of
 * it, so a wrong key is told apart from damaged data.
 */
export class SecretBox {
  /** The key's fingerprint: the first 8 bytes of its SHA-256, in hex. Not secret. */
  readonly keyId: string;
  private readonly key: Buffer;
  /** Keys this box still opens with but never seals with: the ones a rotation replaced (issue #90). */
  private readonly older = new Map<string, Buffer>();

  constructor(key: Uint8Array, previous: readonly Uint8Array[] = []) {
    if (key.byteLength !== 32) throw new Error('The encryption key must be 32 bytes');
    this.key = Buffer.from(key);
    this.keyId = SecretBox.fingerprint(this.key);
    for (const p of previous) {
      if (p.byteLength !== 32) throw new Error('The encryption key must be 32 bytes');
      const id = SecretBox.fingerprint(p);
      if (id !== this.keyId) this.older.set(id, Buffer.from(p));
    }
  }

  /** A key's fingerprint, as sealed values name it. */
  static fingerprint(key: Uint8Array): string {
    return createHash('sha256').update(key).digest('hex').slice(0, 16);
  }

  /** The fingerprints of the keys this box opens with but no longer seals with. */
  get previousKeyIds(): string[] {
    return [...this.older.keys()];
  }

  /** The fingerprint a sealed value names, or `undefined` for anything that is not one. */
  static keyIdOf(sealed: string): string | undefined {
    const parts = sealed.split('.');
    return parts.length === 5 && parts[0] === VERSION ? parts[1] : undefined;
  }

  /** A new random 32-byte key. */
  static generateKey(): Buffer {
    return randomBytes(32);
  }

  /** Reads a key written as base64 or base64url (32 bytes). Throws without echoing the text. */
  static parseKey(text: string): Buffer {
    const key = Buffer.from(text.trim().replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (key.byteLength !== 32) throw new Error('The encryption key must be 32 bytes, as base64');
    return key;
  }

  seal(plain: string, context: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(Buffer.from(context, 'utf8'));
    const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    const tag = c.getAuthTag();
    return [VERSION, this.keyId, ...[iv, body, tag].map((b) => b.toString('base64url'))].join('.');
  }

  /** Decrypts a sealed value for its context. Throws when the key, the context or the value is not the one sealed. */
  open(sealed: string, context: string): string {
    const parts = sealed.split('.');
    if (parts.length !== 5 || parts[0] !== VERSION) throw new Error('Not a sealed value');
    const key = parts[1] === this.keyId ? this.key : this.older.get(parts[1]!);
    if (!key) throw new Error('Sealed with another key');
    const [iv, body, tag] = parts.slice(2).map((p) => Buffer.from(p, 'base64url'));
    const d = createDecipheriv('aes-256-gcm', key, iv!);
    d.setAAD(Buffer.from(context, 'utf8'));
    d.setAuthTag(tag!);
    return Buffer.concat([d.update(body!), d.final()]).toString('utf8');
  }
}
