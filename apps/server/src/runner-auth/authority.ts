import type { OAuthStorage, RunnerRecord, RunnerStore } from '@kramahq/engine';
import {
  ATTACH_CLIENT_ID,
  AUTH_PATHS,
  RUNNER_KEY_ALGS,
  SCOPE_CONNECT,
  SCOPE_REGISTER,
  authUrl,
  connectUrl,
} from '@kramahq/runner-protocol';
import Provider, {
  errors,
  type Adapter,
  type AdapterPayload,
  type ClientMetadata,
  type Configuration,
  type KoaContextWithOIDC,
} from 'oidc-provider';
import type { RunnerService } from './service.js';
import { PAGE_HEADERS } from './views.js';
import type { SigningKeys } from './signing-keys.js';

/** The grant type of RFC 8628. */
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/** Sets the headers every page of attaching is served with (no script, no framing, never cached). */
const asPage = (ctx: KoaContextWithOIDC, html: string): void => {
  for (const [k, v] of Object.entries(PAGE_HEADERS)) if (k !== 'content-type') ctx.set(k, v);
  ctx.type = 'html';
  ctx.body = html;
};

/** What the attach token lives (the runner registers right after it gets it), and a runner's access token. */
export const REGISTER_TOKEN_TTL_SECONDS = 300;
export const ACCESS_TOKEN_TTL_SECONDS = 900;
/** How long an authorization code or a device code lives: the person is at the keyboard. */
const CODE_TTL_SECONDS = 60;
const DEVICE_TTL_SECONDS = 600;
/** A replay mark outlives any proof or assertion it could guard. */
const REPLAY_MEMORY_MS = 60 * 60_000;

/** A runner as the authorization server's OAuth client: public key only, DPoP-bound tokens, nothing else allowed. */
export function clientMetadataOf(r: RunnerRecord): ClientMetadata | undefined {
  if (r.status !== 'active' || !r.key) return undefined;
  return {
    client_id: r.id,
    client_name: r.name,
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_signing_alg: r.key.alg,
    grant_types: ['client_credentials'],
    response_types: [],
    scope: SCOPE_CONNECT,
    jwks: { keys: [r.key.jwk as never] },
    dpop_bound_access_tokens: true,
  };
}

/**
 * The library's storage seam over Krama's own: artifacts go to `OAuthStorage` (sealed, shared by replicas); the `Client`
 * model is not stored at all but read from the runner records, so a revoked runner stops being a client the moment its
 * record says so. A replay mark (`ReplayDetection`) is claimed in one atomic step when the library asks whether it was
 * seen, so two replicas cannot both accept one assertion.
 */
export function oauthAdapter(d: {
  storage: OAuthStorage;
  runners: RunnerStore;
  now: () => number;
}): (model: string) => Adapter {
  return (model) => {
    if (model === 'Client')
      return {
        find: async (id) => {
          const r = await d.runners.byId(id);
          return r && (clientMetadataOf(r) as AdapterPayload | undefined);
        },
        upsert: async () => {
          throw new Error('Clients are runners: they are registered through /oauth/register');
        },
        findByUserCode: async () => undefined,
        findByUid: async () => undefined,
        consume: async () => undefined,
        destroy: async () => undefined,
        revokeByGrantId: async () => undefined,
      };
    if (model === 'ReplayDetection')
      return {
        // "Have we seen it?" is also "now we have": one atomic claim.
        find: async (id) =>
          (await d.storage.claimOnce(`assertion:${id}`, d.now(), REPLAY_MEMORY_MS))
            ? undefined
            : {
                jti: id,
                kind: 'ReplayDetection',
                iat: Math.floor(d.now() / 1000),
                exp: Math.floor((d.now() + REPLAY_MEMORY_MS) / 1000),
              },
        upsert: async () => undefined,
        findByUserCode: async () => undefined,
        findByUid: async () => undefined,
        consume: async () => undefined,
        destroy: async () => undefined,
        revokeByGrantId: async () => undefined,
      };
    const out = (a: { payload: Record<string, unknown> } | undefined) =>
      a?.payload as AdapterPayload | undefined;
    return {
      upsert: async (id, payload, expiresIn) => {
        await d.storage.upsert({
          model,
          id,
          payload: payload as Record<string, unknown>,
          ...(typeof payload['grantId'] === 'string' ? { grantId: payload['grantId'] } : {}),
          ...(typeof payload['uid'] === 'string' ? { uid: payload['uid'] } : {}),
          ...(typeof payload['userCode'] === 'string' ? { userCode: payload['userCode'] } : {}),
          ...(expiresIn ? { expiresAt: d.now() + expiresIn * 1000 } : {}),
        });
      },
      find: async (id) => out(await d.storage.find(model, id, d.now())),
      findByUid: async (uid) => out(await d.storage.findByUid(model, uid, d.now())),
      findByUserCode: async (c) => out(await d.storage.findByUserCode(model, c, d.now())),
      consume: (id) => d.storage.consume(model, id, d.now()),
      destroy: (id) => d.storage.destroy(model, id),
      revokeByGrantId: (g) => d.storage.revokeByGrantId(g),
    };
  };
}

export interface AuthorityOptions {
  /** The server's public URL: the issuer, and the base of every address the server hands out. */
  issuer: string;
  storage: OAuthStorage;
  runners: RunnerStore;
  keys: SigningKeys;
  service: RunnerService;
  /** Signs the library's own cookies (the interaction). Derived from the identity key; shared by replicas. */
  cookieKeys: string[];
  now?: () => number;
  /** The pages the library renders itself (device code entry and confirmation, errors). */
  views: {
    deviceCodeForm(ctx: KoaContextWithOIDC, form: string, error?: string): string;
    deviceConfirm(
      ctx: KoaContextWithOIDC,
      form: string,
      clientName: string,
      userCode: string,
    ): string;
    deviceDone(ctx: KoaContextWithOIDC): string;
    error(message: string): string;
  };
  onError?: (e: unknown, where: string) => void;
}

/**
 * Krama as the OAuth authorization server for its runners (ADR-0038), built on panva's `oidc-provider`: authorization
 * code with PKCE (S256 only) over a loopback redirect, the device grant, `client_credentials` with `private_key_jwt`,
 * DPoP-bound JWT access tokens (RFC 9068), revocation, JWKS and metadata. What the library does not do for runners lives
 * beside it: the attach approval (`interaction.ts`) and registration (`registration.ts`). The library is configured down to
 * what runners need: no ID tokens, no refresh tokens, no userinfo, no introspection, no library registration endpoint.
 */
export class RunnerAuthority {
  private current!: Provider;
  private readonly now: () => number;
  readonly issuer: string;
  readonly registerUrl: string;
  readonly connectUrl: string;
  readonly rotateUrl: string;

  constructor(private readonly o: AuthorityOptions) {
    this.now = o.now ?? Date.now;
    this.issuer = o.issuer.replace(/\/+$/, '');
    this.registerUrl = authUrl(this.issuer, AUTH_PATHS.register);
    this.connectUrl = connectUrl(this.issuer);
    this.rotateUrl = authUrl(this.issuer, AUTH_PATHS.rotateKey);
  }

  get provider(): Provider {
    return this.current;
  }

  /** Loads the signing keys (making the first, or replacing an old one) and builds the library's provider. */
  async start(): Promise<void> {
    await this.o.keys.refresh();
    this.build();
  }

  /** Picks up a rotation made elsewhere (another replica, an operator): rebuilds only when the keys changed. */
  async refresh(): Promise<void> {
    if (await this.o.keys.refresh()) this.build();
  }

  /** Replaces the signing key now. Tokens signed with the old one stay valid until it retires. */
  async rotateKeys(): Promise<void> {
    await this.o.keys.rotate();
    this.build();
  }

  private build(): void {
    const { service } = this.o;
    const issuerUrl = new URL(this.issuer);
    const config: Configuration = {
      adapter: oauthAdapter({ storage: this.o.storage, runners: this.o.runners, now: this.now }),
      clients: [
        {
          client_id: ATTACH_CLIENT_ID,
          client_name: 'Krama runner',
          application_type: 'native',
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', DEVICE_GRANT],
          response_types: ['code'],
          // RFC 8252, section 7.3: the loopback addresses by IP literal, any port, an exact path. Never `localhost`.
          redirect_uris: ['http://127.0.0.1/callback', 'http://[::1]/callback'],
          scope: SCOPE_REGISTER,
          dpop_bound_access_tokens: true,
        },
      ],
      jwks: this.o.keys.privateJwks() as never,
      cookies: { keys: this.o.cookieKeys },
      routes: {
        authorization: AUTH_PATHS.authorize,
        token: AUTH_PATHS.token,
        jwks: AUTH_PATHS.jwks,
        revocation: AUTH_PATHS.revoke,
        device_authorization: AUTH_PATHS.deviceAuthorization,
        code_verification: AUTH_PATHS.deviceVerification,
      },
      scopes: [SCOPE_REGISTER, SCOPE_CONNECT],
      claims: {},
      // OAuth 2.1 and RFC 9700: PKCE on every code flow (the library supports S256 only), every request.
      pkce: { required: () => true },
      // A new approval every time: only the grant the person has just made in this very interaction is used, never an
      // earlier one, because each grant pends exactly one runner.
      loadExistingGrant: async (ctx) => {
        const grantId = (ctx.oidc.result as { consent?: { grantId?: string } } | undefined)?.consent
          ?.grantId;
        return grantId ? ctx.oidc.provider.Grant.find(grantId) : undefined;
      },
      issueRefreshToken: async () => false,
      clientAuthMethods: ['private_key_jwt', 'none'],
      enabledJWA: {
        clientAuthSigningAlgValues: [...RUNNER_KEY_ALGS],
        dPoPSigningAlgValues: [...RUNNER_KEY_ALGS],
        idTokenSigningAlgValues: ['ES256'],
        requestObjectSigningAlgValues: [],
      },
      clientDefaults: {
        id_token_signed_response_alg: 'ES256',
      },
      extraParams: ['machine_name', 'os', 'krama_org'],
      subjectTypes: ['public'],
      ttl: {
        // The attach token is for one registration, right away; a runner's token lives a quarter of an hour.
        AccessToken: (_ctx, token) =>
          token.clientId === ATTACH_CLIENT_ID
            ? REGISTER_TOKEN_TTL_SECONDS
            : ACCESS_TOKEN_TTL_SECONDS,
        ClientCredentials: ACCESS_TOKEN_TTL_SECONDS,
        AuthorizationCode: CODE_TTL_SECONDS,
        DeviceCode: DEVICE_TTL_SECONDS,
        Grant: DEVICE_TTL_SECONDS,
        Interaction: DEVICE_TTL_SECONDS,
        Session: DEVICE_TTL_SECONDS,
        IdToken: 60,
        RefreshToken: 60,
      },
      interactions: {
        url: (_ctx, interaction) =>
          `${issuerUrl.pathname.replace(/\/+$/, '')}/oauth/interaction/${interaction.uid}`,
      },
      findAccount: async (_ctx, sub) => ({ accountId: sub, claims: async () => ({ sub }) }),
      extraTokenClaims: async (_ctx, token) => {
        const id = 'clientId' in token ? token.clientId : undefined;
        const r = id ? await this.o.runners.byId(id) : undefined;
        return r ? { org_id: r.orgId, runner_id: r.id, runner_kind: r.kind } : undefined;
      },
      features: {
        devInteractions: { enabled: false },
        introspection: { enabled: false },
        userinfo: { enabled: false },
        registration: { enabled: false },
        registrationManagement: { enabled: false },
        rpInitiatedLogout: { enabled: false },
        revocation: { enabled: true },
        clientCredentials: { enabled: true },
        dPoP: { enabled: true },
        deviceFlow: {
          enabled: true,
          charset: 'base-20',
          mask: '****-****',
          userCodeInputSource: async (ctx, form, _out, err) =>
            asPage(
              ctx,
              this.o.views.deviceCodeForm(
                ctx,
                form,
                err ? 'That code is not valid. Check it and try again.' : undefined,
              ),
            ),
          userCodeConfirmSource: async (ctx, form, client, _deviceInfo, userCode) =>
            asPage(
              ctx,
              this.o.views.deviceConfirm(ctx, form, client.clientName ?? 'a runner', userCode),
            ),
          successSource: async (ctx) => asPage(ctx, this.o.views.deviceDone(ctx)),
        },
        resourceIndicators: {
          enabled: true,
          defaultResource: async (_ctx, client) =>
            client.clientId === ATTACH_CLIENT_ID ? this.registerUrl : this.connectUrl,
          useGrantedResource: async () => true,
          getResourceServerInfo: async (_ctx, resource, client) => {
            if (resource === this.registerUrl && client.clientId === ATTACH_CLIENT_ID)
              return {
                scope: SCOPE_REGISTER,
                audience: this.registerUrl,
                accessTokenTTL: REGISTER_TOKEN_TTL_SECONDS,
                accessTokenFormat: 'opaque',
              };
            if (resource === this.connectUrl && client.clientId !== ATTACH_CLIENT_ID)
              return {
                scope: SCOPE_CONNECT,
                audience: this.connectUrl,
                accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
                accessTokenFormat: 'jwt',
                jwt: { sign: { alg: 'ES256' } },
              };
            throw new errors.InvalidTarget();
          },
        },
      },
      renderError: async (ctx, out, error) =>
        asPage(
          ctx,
          this.o.views.error(
            out.error_description
              ? `${out.error}: ${out.error_description}`
              : String(out.error ?? error.message),
          ),
        ),
    };
    const provider = new Provider(this.issuer, config);
    // Behind a TLS terminator the request arrives as http: the library must still see the address people use.
    provider.proxy = true;
    // Token failures are on the audit chain of the runner they concern; nothing of the request goes with them.
    provider.on(
      'grant.error',
      (ctx: KoaContextWithOIDC, err: { error?: string; error_description?: string }) => {
        const id = (ctx.oidc?.client?.clientId ?? ctx.oidc?.params?.['client_id']) as
          string | undefined;
        if (id && id !== ATTACH_CLIENT_ID)
          void service
            .denied(id, 'runner.token.denied', {
              error: err.error ?? 'server_error',
              ...(err.error_description
                ? { description: String(err.error_description).slice(0, 200) }
                : {}),
            })
            .catch((e: unknown) => this.o.onError?.(e, 'runner-auth'));
      },
    );
    provider.on('grant.success', (ctx: KoaContextWithOIDC) => {
      const id = ctx.oidc?.client?.clientId;
      if (id && id !== ATTACH_CLIENT_ID)
        void service.touchToken(id).catch((e: unknown) => this.o.onError?.(e, 'runner-auth'));
    });
    provider.on('server_error', (_ctx: unknown, err: Error) =>
      this.o.onError?.(err, 'runner-auth'),
    );
    this.current = provider;
  }

  /** The RFC 8414 document. Built from what this server really serves, never copied from the library. */
  metadata(): Record<string, unknown> {
    const at = (p: string) => authUrl(this.issuer, p);
    return {
      issuer: this.issuer,
      authorization_endpoint: at(AUTH_PATHS.authorize),
      token_endpoint: at(AUTH_PATHS.token),
      jwks_uri: at(AUTH_PATHS.jwks),
      registration_endpoint: this.registerUrl,
      revocation_endpoint: at(AUTH_PATHS.revoke),
      device_authorization_endpoint: at(AUTH_PATHS.deviceAuthorization),
      scopes_supported: [SCOPE_REGISTER, SCOPE_CONNECT],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', DEVICE_GRANT, 'client_credentials'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'],
      token_endpoint_auth_signing_alg_values_supported: [...RUNNER_KEY_ALGS],
      revocation_endpoint_auth_methods_supported: ['private_key_jwt', 'none'],
      dpop_signing_alg_values_supported: [...RUNNER_KEY_ALGS],
      authorization_response_iss_parameter_supported: true,
      // Where a runner connects, and what it asks for: the audience of its access tokens (RFC 8707).
      krama_runner_resource: this.connectUrl,
      krama_key_rotation_endpoint: this.rotateUrl,
    };
  }

  /** The public keys, as served at the JWKS address and used to verify access tokens. */
  jwks() {
    return this.o.keys.publicJwks();
  }
}
