import type { webcrypto } from 'node:crypto';
import {
  API_BASE_PATH,
  type ActorRef,
  type OrgId,
  type OrgMembership,
  type OrgRole,
  type Principal,
} from '@kramahq/contract';
import {
  emailDomainOf,
  resolveSignIn,
  type IdGenerator,
  type IdentityDirectory,
  type IdentityUser,
  type SessionStorage,
  type SignInAttemptStorage,
  type SignInRefusal,
  type StoredConnection,
} from '@kramahq/engine';
import { importJWK } from 'jose';
import * as oidc from 'openid-client';
import type { ProxyConfig } from '@kramahq/gateway';
import { checkProviderUrl, providerFetch, type PrivateNetwork } from './egress.js';
import {
  DEFAULT_SESSION_TIMES,
  SessionStore,
  SIGN_IN_TTL_MS,
  SignInAttempts,
  parseCookies,
  sameSecret,
  serializeCookie,
  type Session,
  type SessionTimes,
} from './sessions.js';

/** Why a sign-in did not go through, as the app is told in `?signInError=`. Never more than this reaches the browser. */
export type SignInErrorCode =
  | 'sign_in_unavailable'
  | 'insecure_public_url'
  | 'no_connection'
  | 'ambiguous_connection'
  | 'busy'
  | 'provider_unreachable'
  | 'provider_error'
  | 'invalid_response'
  | 'expired'
  | SignInRefusal;

export class SignInError extends Error {
  constructor(
    readonly code: SignInErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = 'SignInError';
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A path in this app to return to after signing in: same origin only, so the parameter cannot send anyone elsewhere. */
export function safeReturnTo(raw: string | undefined): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return '/';
  return raw;
}

/** The public half of a JWK: everything but the private members. */
export function publicJwkOf(jwk: Record<string, unknown>): Record<string, unknown> {
  const { d, p, q, dp, dq, qi, k, oth, ...pub } = jwk;
  void [d, p, q, dp, dq, qi, k, oth];
  return pub;
}

/** Checks that a private JWK can sign (an asymmetric key with an `alg`). Throws a plain message otherwise. */
export async function checkPrivateJwk(jwk: Record<string, unknown>): Promise<void> {
  if (!['RSA', 'EC', 'OKP'].includes(String(jwk['kty'])))
    throw new Error('The private key must be an RSA, EC or OKP key');
  try {
    const key = await importJWK(jwk as Parameters<typeof importJWK>[0], String(jwk['alg']));
    if (key instanceof Uint8Array || (key as webcrypto.CryptoKey).type !== 'private')
      throw new Error('not private');
  } catch {
    throw new Error('The private key is not a usable private JWK for its alg');
  }
}

export interface IdentityServiceOptions {
  directory: IdentityDirectory;
  /** The address people reach this server at; the redirect URI is built from it. Sign-in is unavailable without one. */
  publicUrl?: string | undefined;
  ids: IdGenerator;
  session?: Partial<SessionTimes> | undefined;
  now?: () => number;
  /** Where sessions live. Default: this process's memory (one server, gone on restart); the server uses its database. */
  sessions?: SessionStorage | undefined;
  /** Where sign-in attempts live. Default: this process's memory. */
  attempts?: SignInAttemptStorage | undefined;
  /**
   * Let calls to providers reach loopback addresses: only when this server itself runs on loopback (a local install, a
   * provider on the same machine). Private, link-local and metadata addresses are refused whatever this says.
   */
  allowLoopbackProviders?: boolean | undefined;
  /** The outbound proxy for provider calls (issue #92). Default: none, straight to the provider. */
  providerProxy?: ProxyConfig | undefined;
  /** Private hosts and networks the operator lets provider calls reach (issue #115). Default: none. */
  privateNetwork?: PrivateNetwork | undefined;
  /** Told when a sign-in gives, changes or takes away a person's roles, for the organisation's audit record. */
  audit?:
    | ((
        orgId: OrgId,
        kind: string,
        actor: ActorRef,
        subject: { type: string; id: string },
        detail: Record<string, unknown>,
      ) => Promise<void>)
    | undefined;
  /** The `fetch` provider calls go through. Default: one with the address guard of `egress.ts`. */
  fetch?: typeof fetch | undefined;
}

/** The cookies, named for whether they can be `Secure` (then with the `__Host-` prefix, which pins them to this host). */
interface CookieNames {
  session: string;
  attempt: string;
}

/**
 * Krama as an OpenID Connect relying party (ADR-0038), for any standard provider by configuration: Discovery 1.0 metadata,
 * the authorization code flow with PKCE (S256), `state` and `nonce`, the `iss` response parameter (RFC 9207), ID tokens
 * checked against the provider's JWKS, one exact redirect URI, RP-initiated logout. The protocol work is done by
 * `openid-client`; this class keeps the sign-in attempts and the sessions (backend for frontend: tokens never leave the
 * server) and decides membership.
 */
export class IdentityService {
  readonly directory: IdentityDirectory;
  readonly sessions: SessionStore;
  readonly attempts: SignInAttempts;
  private readonly configs = new Map<
    string,
    { key: string; config: Promise<oidc.Configuration> }
  >();
  private readonly publicUrl: URL | undefined;
  private readonly fetch: typeof fetch;

  constructor(private readonly o: IdentityServiceOptions) {
    this.directory = o.directory;
    const now = o.now ?? Date.now;
    this.sessions = new SessionStore(
      { ...DEFAULT_SESSION_TIMES, ...(o.session ?? {}) },
      now,
      o.sessions,
    );
    this.attempts = new SignInAttempts(10_000, now, o.attempts);
    this.publicUrl = o.publicUrl ? new URL(o.publicUrl) : undefined;
    this.fetch =
      o.fetch ??
      providerFetch({
        allowLoopback: !!o.allowLoopbackProviders,
        ...(o.providerProxy ? { proxy: o.providerProxy } : {}),
        ...(o.privateNetwork ? { privateNetwork: o.privateNetwork } : {}),
      });
  }

  /**
   * Why Krama would refuse to call this issuer, judged from the URL alone (a literal private address, say); `undefined`
   * when it may try. Names are checked again, address by address, when a call connects.
   */
  issuerRefusal(issuer: string): string | undefined {
    try {
      checkProviderUrl(issuer, !!this.o.allowLoopbackProviders, this.o.privateNetwork);
      return undefined;
    } catch (e) {
      return (e as Error).message;
    }
  }

  /** Removes ended sessions and expired sign-in attempts. */
  async sweep(): Promise<{ sessions: number; attempts: number }> {
    return { sessions: await this.sessions.sweep(), attempts: await this.attempts.sweep() };
  }

  /** Cookies are `Secure` unless the app is served over plain http on loopback (local development). */
  get secure(): boolean {
    return this.publicUrl?.protocol !== 'http:';
  }

  get cookies(): CookieNames {
    return this.secure
      ? { session: '__Host-krama_session', attempt: '__Host-krama_signin' }
      : { session: 'krama_session', attempt: 'krama_signin' };
  }

  /** The one redirect URI to register with every provider. */
  get redirectUri(): string | undefined {
    return this.publicUrl
      ? `${this.publicUrl.origin}${this.publicUrl.pathname.replace(/\/+$/, '')}${API_BASE_PATH}/auth/callback`
      : undefined;
  }

  private get appRoot(): string {
    return `${this.publicUrl!.origin}${this.publicUrl!.pathname.replace(/\/+$/, '')}/`;
  }

  /** Why sign-in cannot run on this server, if it cannot. */
  private unusable(): SignInErrorCode | undefined {
    if (!this.publicUrl) return 'sign_in_unavailable';
    if (this.publicUrl.protocol === 'http:' && !LOOPBACK.has(this.publicUrl.hostname))
      return 'insecure_public_url';
    return undefined;
  }

  async available(): Promise<boolean> {
    return !this.unusable() && (await this.directory.hasConnections());
  }

  sessionCookie(value: string, maxAgeMs: number): string {
    return serializeCookie(this.cookies.session, value, {
      secure: this.secure,
      maxAge: maxAgeMs / 1000,
    });
  }

  /** The cookie that ties a provider's answer to the browser that started the sign-in. */
  attemptCookie(value: string): string {
    return serializeCookie(this.cookies.attempt, value, {
      secure: this.secure,
      maxAge: SIGN_IN_TTL_MS / 1000,
    });
  }

  clearCookie(name: string): string {
    return serializeCookie(name, '', { secure: this.secure, maxAge: 0 });
  }

  /** Forgets what was discovered about a connection's provider, after it changed or was removed. */
  forget(connectionId: string): void {
    this.configs.delete(connectionId);
  }

  // ---- Sign-in --------------------------------------------------------------------

  /** Picks the connection a sign-in goes through: by organisation (and connection), or by the domain of the address. */
  private async pick(q: {
    email?: string | undefined;
    org?: OrgId | undefined;
    connection?: string | undefined;
  }): Promise<StoredConnection> {
    const domain = q.email ? emailDomainOf(q.email) : undefined;
    let found: StoredConnection[];
    if (q.org) {
      found = (await this.directory.connections(q.org).list()).filter((c) => c.enabled);
      if (domain && !q.connection) found = found.filter((c) => c.allowedDomains.includes(domain));
    } else if (domain) found = await this.directory.connectionsForDomain(domain);
    else found = [];
    if (q.connection) found = found.filter((c) => c.id === q.connection);
    if (found.length === 0) throw new SignInError('no_connection');
    if (found.length > 1) throw new SignInError('ambiguous_connection');
    return found[0]!;
  }

  private configFor(c: StoredConnection): Promise<oidc.Configuration> {
    const key = `${c.updatedAt}|${c.issuer}|${c.clientId}|${c.clientAuth}`;
    const held = this.configs.get(c.id);
    if (held && held.key === key) return held.config;
    const config = (async () => {
      const auth =
        c.clientAuth === 'private_key_jwt'
          ? oidc.PrivateKeyJwt({
              key: (await importJWK(
                c.privateKeyJwk as Parameters<typeof importJWK>[0],
                String(c.privateKeyJwk?.['alg']),
              )) as webcrypto.CryptoKey,
              ...(typeof c.privateKeyJwk?.['kid'] === 'string'
                ? { kid: c.privateKeyJwk['kid'] }
                : {}),
            })
          : oidc.ClientSecretBasic(c.clientSecret);
      const issuer = new URL(c.issuer);
      // Plain http is accepted only for a provider on this machine (the contract refuses it elsewhere).
      const insecure = issuer.protocol === 'http:' && LOOPBACK.has(issuer.hostname);
      // Every call to the provider (Discovery, JWKS, token, UserInfo) goes through the address guard.
      return oidc.discovery(issuer, c.clientId, undefined, auth, {
        timeout: 10,
        [oidc.customFetch]: this.fetch as oidc.CustomFetch,
        ...(insecure ? { execute: [oidc.allowInsecureRequests] } : {}),
      });
    })();
    // A failed discovery is not kept, so the next sign-in tries again.
    config.catch(() => {
      if (this.configs.get(c.id)?.config === config) this.configs.delete(c.id);
    });
    this.configs.set(c.id, { key, config });
    return config;
  }

  /**
   * Starts a sign-in: returns the provider's authorization URL and the value of the cookie that ties the answer to this
   * browser.
   */
  async startSignIn(q: {
    email?: string | undefined;
    org?: OrgId | undefined;
    connection?: string | undefined;
    returnTo?: string | undefined;
  }): Promise<{ location: string; attemptCookie: string }> {
    const bad = this.unusable();
    if (bad) throw new SignInError(bad);
    const c = await this.pick(q);
    let config: oidc.Configuration;
    try {
      config = await this.configFor(c);
    } catch {
      throw new SignInError('provider_unreachable');
    }
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const cookie = await this.attempts.start({
      connectionId: c.id,
      orgId: c.orgId,
      state,
      nonce,
      codeVerifier,
      returnTo: safeReturnTo(q.returnTo),
    });
    if (!cookie) throw new SignInError('busy');
    const scopes = new Set(['openid', ...c.scopes]);
    const url = oidc.buildAuthorizationUrl(config, {
      response_type: 'code',
      redirect_uri: this.redirectUri!,
      scope: [...scopes].join(' '),
      code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: 'S256',
      state,
      nonce,
      ...(q.email ? { login_hint: q.email } : {}),
    });
    return { location: url.href, attemptCookie: cookie };
  }

  /**
   * Finishes a sign-in from the provider's answer (the query string the browser came back with) and the attempt cookie.
   * Returns the new session's cookie value and where to go.
   */
  async completeSignIn(
    search: string,
    attemptCookie: string | undefined,
  ): Promise<{ sessionCookie: string; session: Session; returnTo: string }> {
    const bad = this.unusable();
    if (bad) throw new SignInError(bad);
    // No attempt (no cookie, a used or an expired one): the answer was not asked for by this browser.
    const attempt = await this.attempts.take(attemptCookie);
    if (!attempt) throw new SignInError('expired');
    const c = await this.directory.connections(attempt.orgId).get(attempt.connectionId);
    if (!c || !c.enabled) throw new SignInError('no_connection');
    let config: oidc.Configuration;
    try {
      config = await this.configFor(c);
    } catch {
      throw new SignInError('provider_unreachable');
    }

    const current = new URL(this.redirectUri!);
    current.search = search;
    let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
    try {
      tokens = await oidc.authorizationCodeGrant(config, current, {
        pkceCodeVerifier: attempt.codeVerifier,
        expectedState: attempt.state,
        expectedNonce: attempt.nonce,
        idTokenExpected: true,
      });
    } catch (e) {
      if (e instanceof oidc.AuthorizationResponseError) throw new SignInError('provider_error');
      throw new SignInError('invalid_response');
    }
    const idClaims = tokens.claims();
    if (!idClaims) throw new SignInError('invalid_response');
    let claims: Record<string, unknown> = { ...idClaims };

    // Some providers put the address or the mapped claim in UserInfo only.
    const wants = [c.roleMapping?.claim, 'email'].filter((k): k is string => !!k);
    if (
      wants.some((k) => claims[k] === undefined) &&
      tokens.access_token &&
      config.serverMetadata().userinfo_endpoint
    ) {
      try {
        const info = await oidc.fetchUserInfo(config, tokens.access_token, idClaims.sub);
        claims = { ...info, ...claims };
      } catch {
        // UserInfo is a help, not a requirement: decide on what the ID token said.
      }
    }

    const issuer = idClaims.iss;
    const subject = idClaims.sub;
    const known = await this.directory.findUser(issuer, subject);
    const held = known
      ? (await this.directory.memberships(known.id)).find((m) => m.orgId === c.orgId)?.roles
      : undefined;
    const outcome = resolveSignIn(c, claims, held);
    if (!outcome.ok) {
      if (outcome.revoke && known) {
        await this.directory.setMembership(known.id, c.orgId, []);
        if (held?.length) await this.roleRecord(c, 'member.removed', known, held, []);
      }
      throw new SignInError(outcome.reason);
    }

    const at = new Date((this.o.now ?? Date.now)()).toISOString();
    const name =
      (typeof claims['name'] === 'string' && claims['name'].trim()) ||
      (typeof claims['preferred_username'] === 'string' && claims['preferred_username']) ||
      outcome.email;
    const user = {
      id: known?.id ?? this.o.ids.next('usr'),
      issuer,
      subject,
      name,
      email: outcome.email,
      createdAt: known?.createdAt ?? at,
      lastSignInAt: at,
    };
    await this.directory.putUser(user);
    await this.directory.setMembership(user.id, c.orgId, outcome.roles);
    // Most sign-ins change nothing, and only a change is on the record.
    if (!held?.length) await this.roleRecord(c, 'member.added', user, [], outcome.roles);
    else if ([...held].sort().join() !== [...outcome.roles].sort().join())
      await this.roleRecord(c, 'member.role_changed', user, held, outcome.roles);

    const { cookie, session } = await this.sessions.create({
      userId: user.id,
      connectionId: c.id,
      orgId: c.orgId,
      ...(tokens.id_token ? { idToken: tokens.id_token } : {}),
    });
    return { sessionCookie: cookie, session, returnTo: attempt.returnTo };
  }

  /** The provider's word changed a person's roles: nobody here did, so the server is who the record names. */
  private async roleRecord(
    c: StoredConnection,
    kind: string,
    user: { id: string; name: string },
    from: readonly OrgRole[],
    to: readonly OrgRole[],
  ): Promise<void> {
    await this.o.audit?.(
      c.orgId,
      kind,
      { type: 'system', id: 'sign-in' },
      { type: 'user', id: user.id },
      { name: user.name, from, to, connection: c.id },
    );
  }

  // ---- Sessions -------------------------------------------------------------------

  /** The live session named by a request's cookies, with the cookie value. */
  async sessionFor(
    cookieHeader: string | undefined,
  ): Promise<{ session: Session; cookie: string } | undefined> {
    const cookie = parseCookies(cookieHeader).get(this.cookies.session);
    const session = await this.sessions.get(cookie);
    return session && cookie ? { session, cookie } : undefined;
  }

  /** The attempt cookie of a request. */
  attemptCookieOf(cookieHeader: string | undefined): string | undefined {
    return parseCookies(cookieHeader).get(this.cookies.attempt);
  }

  /** Whether a request made with the session cookie carries the session's CSRF token. */
  csrfMatches(session: Session, header: string | string[] | undefined): boolean {
    return typeof header === 'string' && sameSecret(header, session.csrfToken);
  }

  /**
   * The principal a session stands for, read afresh from the directory, so a changed or revoked membership counts at
   * once. The organisation signed in through comes first.
   */
  async principalOf(session: Session): Promise<Principal | undefined> {
    const user = await this.directory.getUser(session.userId);
    if (!user) return undefined;
    return toPrincipal(session, user, await this.directory.memberships(user.id));
  }

  /**
   * The live session a request's cookies name and the principal it stands for: what authenticating a request made with
   * the cookie needs. On the database this is one transaction instead of three (issue #91); the principal is still read
   * afresh on every request, so a changed or revoked membership counts at once. `principal` is absent when the person no
   * longer exists.
   */
  async signedIn(
    cookieHeader: string | undefined,
  ): Promise<{ session: Session; cookie: string; principal?: Principal } | undefined> {
    const cookie = parseCookies(cookieHeader).get(this.cookies.session);
    const found = await this.sessions.getWithPerson(cookie);
    if (!found || !cookie) return undefined;
    const { session, person } = found;
    const principal = person
      ? person.user && toPrincipal(session, person.user, person.memberships)
      : await this.principalOf(session);
    return { session, cookie, ...(principal ? { principal } : {}) };
  }

  /**
   * Ends a session. Returns the provider's end-session URL (RP-initiated logout) when it has one, to sign out there too.
   */
  async signOut(cookie: string): Promise<string | undefined> {
    const session = await this.sessions.get(cookie);
    await this.sessions.delete(cookie);
    if (!session) return undefined;
    const c = await this.directory.connections(session.orgId).get(session.connectionId);
    if (!c) return undefined;
    try {
      const config = await this.configFor(c);
      if (!config.serverMetadata().end_session_endpoint) return undefined;
      return oidc.buildEndSessionUrl(config, {
        post_logout_redirect_uri: this.appRoot,
        ...(session.idToken ? { id_token_hint: session.idToken } : {}),
      }).href;
    } catch {
      return undefined;
    }
  }
}

/** A person and their memberships as a principal, the organisation signed in through first. */
function toPrincipal(
  session: Session,
  user: IdentityUser,
  memberships: OrgMembership[],
): Principal {
  const sorted = [...memberships].sort(
    (a, b) => Number(b.orgId === session.orgId) - Number(a.orgId === session.orgId),
  );
  return {
    id: user.id,
    name: user.name,
    ...(user.email ? { email: user.email } : {}),
    memberships: sorted,
    permissions: [],
  };
}
