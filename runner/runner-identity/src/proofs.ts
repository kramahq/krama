import { createHash, randomBytes } from 'node:crypto';
import { SignJWT, importJWK } from 'jose';
import type { DeviceKey } from './keys.js';

/** The SHA-256 of an access token, base64url: the `ath` claim of a DPoP proof used with it (RFC 9449). */
export const accessTokenHash = (token: string): string =>
  createHash('sha256').update(token, 'ascii').digest('base64url');

const jti = () => randomBytes(16).toString('base64url');

/** `htu` for a URL: no query or fragment (RFC 9449, section 4.2). */
export const htuOf = (url: string): string => {
  const u = new URL(url);
  return `${u.protocol}//${u.host}${u.pathname}`;
};

/**
 * A DPoP proof (RFC 9449): a short-lived JWT, signed with the device key, naming one request. A new proof is made for
 * every request; none is ever reused. With an access token the proof also carries its hash (`ath`).
 */
export async function dpopProof(
  key: DeviceKey,
  o: { method: string; url: string; accessToken?: string; nonce?: string; now?: () => number },
): Promise<string> {
  const { d, ...publicJwk } = key.privateJwk as Record<string, unknown>;
  void d;
  // Only the public members ever go in a header.
  const jwk = {
    kty: publicJwk['kty'],
    crv: publicJwk['crv'],
    x: publicJwk['x'],
    y: publicJwk['y'],
  };
  const claims: Record<string, unknown> = {
    htm: o.method.toUpperCase(),
    htu: htuOf(o.url),
    jti: jti(),
    ...(o.accessToken ? { ath: accessTokenHash(o.accessToken) } : {}),
    ...(o.nonce ? { nonce: o.nonce } : {}),
  };
  return new SignJWT(claims)
    .setProtectedHeader({ typ: 'dpop+jwt', alg: key.alg, jwk: JSON.parse(JSON.stringify(jwk)) })
    .setIssuedAt(Math.floor((o.now?.() ?? Date.now()) / 1000))
    .sign(await importJWK(key.privateJwk, key.alg));
}

/**
 * A client assertion for `private_key_jwt` (RFC 7523, OpenID Connect Core 9): the runner says who it is, to whom, for a
 * minute, once. `audience` is the endpoint the assertion is sent to (the issuer for the token endpoint).
 */
export async function clientAssertion(
  key: DeviceKey,
  o: { clientId: string; audience: string; now?: () => number },
): Promise<string> {
  const at = Math.floor((o.now?.() ?? Date.now()) / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: key.alg, kid: key.thumbprint })
    .setIssuer(o.clientId)
    .setSubject(o.clientId)
    .setAudience(o.audience)
    .setJti(jti())
    .setIssuedAt(at)
    .setExpirationTime(at + 60)
    .sign(await importJWK(key.privateJwk, key.alg));
}

/** A JWT signed with the key, with an arbitrary audience: the new key's agreement in a rotation. */
export const signedBy = (
  key: DeviceKey,
  o: { clientId: string; audience: string; now?: () => number },
): Promise<string> => clientAssertion(key, o);
