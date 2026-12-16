import type { OAuthStorage, RunnerKey, RunnerRecord, RunnerStore } from '@kramahq/engine';
import {
  ATTACH_CLIENT_ID,
  PROOF_WINDOW_SECONDS,
  SCOPE_CONNECT,
  SCOPE_REGISTER,
  registrationRequest,
  rotationRequest,
  type RegistrationResponse,
} from '@kramahq/runner-protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { calculateJwkThumbprint, importJWK, jwtVerify, type JWK } from 'jose';
import type { RunnerAuthority } from './authority.js';
import { PROOF_MEMORY_MS, ProofError, verifyProof } from './dpop.js';
import { RunnerError, type RunnerAudit, type RunnerService } from './service.js';

export interface RegistrationDeps {
  authority: RunnerAuthority;
  service: RunnerService;
  storage: OAuthStorage;
  runners: RunnerStore;
  audit: RunnerAudit;
  now: () => number;
  onError?: (e: unknown, where: string) => void;
}

const WWW_DPOP = 'DPoP algs="EdDSA ES256"';

/** An RFC 6749 / 7591 error body. Never echoes what the caller sent. */
const refuse = (reply: FastifyReply, status: number, error: string, description: string) =>
  reply
    .code(status)
    .headers({
      'cache-control': 'no-store',
      pragma: 'no-cache',
      ...(status === 401 ? { 'www-authenticate': `${WWW_DPOP}, error="${error}"` } : {}),
    })
    .type('application/json')
    .send({ error, error_description: description });

const algOf = (jwk: JWK): 'EdDSA' | 'ES256' => (jwk.kty === 'OKP' ? 'EdDSA' : 'ES256');

/** A runner key as stored: valid for its algorithm (on the curve, public), with its RFC 7638 thumbprint. */
export async function toRunnerKey(jwk: JWK, at: string): Promise<RunnerKey> {
  const alg = algOf(jwk);
  await importJWK(jwk, alg); // throws for a point that is not on the curve, or a malformed key
  const thumbprint = await calculateJwkThumbprint(jwk);
  const { kid: _k, use: _u, alg: _a, ...pub } = jwk;
  void [_k, _u, _a];
  return {
    thumbprint,
    // The thumbprint is the key id: an assertion names its key by it.
    jwk: { ...pub, kid: thumbprint, alg, use: 'sig' } as Record<string, unknown>,
    alg,
    addedAt: at,
  };
}

const parseAuthorization = (
  h: string | undefined,
): { scheme: 'dpop' | 'bearer'; token: string } | undefined => {
  const m = /^(DPoP|Bearer) ([!-~]{8,2048})$/i.exec(h ?? '');
  return m ? { scheme: m[1]!.toLowerCase() as 'dpop' | 'bearer', token: m[2]! } : undefined;
};

/**
 * Dynamic client registration for runners (RFC 7591) and key rotation. A runner registers its own public key: it may
 * do so only with an approved attach (the short-lived token the attach flow ends in, sender-constrained with DPoP) or
 * with a one-time enrolment token an administrator made, and in both cases it proves it holds the key being registered
 * by signing the request with it (a DPoP proof). The server never sees a private key and issues no client secret.
 */
export function registerRegistration(app: FastifyInstance, d: RegistrationDeps): void {
  const { authority, service } = d;

  app.post(
    '/oauth/register',
    { bodyLimit: 16 * 1024 },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const auth = parseAuthorization(req.headers.authorization);
      if (!auth)
        return refuse(
          reply,
          401,
          'invalid_token',
          'A DPoP access token or an enrolment token is required',
        );
      const parsed = registrationRequest.safeParse(req.body ?? {});
      if (!parsed.success)
        return refuse(
          reply,
          400,
          'invalid_client_metadata',
          `The registration is not valid: ${[...new Set(parsed.error.issues.map((i) => i.path.join('.') || i.message))].slice(0, 5).join(', ')}`,
        );
      const body = parsed.data;
      const now = d.now();
      const at = new Date(now).toISOString();
      try {
        const jwk = body.jwks.keys[0] as JWK;
        let key: RunnerKey;
        try {
          key = await toRunnerKey(jwk, at);
        } catch {
          return refuse(
            reply,
            400,
            'invalid_client_metadata',
            'The public key is not a valid Ed25519 or P-256 key',
          );
        }
        if (
          body.token_endpoint_auth_signing_alg &&
          body.token_endpoint_auth_signing_alg !== key.alg
        )
          return refuse(
            reply,
            400,
            'invalid_client_metadata',
            'The signing algorithm does not fit the key',
          );
        // The request is signed with the key being registered: nobody registers a key they do not hold.
        await verifyProof(d.storage, {
          proof: req.headers['dpop'],
          method: 'POST',
          url: authority.registerUrl,
          accessToken: auth.token,
          expectedJkt: key.thumbprint,
          now,
        });

        let runner: RunnerRecord;
        if (auth.scheme === 'dpop') {
          const token = await authority.provider.AccessToken.find(auth.token);
          const grantId = token?.grantId;
          if (
            !token ||
            !grantId ||
            token.clientId !== ATTACH_CLIENT_ID ||
            !token.scope?.split(' ').includes(SCOPE_REGISTER) ||
            token.aud !== authority.registerUrl ||
            token.jkt !== key.thumbprint
          )
            return refuse(
              reply,
              401,
              'invalid_token',
              'The access token is not valid for registration',
            );
          const pending = await service.pendingForGrant(grantId);
          const done = pending && (await service.completeAttach(pending, body, key));
          if (!done)
            return refuse(
              reply,
              401,
              'invalid_token',
              'This approval was already used or has expired',
            );
          runner = done;
          // One registration per approval: the token and its grant go.
          await token.destroy().catch(() => undefined);
          await authority.provider.Grant.find(grantId)
            .then((g) => g?.destroy())
            .catch(() => undefined);
          await d.storage.revokeByGrantId(grantId);
        } else {
          runner = await service.enrol(auth.token, body, key);
        }

        const response: RegistrationResponse = {
          client_id: runner.id,
          client_id_issued_at: Math.floor(now / 1000),
          client_name: runner.name,
          token_endpoint_auth_method: 'private_key_jwt',
          token_endpoint_auth_signing_alg: key.alg,
          grant_types: ['client_credentials'],
          scope: SCOPE_CONNECT,
          dpop_bound_access_tokens: true,
          jwks: { keys: [key.jwk] },
          krama_org_id: runner.orgId,
          krama_resource: authority.connectUrl,
          krama_kind: runner.kind,
        };
        return reply
          .code(201)
          .headers({ 'cache-control': 'no-store', pragma: 'no-cache' })
          .type('application/json')
          .send(response);
      } catch (e) {
        if (e instanceof ProofError) return refuse(reply, 401, e.code, e.message);
        if (e instanceof RunnerError && e.code === 'invalid_token')
          return refuse(reply, 401, 'invalid_token', e.message);
        throw e;
      }
    },
  );

  // ---- Key rotation ------------------------------------------------------------------

  /** Checks a signed assertion the way the token endpoint checks a `private_key_jwt`: issuer, subject, audience, recency, once. */
  const checkAssertion = async (
    jwt: string,
    key: JWK,
    alg: 'EdDSA' | 'ES256',
    clientId: string,
    now: number,
  ): Promise<void> => {
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(jwt, await importJWK(key, alg), {
        algorithms: [alg],
        issuer: clientId,
        subject: clientId,
        audience: authority.rotateUrl,
        requiredClaims: ['jti', 'iat', 'exp'],
        currentDate: new Date(now),
      }));
    } catch {
      throw new ProofError('invalid_client', 'An assertion does not verify');
    }
    const { jti, iat, exp } = payload as { jti: string; iat: number; exp: number };
    if (
      typeof jti !== 'string' ||
      jti.length > 256 ||
      Math.abs(now / 1000 - iat) > PROOF_WINDOW_SECONDS ||
      exp - iat > 5 * 60
    )
      throw new ProofError('invalid_client', 'An assertion is not recent or too long-lived');
    if (!(await d.storage.claimOnce(`assertion:rotate:${clientId}:${jti}`, now, PROOF_MEMORY_MS)))
      throw new ProofError('invalid_client', 'An assertion was already used');
  };

  app.post(
    '/oauth/rotate',
    { bodyLimit: 16 * 1024 },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = rotationRequest.safeParse(req.body ?? {});
      if (!parsed.success)
        return refuse(reply, 400, 'invalid_request', 'The rotation request is not valid');
      const b = parsed.data;
      const now = d.now();
      const at = new Date(now).toISOString();
      const runner = await d.runners.byId(b.client_id);
      // The same answer for a runner that does not exist, is revoked, or whose assertion is wrong.
      const denied = () => refuse(reply, 401, 'invalid_client', 'Client authentication failed');
      if (!runner || runner.status !== 'active' || !runner.key) return denied();
      try {
        await checkAssertion(
          b.client_assertion,
          runner.key.jwk as JWK,
          runner.key.alg,
          runner.id,
          now,
        );
        const fresh = await toRunnerKey(b.jwk as JWK, at);
        if (fresh.thumbprint === runner.key.thumbprint)
          return refuse(
            reply,
            400,
            'invalid_request',
            'The new key must differ from the current one',
          );
        // The holder of the new key agrees too: both keys sign.
        await checkAssertion(b.new_key_assertion, fresh.jwk as JWK, fresh.alg, runner.id, now);
        const done = await d.runners.forOrg(runner.orgId).replaceKey(runner.id, fresh, at);
        if (!done) return denied();
        await d.audit(
          runner.orgId,
          'runner.key.rotated',
          { type: 'system', id: 'runner-auth' },
          { type: 'runner', id: runner.id },
          { from: runner.key.thumbprint, to: fresh.thumbprint, alg: fresh.alg },
        );
        return reply
          .code(200)
          .headers({ 'cache-control': 'no-store', pragma: 'no-cache' })
          .type('application/json')
          .send({
            client_id: runner.id,
            token_endpoint_auth_signing_alg: fresh.alg,
            jwks: { keys: [fresh.jwk] },
            krama_key_rotated_at: at,
          });
      } catch (e) {
        if (e instanceof ProofError) {
          await service
            .denied(runner.id, 'runner.key.rotation.denied', { reason: e.message })
            .catch(() => undefined);
          return denied();
        }
        throw e;
      }
    },
  );
}
