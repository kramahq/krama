import { createHash } from 'node:crypto';
import type { OAuthStorage } from '@kramahq/engine';
import { PROOF_WINDOW_SECONDS, RUNNER_KEY_ALGS } from '@kramahq/runner-protocol';
import {
  calculateJwkThumbprint,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  type JWK,
} from 'jose';

/** A DPoP proof (RFC 9449) or a client assertion that is not acceptable. The message is safe to send to the caller. */
export class ProofError extends Error {
  constructor(
    readonly code: 'invalid_dpop_proof' | 'invalid_client' | 'invalid_token',
    message: string,
  ) {
    super(message);
    this.name = 'ProofError';
  }
}

const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth'];
/** How long a proof's `jti` is remembered: longer than the window in which its `iat` is accepted, both ways. */
export const PROOF_MEMORY_MS = (2 * PROOF_WINDOW_SECONDS + 30) * 1000;

/** The URL a proof names (`htu`): without query or fragment (RFC 9449, section 4.2), with a normalised host. */
export function normaliseHtu(url: string): string {
  const u = new URL(url);
  return `${u.protocol}//${u.host}${u.pathname}`;
}

/** The SHA-256 of an access token, base64url: the `ath` claim of a proof used with it. */
export const accessTokenHash = (token: string): string =>
  createHash('sha256').update(token, 'ascii').digest('base64url');

export interface ProofCheck {
  /** The `DPoP` header value(s) of the request. */
  proof: string | string[] | undefined;
  method: string;
  /** The address the request was made to as this server knows it (its public URL), never built from the `Host` header. */
  url: string;
  /** The access token the proof is presented with: `ath` must match it. */
  accessToken?: string;
  /** The key the access token is bound to (`cnf.jkt`): the proof must be signed by exactly this key. */
  expectedJkt?: string;
  now: number;
}

export interface VerifiedProof {
  jkt: string;
  jwk: JWK;
  alg: (typeof RUNNER_KEY_ALGS)[number];
}

/**
 * Checks a DPoP proof as a resource server or the registration endpoint must (RFC 9449, section 4.3): one proof, a
 * `dpop+jwt` signed with the public key in its own header (EdDSA or ES256, never a symmetric or `none`), `htm` and `htu`
 * naming this request, `iat` within a minute of now, a `jti` never seen before (kept in storage, so every replica of the
 * server refuses a replay), `ath` binding it to the access token, and the key matching the token's `cnf.jkt`.
 */
export async function verifyProof(storage: OAuthStorage, c: ProofCheck): Promise<VerifiedProof> {
  const fail = (m: string): never => {
    throw new ProofError('invalid_dpop_proof', m);
  };
  if (Array.isArray(c.proof) || typeof c.proof !== 'string' || !c.proof)
    return fail('Exactly one DPoP header is required');
  if (c.proof.length > 4096) return fail('The DPoP proof is too large');
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(c.proof);
  } catch {
    return fail('The DPoP proof is not a JWT');
  }
  const alg = header.alg as (typeof RUNNER_KEY_ALGS)[number];
  if (header.typ !== 'dpop+jwt' || !RUNNER_KEY_ALGS.includes(alg))
    return fail('The DPoP proof must be a dpop+jwt signed with EdDSA or ES256');
  const jwk = header.jwk as JWK | undefined;
  if (!jwk || PRIVATE_MEMBERS.some((m) => m in jwk))
    return fail('The DPoP proof must carry a public key and nothing private');
  let payload: Record<string, unknown>;
  try {
    const key = await importJWK(jwk, alg);
    ({ payload } = await jwtVerify(c.proof, key, {
      algorithms: [alg],
      typ: 'dpop+jwt',
      // The time window is checked below, in one place, both ways.
      currentDate: new Date(c.now),
    }));
  } catch {
    return fail('The DPoP proof does not verify');
  }
  const { htm, htu, jti, iat, ath, nonce } = payload;
  if (typeof jti !== 'string' || !jti || jti.length > 256) return fail('The proof needs a jti');
  if (typeof iat !== 'number' || Math.abs(c.now / 1000 - iat) > PROOF_WINDOW_SECONDS)
    return fail('The proof is not recent (check the clock of the runner)');
  if (htm !== c.method.toUpperCase()) return fail('htm does not match the request method');
  if (typeof htu !== 'string' || safeHtu(htu) !== normaliseHtu(c.url))
    return fail('htu does not match the request URL');
  if (nonce !== undefined) return fail('This server does not use DPoP nonces');
  if (c.accessToken !== undefined) {
    if (ath !== accessTokenHash(c.accessToken)) return fail('ath does not match the access token');
  } else if (ath !== undefined) return fail('ath is not expected here');
  const jkt = await calculateJwkThumbprint(jwk);
  if (c.expectedJkt !== undefined && jkt !== c.expectedJkt)
    return fail('The proof key is not the key the token is bound to');
  // Last: a proof that fails any check above is not burned, one that passes them all can be used once.
  if (!(await storage.claimOnce(`dpop:${jkt}:${jti}`, c.now, PROOF_MEMORY_MS)))
    return fail('The proof was already used');
  return { jkt, jwk, alg };
}

const safeHtu = (htu: string): string | undefined => {
  try {
    return normaliseHtu(htu);
  } catch {
    return undefined;
  }
};
