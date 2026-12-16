import { AUTH_PATHS, SCOPE_CONNECT, authUrl, type RotationRequest } from '@kramahq/runner-protocol';
import { clientAssertion, dpopProof } from './proofs.js';
import { FORM, OAuthError, checkIssuer, dpopRequest, form, json, type FetchLike } from './http.js';
import { generateDeviceKey, type KeyStore, type RunnerIdentity } from './keys.js';
import { discover } from './attach.js';

/** An access token and when it ends. */
export interface AccessToken {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface CredentialsOptions {
  identity: RunnerIdentity;
  keyStore?: KeyStore;
  fetch?: FetchLike;
  now?: () => number;
  /** Renew this long before the token ends. Default 2 minutes. */
  renewBeforeMs?: number;
}

/** The server no longer accepts this runner (revoked, or its key was replaced). Re-attach; retrying will not help. */
export class RunnerRevokedError extends Error {
  override name = 'RunnerRevokedError';
}

/**
 * A runner's credentials once attached: it signs an assertion with its device key (`private_key_jwt`, RFC 7523) and
 * trades it for a short-lived access token bound to that key (DPoP, RFC 9449). There is no refresh token and no
 * long-lived bearer secret on the disk: when the token nears its end the runner simply authenticates again. For each
 * connection it makes fresh headers: the token and a proof naming that request.
 */
export class RunnerCredentials {
  private cached: AccessToken | undefined;
  private inflight: Promise<AccessToken> | undefined;
  private tokenEndpoint: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly f: FetchLike;
  private readonly now: () => number;
  private readonly renewBeforeMs: number;

  constructor(private o: CredentialsOptions) {
    checkIssuer(o.identity.issuer);
    this.f = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.renewBeforeMs = o.renewBeforeMs ?? 120_000;
  }

  get identity(): RunnerIdentity {
    return this.o.identity;
  }

  /** A valid access token: the held one while it has time, else a new one. Concurrent callers share one request. */
  async accessToken(): Promise<AccessToken> {
    if (this.cached && this.cached.expiresAt - this.renewBeforeMs > this.now()) return this.cached;
    this.inflight ??= this.fetchToken().finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private async fetchToken(): Promise<AccessToken> {
    const { identity } = this.o;
    this.tokenEndpoint ??= (await discover(identity.issuer, this.f)).token_endpoint;
    const assertion = await clientAssertion(identity.key, {
      clientId: identity.clientId,
      audience: this.tokenEndpoint,
      now: this.now,
    });
    try {
      const res = await dpopRequest(this.f, identity.key, this.tokenEndpoint, {
        method: 'POST',
        headers: FORM,
        body: form({
          grant_type: 'client_credentials',
          client_id: identity.clientId,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: assertion,
          scope: SCOPE_CONNECT,
          resource: identity.resource,
        }),
      });
      const t = await json<{ access_token: string; token_type: string; expires_in: number }>(res);
      if (t.token_type?.toLowerCase() !== 'dpop')
        throw new Error('The server did not bind the token to the key');
      this.cached = { token: t.access_token, expiresAt: this.now() + t.expires_in * 1000 };
      return this.cached;
    } catch (e) {
      // The server does not know this client or its key any more: it was revoked.
      if (e instanceof OAuthError && e.error === 'invalid_client')
        throw new RunnerRevokedError('The server no longer accepts this runner. Attach it again.', {
          cause: e,
        });
      throw e;
    }
  }

  /**
   * The headers for one request to the runner connect endpoint (`GET` for the WebSocket upgrade): `Authorization: DPoP`
   * and a proof for this request. Make them again for every connection; a proof is single use.
   */
  async connectHeaders(
    o: { url?: string; method?: string } = {},
  ): Promise<{ authorization: string; dpop: string }> {
    const { token } = await this.accessToken();
    const url = o.url ?? this.o.identity.resource;
    return {
      authorization: `DPoP ${token}`,
      dpop: await dpopProof(this.o.identity.key, {
        method: o.method ?? 'GET',
        url,
        accessToken: token,
        now: this.now,
      }),
    };
  }

  /**
   * Keeps a token fresh in the background: `onToken` is called with each new token, a little before the last one ends.
   * Errors go to `onError` and the next try is in 30 seconds (a revoked runner stops trying and says so).
   */
  watch(
    onToken: (t: AccessToken) => void,
    onError: (e: unknown) => void = () => undefined,
  ): () => void {
    let stopped = false;
    const tick = async (): Promise<void> => {
      if (stopped) return;
      let wait = 30_000;
      try {
        const t = await this.accessToken();
        onToken(t);
        wait = Math.max(5_000, t.expiresAt - this.renewBeforeMs - this.now());
      } catch (e) {
        onError(e);
        if (e instanceof RunnerRevokedError) return;
      }
      if (!stopped) {
        this.timer = setTimeout(() => void tick(), wait);
        this.timer.unref?.();
      }
    };
    void tick();
    return () => {
      stopped = true;
      if (this.timer) clearTimeout(this.timer);
    };
  }

  /** Whether the key is old enough to replace (every 30 to 90 days; default 60). */
  keyIsDue(maxAgeDays = 60): boolean {
    return this.now() - Date.parse(this.o.identity.key.createdAt) >= maxAgeDays * 86_400_000;
  }

  /**
   * Replaces the device key: a new key is made, the server is told with both keys signing (the old one proves the runner,
   * the new one proves it holds what it registers), and only then is the new key kept. A failure leaves the old key in place.
   */
  async rotateKey(): Promise<RunnerIdentity> {
    const { identity } = this.o;
    const fresh = await generateDeviceKey(identity.key.alg, () => new Date(this.now()));
    const url = authUrl(identity.issuer, AUTH_PATHS.rotateKey);
    const body: RotationRequest = {
      client_id: identity.clientId,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: await clientAssertion(identity.key, {
        clientId: identity.clientId,
        audience: url,
        now: this.now,
      }),
      jwk: fresh.publicJwk as never,
      new_key_assertion: await clientAssertion(fresh, {
        clientId: identity.clientId,
        audience: url,
        now: this.now,
      }),
    };
    const res = await this.f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    await json(res);
    const next: RunnerIdentity = { ...identity, key: fresh };
    await this.o.keyStore?.save(next);
    this.o = { ...this.o, identity: next };
    this.cached = undefined; // tokens bound to the old key are no longer accepted
    return next;
  }
}
