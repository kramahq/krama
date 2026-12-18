import type { OAuthStorage, RunnerRecord, RunnerStore } from '@kramahq/engine';
import { SCOPE_CONNECT, rescueUrlFor } from '@kramahq/runner-protocol';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JWK } from 'jose';
import { ProofError, verifyProof } from './dpop.js';
import type { SigningKeys } from './signing-keys.js';

/** Who a verified request is: read from the control plane's own record, never from what the request claims. */
export interface RunnerAccess {
  orgId: string;
  runnerId: string;
  kind: 'client' | 'hosted';
  /** The person who attached the runner (or made its enrolment token). */
  ownerId: string;
  /** Thumbprint of the key the connection is bound to. */
  keyThumbprint: string;
}

/** A request that is not a runner with a valid, bound, current access token. The message is safe to send back. */
export class RunnerAuthError extends Error {
  constructor(
    readonly status: 401 | 403,
    readonly code: 'invalid_token' | 'invalid_dpop_proof' | 'use_dpop_token',
    message: string,
  ) {
    super(message);
    this.name = 'RunnerAuthError';
  }

  /** The `WWW-Authenticate` value for the answer (RFC 9449, section 7.1). */
  get challenge(): string {
    return `DPoP error="${this.code}", error_description="${this.message.replace(/["\\]/g, '')}", algs="EdDSA ES256"`;
  }
}

/** The part of an HTTP request the verifier reads: both Fastify's request and Node's `IncomingMessage` fit. */
export interface AccessRequest {
  method?: string | undefined;
  headers: Record<string, string | string[] | undefined>;
}

export interface RunnerVerifierOptions {
  /** The runner connect endpoint's address, as the server knows it: the token's audience and the proof's `htu`. */
  connectUrl: string;
  /** The issuer of the access tokens. */
  issuer: string;
  keys: SigningKeys;
  storage: OAuthStorage;
  runners: RunnerStore;
  now?: () => number;
  /** Told when a request that carried a plausible token of a known runner is refused (revoked runner, wrong key). */
  onDenied?: (runnerId: string, reason: string) => void;
}

/**
 * What the runner connect endpoint calls to authenticate a connection (M13.3a): `Authorization: DPoP <access token>` and
 * a `DPoP` proof header. It checks, in this order: the token is a JWT (RFC 9068, `at+jwt`) signed by this server's
 * keys, from this issuer, for this endpoint, unexpired, carrying `scope` `runner:connect` and a `cnf.jkt`; the DPoP proof
 * (RFC 9449) is signed by exactly that key, names this method and address, is recent and has never been seen (replays
 * are refused by every replica); and the runner it names exists, is active, and has that key now (a rotated key ends the
 * tokens bound to the old one). What it returns comes from the runner's record.
 */
export class RunnerVerifier {
  private readonly now: () => number;
  constructor(private readonly o: RunnerVerifierOptions) {
    this.now = o.now ?? Date.now;
  }

  /**
   * `target` is the endpoint the request is for: the connection request (`connect`, the default) or the rescue poll
   * (`rescue`, feature `rescue`). The token is the same (its audience is the connect address); the DPoP proof must name
   * the address actually called, and only these two are accepted.
   */
  async verify(
    request: AccessRequest,
    target: 'connect' | 'rescue' = 'connect',
  ): Promise<RunnerAccess> {
    const { authorization, dpop } = request.headers;
    const m = /^DPoP ([A-Za-z0-9._~+/-]{20,4096}=*)$/.exec(
      typeof authorization === 'string' ? authorization : '',
    );
    if (!m)
      throw new RunnerAuthError(
        401,
        typeof authorization === 'string' && /^Bearer /i.test(authorization)
          ? 'use_dpop_token'
          : 'invalid_token',
        'A DPoP-bound access token is required',
      );
    const token = m[1]!;
    const now = this.now();

    let kid: string | undefined;
    try {
      const h = decodeProtectedHeader(token);
      if (h.typ !== 'at+jwt' || h.alg !== 'ES256') throw new Error();
      kid = h.kid;
    } catch {
      throw new RunnerAuthError(
        401,
        'invalid_token',
        'The access token is not an at+jwt signed with ES256',
      );
    }
    if (kid && !this.o.keys.publicJwks().keys.some((k) => k.kid === kid))
      await this.o.keys.refresh();
    let claims: Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(token, createLocalJWKSet(this.o.keys.publicJwks()), {
        issuer: this.o.issuer,
        audience: this.o.connectUrl,
        algorithms: ['ES256'],
        typ: 'at+jwt',
        requiredClaims: ['sub', 'client_id', 'jti', 'iat', 'exp', 'scope'],
        currentDate: new Date(now),
        clockTolerance: 5,
      }));
    } catch {
      throw new RunnerAuthError(401, 'invalid_token', 'The access token is not valid');
    }
    if (typeof claims['scope'] !== 'string' || !claims['scope'].split(' ').includes(SCOPE_CONNECT))
      throw new RunnerAuthError(
        403,
        'invalid_token',
        'The access token is not for connecting a runner',
      );
    const jkt = (claims['cnf'] as { jkt?: unknown } | undefined)?.jkt;
    if (typeof jkt !== 'string')
      throw new RunnerAuthError(401, 'invalid_token', 'The access token is not bound to a key');
    const runnerId = String(claims['client_id']);

    try {
      await verifyProof(this.o.storage, {
        proof: dpop,
        method: request.method ?? 'GET',
        url: target === 'rescue' ? rescueUrlFor(this.o.connectUrl).href : this.o.connectUrl,
        accessToken: token,
        expectedJkt: jkt,
        now,
      });
    } catch (e) {
      if (e instanceof ProofError) {
        this.o.onDenied?.(runnerId, e.message);
        throw new RunnerAuthError(401, 'invalid_dpop_proof', e.message);
      }
      throw e;
    }

    const r: RunnerRecord | undefined = await this.o.runners.byId(runnerId);
    const refuse = (reason: string): never => {
      this.o.onDenied?.(runnerId, reason);
      throw new RunnerAuthError(401, 'invalid_token', 'This runner is not allowed to connect');
    };
    if (!r || r.status !== 'active' || !r.key)
      return refuse(r ? `runner is ${r.status}` : 'unknown runner');
    if (r.key.thumbprint !== jkt)
      return refuse('the token is bound to a key the runner no longer has');
    return {
      orgId: r.orgId,
      runnerId: r.id,
      kind: r.kind,
      ownerId: r.ownerId,
      keyThumbprint: r.key.thumbprint,
    };
  }
}

export type { JWK };
