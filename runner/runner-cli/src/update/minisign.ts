import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as edSign,
  verify as edVerify,
  type KeyObject,
} from 'node:crypto';

/**
 * Release signatures are minisign signatures (Ed25519): a small, documented format with command line tools for the
 * release pipeline and for anyone who wants to check a download by hand. The format is a few lines, so it is read and made
 * here on Node's own Ed25519 (no extra package, no native module of ours) and is compatible with `minisign -V` and `-S`.
 *
 *   untrusted comment: <free text>
 *   base64( "ED" | key id (8) | Ed25519(blake2b-512(message)) (64) )      "Ed" instead of "ED": signs the message itself
 *   trusted comment: <text covered by the global signature>
 *   base64( Ed25519(signature (64) | trusted comment) (64) )
 */

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export class SignatureError extends Error {
  override name = 'SignatureError';
}

export interface PublicKey {
  /** 8 bytes: names the key pair, so a signature of another key is refused with a clear reason. */
  keyId: Buffer;
  raw: Buffer;
}

const lines = (text: string): string[] => text.replace(/\r\n/g, '\n').split('\n');

/** Reads a minisign public key: the file (comment line and key line) or the bare base64 key. */
export function parsePublicKey(text: string): PublicKey {
  const key = lines(text.trim())
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('untrusted comment:'));
  const bytes = key ? Buffer.from(key, 'base64') : Buffer.alloc(0);
  if (bytes.length !== 42 || bytes.subarray(0, 2).toString('latin1') !== 'Ed')
    throw new SignatureError('This is not a minisign public key');
  return { keyId: bytes.subarray(2, 10), raw: bytes.subarray(10) };
}

export function formatPublicKey(k: PublicKey): string {
  return `untrusted comment: minisign public key ${k.keyId.toString('hex').toUpperCase()}\n${Buffer.concat([Buffer.from('Ed'), k.keyId, k.raw]).toString('base64')}\n`;
}

export interface ParsedSignature {
  prehashed: boolean;
  keyId: Buffer;
  signature: Buffer;
  trustedComment: string;
  globalSignature: Buffer;
}

export function parseSignature(text: string): ParsedSignature {
  const l = lines(text);
  const sigLine = l[1]?.trim();
  const trusted = l[2];
  const global = l[3]?.trim();
  if (
    !l[0]?.startsWith('untrusted comment:') ||
    !sigLine ||
    !trusted?.startsWith('trusted comment:') ||
    !global
  )
    throw new SignatureError('This is not a minisign signature');
  const sig = Buffer.from(sigLine, 'base64');
  const globalSignature = Buffer.from(global, 'base64');
  const alg = sig.subarray(0, 2).toString('latin1');
  if (sig.length !== 74 || (alg !== 'ED' && alg !== 'Ed') || globalSignature.length !== 64)
    throw new SignatureError('This is not a minisign signature');
  return {
    prehashed: alg === 'ED',
    keyId: sig.subarray(2, 10),
    signature: sig.subarray(10),
    // The text after "trusted comment: ", exactly (a trailing carriage return is not part of it).
    trustedComment: trusted.slice('trusted comment:'.length).replace(/^ /, ''),
    globalSignature,
  };
}

const publicKeyObject = (raw: Buffer): KeyObject =>
  createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });

const digest = (message: Uint8Array): Buffer => createHash('blake2b512').update(message).digest();

/**
 * Checks `message` against a minisign signature made by `key`. Returns the trusted comment, which the signature covers, so
 * a caller can rely on what it says (here: which version and channel the signed file is for). Throws `SignatureError`.
 */
export function verifySignature(
  message: Uint8Array,
  signatureText: string,
  key: PublicKey,
): { trustedComment: string } {
  const s = parseSignature(signatureText);
  if (!s.keyId.equals(key.keyId))
    throw new SignatureError(
      'The signature was made by a different key than the one built into this program',
    );
  const pub = publicKeyObject(key.raw);
  const signed = s.prehashed ? digest(message) : Buffer.from(message);
  if (!edVerify(null, signed, pub, s.signature))
    throw new SignatureError('The signature does not match the file');
  const covered = Buffer.concat([s.signature, Buffer.from(s.trustedComment, 'utf8')]);
  if (!edVerify(null, covered, pub, s.globalSignature))
    throw new SignatureError('The signature does not match its comment');
  return { trustedComment: s.trustedComment };
}

export interface SecretKey {
  keyId: Buffer;
  /** The 32-byte Ed25519 seed. */
  seed: Buffer;
}

/** A new key pair, for the release pipeline's one-time set-up (`release-sign.mjs keygen`). */
export function generateKeyPair(): { secret: SecretKey; publicKey: PublicKey } {
  const seed = randomBytes(32);
  const keyId = randomBytes(8);
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const raw = createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { secret: { keyId, seed }, publicKey: { keyId, raw: Buffer.from(raw) } };
}

/**
 * The secret key as the pipeline keeps it in its secret store: `krama-minisign-secret:` and base64 of key id and seed. This
 * is not minisign's own (password-protected) secret key file: it is an unencrypted key meant for an environment variable of
 * a CI job, which a person never types. The signatures it makes are ordinary minisign signatures.
 */
export const SECRET_PREFIX = 'krama-minisign-secret:';
export const formatSecretKey = (k: SecretKey): string =>
  `${SECRET_PREFIX}${Buffer.concat([k.keyId, k.seed]).toString('base64')}`;
export function parseSecretKey(text: string): SecretKey {
  const t = text.trim();
  const bytes = t.startsWith(SECRET_PREFIX)
    ? Buffer.from(t.slice(SECRET_PREFIX.length), 'base64')
    : Buffer.alloc(0);
  if (bytes.length !== 40) throw new SignatureError('This is not a release signing key');
  return { keyId: bytes.subarray(0, 8), seed: bytes.subarray(8) };
}

export function sign(message: Uint8Array, key: SecretKey, trustedComment: string): string {
  if (/[\r\n]/.test(trustedComment)) throw new SignatureError('A comment is one line');
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, key.seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const signature = edSign(null, digest(message), priv);
  const global = edSign(
    null,
    Buffer.concat([signature, Buffer.from(trustedComment, 'utf8')]),
    priv,
  );
  const blob = Buffer.concat([Buffer.from('ED'), key.keyId, signature]);
  return `untrusted comment: signature from krama release key ${key.keyId.toString('hex').toUpperCase()}\n${blob.toString('base64')}\ntrusted comment: ${trustedComment}\n${global.toString('base64')}\n`;
}
