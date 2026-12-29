/**
 * Sign-in end to end (ADR-0038) against a real OpenID Connect provider running in the test (panva's `oidc-provider`):
 * Discovery, the authorization code flow with PKCE, `state`, `nonce` and `iss`, the session cookie, roles per
 * organisation, claim mapping, logout, and the answers that must be refused. The browser is a small cookie jar that
 * follows redirects; Krama is reached with `inject`, the provider over real HTTP.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, ORG_LOCAL } from '@kramahq/contract';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair } from 'jose';
import Provider, { type Configuration } from 'oidc-provider';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { IdentityService } from '../src/identity/service.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const V1 = API_BASE_PATH;
const KRAMA = 'https://krama.example';
const CALLBACK = `${KRAMA}${V1}/auth/callback`;
const ORG_ACME = 'org_acme';
/** Generated for this run only; a test value of the test provider, never a real credential. */
const LOCAL_CLIENT_SECRET = `local-${Math.random().toString(36).slice(2)}-${Date.now()}`;

/** The people the test provider knows. Change a person's claims to change what the next sign-in says. */
const accounts: Record<string, Record<string, unknown>> = {
  ana: { email: 'ana@example.com', email_verified: true, name: 'Ana', groups: [] },
  carol: {
    email: 'carol@shared.test',
    email_verified: true,
    name: 'Carol',
    groups: ['krama-ops'],
  },
  dave: { email: 'dave@example.com', email_verified: true, name: 'Dave', groups: ['krama-admins'] },
  eve: { email: 'eve@elsewhere.org', email_verified: true, name: 'Eve', groups: [] },
  unverified: { email: 'una@example.com', email_verified: false, name: 'Una', groups: [] },
  /** Providers that say nothing about verification: no `email_verified` claim at all. */
  silent: { email: 'sid@example.com', name: 'Sid', groups: [] },
  quiet: { email: 'quinn@acme.test', name: 'Quinn', groups: [] },
  unverifiedAcme: { email: 'uma@acme.test', email_verified: false, name: 'Uma', groups: [] },
};
/** Who signs in at the provider's login step. */
let loginAs = 'ana';

let idp: Server;
let issuer: string;
let home: string;
let krama: Krama;
let app: FastifyInstance;

// ---- A browser -------------------------------------------------------------------

interface Answer {
  status: number;
  location?: string;
  setCookies: string[];
  body: string;
}

class Browser {
  readonly jar = new Map<string, Map<string, string>>();
  /** The Krama server this browser reaches (default: the one under test); replicas share one address. */
  via?: FastifyInstance;

  private store(host: string, setCookies: string[]) {
    const jar = this.jar.get(host) ?? new Map<string, string>();
    for (const c of setCookies) {
      const [pair, ...attrs] = c.split(';').map((s) => s.trim());
      const i = pair!.indexOf('=');
      const name = pair!.slice(0, i);
      const value = pair!.slice(i + 1);
      const gone = attrs.some((a) => /^max-age=0$/i.test(a)) || value === '';
      if (gone) jar.delete(name);
      else jar.set(name, value);
    }
    this.jar.set(host, jar);
  }

  cookieHeader(host: string): string {
    return [...(this.jar.get(host) ?? new Map()).entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  cookie(name: string): string | undefined {
    return this.jar.get(new URL(KRAMA).host)?.get(name);
  }

  async get(href: string): Promise<Answer> {
    const url = new URL(href, KRAMA);
    const cookie = this.cookieHeader(url.host);
    if (url.origin === KRAMA) {
      const res = await (this.via ?? app).inject({
        method: 'GET',
        url: `${url.pathname}${url.search}`,
        headers: { host: '127.0.0.1:4747', ...(cookie ? { cookie } : {}) },
      });
      const raw = res.headers['set-cookie'];
      const setCookies = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
      this.store(url.host, setCookies);
      return {
        status: res.statusCode,
        ...(res.headers.location ? { location: String(res.headers.location) } : {}),
        setCookies,
        body: res.body,
      };
    }
    const res = await fetch(url, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    const setCookies = res.headers.getSetCookie();
    this.store(url.host, setCookies);
    const location = res.headers.get('location');
    return {
      status: res.status,
      ...(location ? { location: new URL(location, url).href } : {}),
      setCookies,
      body: await res.text(),
    };
  }

  /** Follows redirects at the provider until it sends the browser back to Krama's redirect URI. */
  async throughProvider(href: string): Promise<string> {
    let next = href;
    for (let i = 0; i < 10; i++) {
      const r = await this.get(next);
      if (!r.location)
        throw new Error(`The provider stopped at ${r.status}: ${r.body.slice(0, 300)}`);
      if (r.location.startsWith(KRAMA)) return r.location;
      next = r.location;
    }
    throw new Error('Too many redirects at the provider');
  }

  /** Calls Krama's API with this browser's cookies (and whatever headers the app adds). */
  api(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    headers: Record<string, string> = {},
    payload?: object,
  ) {
    const cookie = this.cookieHeader(new URL(KRAMA).host);
    return (this.via ?? app).inject({
      method,
      url: `${V1}${path}`,
      headers: {
        host: '127.0.0.1:4747',
        ...(cookie ? { cookie } : {}),
        ...(payload ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(payload ? { payload } : {}),
    });
  }
}

interface Flow {
  browser: Browser;
  /** The authorization request Krama sent the browser to. */
  authorize: URL;
  /** Krama's last answer: the end of the callback. */
  end: Answer;
}

/**
 * Signs `who` in through Krama: start, the provider's login, the callback. `tamperRequest` changes the authorization
 * request on its way to the provider, `tamperAnswer` the provider's answer on its way back.
 */
async function signIn(
  who: string,
  start: string,
  o: {
    browser?: Browser;
    tamperRequest?: (u: URL) => void;
    tamperAnswer?: (u: URL) => void;
  } = {},
): Promise<Flow> {
  loginAs = who;
  const browser = o.browser ?? new Browser();
  const first = await browser.get(start);
  expect(first.status, first.body).toBe(303);
  const authorize = new URL(first.location!, KRAMA);
  if (!authorize.href.startsWith(issuer)) return { browser, authorize, end: first };
  o.tamperRequest?.(authorize);
  const back = new URL(await browser.throughProvider(authorize.href));
  o.tamperAnswer?.(back);
  const end = await browser.get(back.href);
  return { browser, authorize, end };
}

const errorOf = (a: Answer) =>
  a.location ? new URL(a.location, KRAMA).searchParams.get('signInError') : null;

const csrfOf = async (b: Browser): Promise<string> => {
  const s = await b.api('GET', '/auth/session');
  expect(s.json()).toMatchObject({ authenticated: true, method: 'session' });
  return s.json().csrfToken as string;
};

// ---- The provider and Krama ---------------------------------------------------------

beforeAll(async () => {
  // The provider listens first, so its issuer (with the port) is known.
  let handler: (
    req: Parameters<Parameters<typeof createServer>[0]>[0],
    res: Parameters<Parameters<typeof createServer>[0]>[1],
  ) => void = () => {};
  idp = createServer((req, res) => handler(req, res));
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

  const signing = await generateKeyPair('RS256', { extractable: true });
  const acmeKey = await generateKeyPair('ES256', { extractable: true });
  const acmePrivate = { ...(await exportJWK(acmeKey.privateKey)), alg: 'ES256', kid: 'acme-1' };
  const acmePublic = { ...(await exportJWK(acmeKey.publicKey)), alg: 'ES256', kid: 'acme-1' };

  const config: Configuration = {
    clients: [
      {
        client_id: 'krama-local',
        client_secret: LOCAL_CLIENT_SECRET,
        redirect_uris: [CALLBACK],
        post_logout_redirect_uris: [`${KRAMA}/`],
        token_endpoint_auth_method: 'client_secret_basic',
      },
      {
        client_id: 'krama-acme',
        redirect_uris: [CALLBACK],
        post_logout_redirect_uris: [`${KRAMA}/`],
        token_endpoint_auth_method: 'private_key_jwt',
        token_endpoint_auth_signing_alg: 'ES256',
        jwks: { keys: [acmePublic] },
      },
    ],
    jwks: {
      keys: [{ ...(await exportJWK(signing.privateKey)), alg: 'RS256', use: 'sig', kid: 'idp-1' }],
    },
    cookies: { keys: ['test-provider-cookie-key'] },
    claims: {
      openid: ['sub'],
      email: ['email', 'email_verified'],
      profile: ['name'],
      groups: ['groups'],
    },
    pkce: { required: () => true },
    features: { devInteractions: { enabled: false } },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    findAccount: async (_ctx, sub) =>
      accounts[sub]
        ? { accountId: sub, claims: async () => ({ sub, ...accounts[sub] }) }
        : undefined,
    // The test provider grants what is asked; consent is not what is tested here.
    loadExistingGrant: async (ctx) => {
      const { Grant } = ctx.oidc.provider;
      const id = ctx.oidc.session!.grantIdFor(ctx.oidc.client!.clientId);
      if (id) return Grant.find(id);
      const grant = new Grant({
        clientId: ctx.oidc.client!.clientId,
        accountId: ctx.oidc.session!.accountId!,
      });
      grant.addOIDCScope('openid email profile groups');
      await grant.save();
      ctx.oidc.session!.grantIdFor(ctx.oidc.client!.clientId, grant.jti);
      return grant;
    },
  };
  const provider = new Provider(issuer, config);
  const callback = provider.callback();
  handler = (req, res) => {
    if (req.url?.startsWith('/interaction/')) {
      void provider
        .interactionFinished(
          req,
          res,
          { login: { accountId: loginAs } },
          { mergeWithLastSubmission: false },
        )
        .catch((e: Error) => {
          res.statusCode = 500;
          res.end(e.message);
        });
      return;
    }
    void callback(req, res);
  };

  home = mkdtempSync(join(tmpdir(), 'krama-sign-in-'));
  const keyFile = join(home, 'acme-key.json');
  writeFileSync(keyFile, JSON.stringify(acmePrivate));
  const identityFile = join(home, 'identity.json');
  writeFileSync(
    identityFile,
    JSON.stringify({
      connections: [
        {
          id: 'idp_local',
          orgId: ORG_LOCAL,
          name: 'Example',
          issuer,
          clientId: 'krama-local',
          clientAuth: 'client_secret_basic',
          clientSecretEnv: 'KRAMA_TEST_LOCAL_SECRET',
          scopes: ['openid', 'email', 'profile', 'groups'],
          allowedDomains: ['example.com', 'shared.test'],
          defaultRole: 'viewer',
          roleMapping: {
            claim: 'groups',
            values: { 'krama-ops': 'operator', 'krama-admins': 'admin' },
          },
        },
        {
          id: 'idp_acme',
          orgId: ORG_ACME,
          name: 'Acme',
          issuer,
          clientId: 'krama-acme',
          clientAuth: 'private_key_jwt',
          privateKeyFile: keyFile,
          allowedDomains: ['acme.test', 'shared.test'],
          defaultRole: 'requester',
          // Acme's provider does not send email_verified; Acme opts in to trusting it for its own domains.
          trustUnverifiedEmail: true,
        },
      ],
    }),
  );

  ({ krama, app } = await startKrama());
}, 60_000);

/** Starts Krama on the test's home (its database, identity file and key), as a server process would. */
async function startKrama(): Promise<{ krama: Krama; app: FastifyInstance }> {
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  const k = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    backends,
  });
  const serverConfig = loadConfig({
    argv: ['--home', home, '--token', TOKEN, '--port', '0', '--public-url', KRAMA],
    env: { KRAMA_TEST_LOCAL_SECRET: LOCAL_CLIENT_SECRET },
  });
  const a = await buildApi({
    krama: k,
    config: serverConfig,
    validateResponses: true,
    autoStartRuns: false,
  });
  await a.ready();
  return { krama: k, app: a };
}

afterAll(async () => {
  await app?.close();
  await krama?.close();
  await new Promise<void>((r) => (idp ? idp.close(() => r()) : r()));
  rmSync(home, { recursive: true, force: true });
});

// ---- The tests ----------------------------------------------------------------------

describe('signing in with an OpenID Connect provider', () => {
  it('offers sign-in once a provider is configured', async () => {
    const caps = await app.inject({
      method: 'GET',
      url: `${V1}/capabilities`,
      headers: { host: '127.0.0.1' },
    });
    expect(caps.json().features.auth.signIn).toBe(true);
    const s = await new Browser().api('GET', '/auth/session');
    expect(s.json()).toEqual({ authenticated: false, signInAvailable: true });
  });

  it('runs the authorization code flow with PKCE, state and nonce, and hands the browser only a session cookie', async () => {
    const { browser, authorize, end } = await signIn(
      'ana',
      `${V1}/auth/sign-in?email=ana@example.com&returnTo=/runs`,
    );
    // The request Krama made, from the provider's Discovery metadata.
    expect(authorize.origin + authorize.pathname).toBe(`${issuer}/auth`);
    const p = authorize.searchParams;
    expect(p.get('response_type')).toBe('code');
    expect(p.get('client_id')).toBe('krama-local');
    expect(p.get('redirect_uri')).toBe(CALLBACK);
    expect(p.get('code_challenge_method')).toBe('S256');
    expect(p.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.get('state')).toBeTruthy();
    expect(p.get('nonce')).toBeTruthy();
    expect(p.get('login_hint')).toBe('ana@example.com');
    expect(p.get('scope')!.split(' ')).toEqual(
      expect.arrayContaining(['openid', 'email', 'groups']),
    );

    // Back in the app where it asked to be, with a session cookie and nothing else.
    expect(end.status).toBe(303);
    expect(end.location).toBe('/runs');
    const session = end.setCookies.find((c) => c.startsWith('__Host-krama_session='))!;
    expect(session).toMatch(/; Path=\//);
    expect(session).toMatch(/; HttpOnly/);
    expect(session).toMatch(/; SameSite=Lax/);
    expect(session).toMatch(/; Secure/);
    expect(end.setCookies.find((c) => c.startsWith('__Host-krama_signin='))).toMatch(/Max-Age=0/);
    expect(end.body).toBe('');
    for (const c of end.setCookies) expect(c).not.toMatch(/eyJ/); // no JWT goes to the browser

    // The session is who signed in, in the connection's organisation, with the default role.
    const me = await browser.api('GET', '/me');
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      name: 'Ana',
      email: 'ana@example.com',
      orgId: ORG_LOCAL,
      roles: ['viewer'],
      organizations: [{ orgId: ORG_LOCAL, roles: ['viewer'] }],
    });
    expect(me.json().id).toMatch(/^usr_/);
    expect(me.body).not.toMatch(/eyJ/);
    const s = await browser.api('GET', '/auth/session');
    expect(s.json()).toMatchObject({
      authenticated: true,
      method: 'session',
      signInAvailable: true,
    });
  });

  it('checks roles per organisation, and switches organisation per request', async () => {
    // Carol's address domain is taken by two organisations: the address alone cannot choose.
    const ambiguous = await signIn('carol', `${V1}/auth/sign-in?email=carol@shared.test`);
    expect(errorOf(ambiguous.end)).toBe('ambiguous_connection');

    // At each organisation's own address she gets in: an operator by her group at org_local, the default at Acme
    // (whose connection authenticates with private_key_jwt).
    const local = await signIn('carol', `${V1}/orgs/${ORG_LOCAL}/sign-in`);
    expect(local.end.location).toBe('/');
    const { browser } = await signIn('carol', `${V1}/orgs/${ORG_ACME}/sign-in`, {
      browser: local.browser,
    });
    const me = (org?: string) => browser.api('GET', '/me', org ? { 'x-krama-org': org } : {});
    expect((await me()).json()).toMatchObject({
      orgId: ORG_ACME,
      roles: ['requester'],
      organizations: [
        { orgId: ORG_ACME, roles: ['requester'] },
        { orgId: ORG_LOCAL, roles: ['operator'] },
      ],
    });
    expect((await me(ORG_LOCAL)).json()).toMatchObject({ orgId: ORG_LOCAL, roles: ['operator'] });
    expect((await me('org_other')).statusCode).toBe(403);

    // An operator's route: refused where she is a requester, let through (to a missing run) where she is an operator.
    const csrf = await csrfOf(browser);
    const restart = (org: string) =>
      browser.api(
        'POST',
        '/runs/run_none/phases/p1/restart',
        { 'x-krama-org': org, 'x-krama-csrf': csrf },
        {},
      );
    expect((await restart(ORG_ACME)).statusCode).toBe(403);
    expect((await restart(ORG_LOCAL)).statusCode).not.toBe(403);
    // Neither makes her an admin.
    expect(
      (await browser.api('GET', '/identity/connections', { 'x-krama-org': ORG_LOCAL })).statusCode,
    ).toBe(403);
  });

  it('maps provider groups to roles at every sign-in', async () => {
    const first = await signIn('dave', `${V1}/auth/sign-in?email=dave@example.com`);
    expect((await first.browser.api('GET', '/me')).json().roles).toEqual(['admin']);
    const list = await first.browser.api('GET', '/identity/connections');
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((c: { id: string }) => c.id)).toEqual(['idp_local']);

    // The provider takes him out of the group: the next sign-in gives the default role, and the old session loses
    // admin at once too, since roles are read afresh on every request.
    accounts['dave']!['groups'] = [];
    const again = await signIn('dave', `${V1}/auth/sign-in?email=dave@example.com`);
    expect((await again.browser.api('GET', '/me')).json().roles).toEqual(['viewer']);
    expect((await first.browser.api('GET', '/identity/connections')).statusCode).toBe(403);
  });

  it('protects requests made with the cookie against cross-site forgery', async () => {
    const { browser } = await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`);
    const csrf = await csrfOf(browser);
    // A viewer may ask for an event ticket; what matters here is whether the request is let through at all.
    expect((await browser.api('POST', '/events/tickets')).statusCode).toBe(403);
    expect(
      (await browser.api('POST', '/events/tickets', { 'x-krama-csrf': 'wrong' })).statusCode,
    ).toBe(403);
    expect(
      (
        await browser.api('POST', '/events/tickets', {
          'x-krama-csrf': csrf,
          origin: 'https://evil.example',
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await browser.api('POST', '/events/tickets', { 'x-krama-csrf': csrf, origin: KRAMA }))
        .statusCode,
    ).toBe(201);
    // Reading needs no token.
    expect((await browser.api('GET', '/me')).statusCode).toBe(200);
  });

  it('signs out here and at the provider (RP-initiated logout)', async () => {
    const { browser } = await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`);
    const csrf = await csrfOf(browser);
    const stale = browser.cookie('__Host-krama_session')!;
    expect((await browser.api('POST', '/auth/sign-out')).statusCode).toBe(403);
    const out = await browser.api('POST', '/auth/sign-out', { 'x-krama-csrf': csrf });
    expect(out.statusCode).toBe(200);
    const to = new URL(out.json().redirectTo);
    expect(to.origin + to.pathname).toBe(`${issuer}/session/end`);
    expect(to.searchParams.get('post_logout_redirect_uri')).toBe(`${KRAMA}/`);
    expect(to.searchParams.get('id_token_hint')).toMatch(/^eyJ/);
    expect(String(out.headers['set-cookie'])).toMatch(/^__Host-krama_session=; .*Max-Age=0/);
    // The provider accepts the logout request.
    expect((await browser.get(to.href)).status).toBe(200);
    // The old cookie is worth nothing now.
    const replay = await app.inject({
      method: 'GET',
      url: `${V1}/me`,
      headers: { host: '127.0.0.1', cookie: `__Host-krama_session=${stale}` },
    });
    expect(replay.statusCode).toBe(401);
  });

  describe('refuses an answer it did not ask for or cannot trust', () => {
    const refused = async (flow: Flow, code: string) => {
      expect(flow.end.status).toBe(303);
      expect(errorOf(flow.end)).toBe(code);
      expect(flow.end.setCookies.some((c) => /krama_session=[^;]/.test(c))).toBe(false);
      expect((await flow.browser.api('GET', '/me')).statusCode).toBe(401);
    };

    it('a wrong state', async () => {
      await refused(
        await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`, {
          tamperAnswer: (u) => u.searchParams.set('state', 'forged'),
        }),
        'invalid_response',
      );
    });

    it('a wrong issuer in the answer (RFC 9207)', async () => {
      await refused(
        await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`, {
          tamperAnswer: (u) => u.searchParams.set('iss', 'https://evil.example'),
        }),
        'invalid_response',
      );
    });

    it('an answer without the issuer, from a provider that promises one', async () => {
      await refused(
        await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`, {
          tamperAnswer: (u) => u.searchParams.delete('iss'),
        }),
        'invalid_response',
      );
    });

    it('an ID token with another nonce', async () => {
      await refused(
        await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`, {
          tamperRequest: (u) => u.searchParams.set('nonce', 'not-the-one-krama-sent'),
        }),
        'invalid_response',
      );
    });

    it('a code exchanged without the PKCE verifier it was issued for', async () => {
      await refused(
        await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`, {
          tamperRequest: (u) => u.searchParams.set('code_challenge', 'A'.repeat(43)),
        }),
        'invalid_response',
      );
    });

    it('an answer brought by another browser, or brought twice', async () => {
      let answer = '';
      const flow = await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`, {
        tamperAnswer: (u) => void (answer = u.href),
      });
      expect(flow.end.location).toBe('/');
      expect(errorOf(await new Browser().get(answer))).toBe('expired');
      expect(errorOf(await flow.browser.get(answer))).toBe('expired');
    });

    it('a person from a domain the connection does not take, or with an unverified address', async () => {
      await refused(await signIn('eve', `${V1}/orgs/${ORG_LOCAL}/sign-in`), 'domain_not_allowed');
      await refused(
        await signIn('unverified', `${V1}/orgs/${ORG_LOCAL}/sign-in`),
        'email_unverified',
      );
    });

    it('an address the provider does not say is verified, unless the connection opts in', async () => {
      // org_local's connection does not opt in: a provider that sends no email_verified is not taken at its word.
      await refused(
        await signIn('silent', `${V1}/orgs/${ORG_LOCAL}/sign-in`),
        'email_verification_unknown',
      );
      // Acme's does, so the same silence lets Quinn in there ...
      const quinn = await signIn('quiet', `${V1}/orgs/${ORG_ACME}/sign-in`);
      expect(quinn.end.location).toBe('/');
      expect((await quinn.browser.api('GET', '/me')).json()).toMatchObject({
        email: 'quinn@acme.test',
        orgId: ORG_ACME,
      });
      // ... but an address the provider marks unverified is refused even there.
      await refused(
        await signIn('unverifiedAcme', `${V1}/orgs/${ORG_ACME}/sign-in`),
        'email_unverified',
      );
    });

    it('an address no organisation takes', async () => {
      const flow = await signIn('ana', `${V1}/auth/sign-in?email=ana@nowhere.test`);
      expect(errorOf(flow.end)).toBe('no_connection');
    });

    it('a return address on another site', async () => {
      const flow = await signIn(
        'ana',
        `${V1}/auth/sign-in?email=ana@example.com&returnTo=//evil.example/x`,
      );
      expect(flow.end.location).toBe('/');
    });
  });

  it('keeps the static token working unchanged, as an admin of the built-in organisation', async () => {
    const me = await app.inject({
      method: 'GET',
      url: `${V1}/me`,
      headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` },
    });
    expect(me.json()).toMatchObject({ id: 'u_local', orgId: ORG_LOCAL, roles: ['admin'] });
    const s = await app.inject({
      method: 'GET',
      url: `${V1}/auth/session`,
      headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` },
    });
    expect(s.json()).toEqual({ authenticated: true, method: 'token', signInAvailable: true });
    // A token request needs no CSRF header: a browser does not send the token on its own.
    const t = await app.inject({
      method: 'POST',
      url: `${V1}/events/tickets`,
      headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` },
    });
    expect(t.statusCode).toBe(201);
  });
});

describe('provider connections through the API', () => {
  const admin = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
    app.inject({
      method,
      url: `${V1}${path}`,
      headers: {
        host: '127.0.0.1',
        authorization: `Bearer ${TOKEN}`,
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload ? { payload } : {}),
    });

  it('creates, shows without the secret, changes and removes a connection', async () => {
    const secret = `s-${Date.now()}-placeholder`;
    const created = await admin('POST', '/identity/connections', {
      name: 'Okta',
      issuer: 'https://login.example.com',
      clientId: 'krama-web',
      clientAuth: 'client_secret_basic',
      clientSecret: secret,
      allowedDomains: ['example.net'],
      defaultRole: 'viewer',
    });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(secret);
    const c = created.json();
    expect(c).toMatchObject({
      orgId: ORG_LOCAL,
      credentialSet: true,
      source: 'api',
      enabled: true,
      trustUnverifiedEmail: false,
    });
    // The secret is kept encrypted; reading it back through the API still shows only that one is set.
    expect((await admin('GET', `/identity/connections/${c.id}`)).json()).toMatchObject({
      credentialSet: true,
    });
    const trusting = await admin('PATCH', `/identity/connections/${c.id}`, {
      trustUnverifiedEmail: true,
    });
    expect(trusting.json().trustUnverifiedEmail).toBe(true);
    expect(c.id).toMatch(/^idp_/);

    const changed = await admin('PATCH', `/identity/connections/${c.id}`, {
      defaultRole: null,
      roleMapping: { claim: 'roles', values: { Admins: 'admin' } },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().defaultRole).toBeUndefined();
    expect(changed.json().credentialSet).toBe(true);
    expect(changed.body).not.toContain(secret);

    // Switching to private_key_jwt needs a key; with one, only its public half is shown.
    expect(
      (await admin('PATCH', `/identity/connections/${c.id}`, { clientAuth: 'private_key_jwt' }))
        .statusCode,
    ).toBe(422);
    const key = await generateKeyPair('ES256', { extractable: true });
    const jwk = { ...(await exportJWK(key.privateKey)), alg: 'ES256', kid: 'k1' };
    const pk = await admin('PATCH', `/identity/connections/${c.id}`, {
      clientAuth: 'private_key_jwt',
      privateKeyJwk: jwk,
    });
    expect(pk.statusCode).toBe(200);
    expect(pk.json().publicJwk).toMatchObject({ kty: 'EC', kid: 'k1' });
    expect(pk.json().publicJwk.d).toBeUndefined();
    expect(pk.body).not.toContain(jwk.d!);
    const symmetric = await admin('PATCH', `/identity/connections/${c.id}`, {
      privateKeyJwk: { kty: 'oct', alg: 'HS256', d: 'x', k: 'abc' },
    });
    expect(symmetric.statusCode).toBe(422);

    expect((await admin('DELETE', `/identity/connections/${c.id}`)).statusCode).toBe(204);
    expect((await admin('GET', `/identity/connections/${c.id}`)).statusCode).toBe(404);
  });

  it('leaves connections from the identity file to the file', async () => {
    expect((await admin('GET', '/identity/connections/idp_local')).json()).toMatchObject({
      source: 'config',
      credentialSet: true,
    });
    expect(
      (await admin('PATCH', '/identity/connections/idp_local', { name: 'x' })).statusCode,
    ).toBe(409);
    expect((await admin('DELETE', '/identity/connections/idp_local')).statusCode).toBe(409);
    // Another organisation's connection is not there at all.
    expect((await admin('GET', '/identity/connections/idp_acme')).statusCode).toBe(404);
  });

  it('refuses a connection to an issuer Krama would never call', async () => {
    for (const issuer of [
      'https://169.254.169.254',
      'https://10.0.0.1',
      'https://[fd00:ec2::254]',
    ]) {
      const r = await admin('POST', '/identity/connections', {
        name: 'x',
        issuer,
        clientId: 'c',
        clientAuth: 'client_secret_basic',
        clientSecret: 'placeholder',
        allowedDomains: ['example.net'],
      });
      expect(r.statusCode, issuer).toBe(422);
      expect(r.json().errors[0].field).toBe('issuer');
    }
  });

  it('records a provider connection made, changed and removed, and never its secret', async () => {
    const made = await admin('POST', '/identity/connections', {
      name: 'Audited',
      issuer: 'https://login.example.com',
      clientId: 'c',
      clientAuth: 'client_secret_basic',
      clientSecret: 'first-value-of-it',
      allowedDomains: ['audited.example'],
    });
    expect(made.statusCode, made.body).toBe(201);
    const { id } = made.json() as { id: string };
    const patched = await admin('PATCH', `/identity/connections/${id}`, {
      clientSecret: 'second-value-of-it',
      defaultRole: 'admin',
    });
    expect(patched.statusCode, patched.body).toBe(200);
    await admin('DELETE', `/identity/connections/${id}`);
    const records = [];
    for (const what of ['created', 'updated', 'deleted']) {
      const r = await admin('GET', `/audit?action=identity_connection.${what}`);
      records.push(
        r.json().items.find((x: { subject: { id: string } }) => x.subject.id === id)?.detail,
      );
    }
    expect(records).toMatchObject([
      { name: 'Audited', issuer: 'https://login.example.com' },
      { changed: ['clientSecret', 'defaultRole'], defaultRole: 'admin' },
      { name: 'Audited' },
    ]);
    expect(JSON.stringify(records)).not.toContain('value-of-it');
  });

  it('refuses a connection to a provider over plain http elsewhere than loopback', async () => {
    const r = await admin('POST', '/identity/connections', {
      name: 'x',
      issuer: 'http://login.example.com',
      clientId: 'c',
      clientAuth: 'client_secret_basic',
      clientSecret: 'placeholder',
      allowedDomains: ['example.net'],
    });
    expect(r.statusCode).toBe(422);
  });
});

describe('people and roles through the API', () => {
  it('lists the people, changes a role at once, and keeps the last administrator', async () => {
    accounts['dave']!['groups'] = ['krama-admins'];
    const dave = (await signIn('dave', `${V1}/auth/sign-in?email=dave@example.com`)).browser;
    const ana = (await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`)).browser;
    const daveCsrf = { 'x-krama-csrf': await csrfOf(dave) };
    const anaCsrf = { 'x-krama-csrf': await csrfOf(ana) };

    // Only an administrator sees the people.
    expect((await ana.api('GET', '/members')).statusCode).toBe(403);
    const listed = (await dave.api('GET', '/members')).json().items as Array<{
      userId: string;
      name: string;
      email?: string;
      role: string;
      you: boolean;
    }>;
    const meDave = listed.find((m) => m.name === 'Dave')!;
    const meAna = listed.find((m) => m.name === 'Ana')!;
    expect(meDave).toMatchObject({ email: 'dave@example.com', role: 'admin', you: true });
    expect(meAna).toMatchObject({ role: 'viewer', you: false });

    // A viewer cannot change anyone; an administrator can, and the change counts on the very next request.
    const set = (b: Browser, csrf: object, userId: string, role: string) =>
      b.api('PATCH', `/members/${userId}`, csrf, { role });
    expect((await set(ana, anaCsrf, meAna.userId, 'admin')).statusCode).toBe(403);
    const promoted = await set(dave, daveCsrf, meAna.userId, 'operator');
    expect(promoted.statusCode, promoted.body).toBe(200);
    expect(promoted.json()).toMatchObject({ userId: meAna.userId, role: 'operator', you: false });
    expect((await ana.api('GET', '/me')).json().roles).toEqual(['operator']);
    expect((await set(dave, daveCsrf, 'usr_nobody', 'viewer')).statusCode).toBe(404);
    expect((await set(dave, daveCsrf, meAna.userId, 'superuser')).statusCode).toBe(422);

    // Everyone else who administers is stepped down; the last one cannot be.
    for (const m of listed)
      if (m.userId !== meDave.userId && m.role === 'admin')
        await set(dave, daveCsrf, m.userId, 'viewer');
    const last = await set(dave, daveCsrf, meDave.userId, 'viewer');
    expect(last.statusCode).toBe(409);
    expect((await dave.api('GET', '/members')).statusCode).toBe(200);

    // With a second administrator the first may step down, and then loses the page.
    expect((await set(dave, daveCsrf, meAna.userId, 'admin')).statusCode).toBe(200);
    expect((await set(dave, daveCsrf, meDave.userId, 'viewer')).statusCode).toBe(200);
    expect((await dave.api('GET', '/members')).statusCode).toBe(403);
    expect((await set(ana, anaCsrf, meAna.userId, 'viewer')).statusCode).toBe(409);

    // Each change is on the record, with who made it; the refused ones are not.
    const audit = (await ana.api('GET', '/audit?action=member.role_changed')).json().items as {
      actor: { id: string };
      subject: { id: string };
      detail: { from: string[]; to: string[] };
    }[];
    const ofAna = audit.filter((r) => r.subject.id === meAna.userId);
    expect(ofAna.map((r) => [r.actor.id, r.detail.from, r.detail.to])).toEqual([
      [meDave.userId, ['operator'], ['admin']],
      [meDave.userId, ['viewer'], ['operator']],
    ]);
    const added = (await ana.api('GET', '/audit?action=member.added')).json().items as {
      subject: { id: string };
    }[];
    // Once, at the first sign-in, however often they signed in since.
    expect(added.filter((r) => r.subject.id === meDave.userId)).toHaveLength(1);
  });
});

/** Restarts and a second server take seconds: they run with KRAMA_SLOW_TESTS=1, as CI and releases do. */
describe.skipIf(process.env.KRAMA_SLOW_TESTS !== '1')('sessions in the database', () => {
  it('outlive a restart of the server on the same database', async () => {
    const { browser } = await signIn('ana', `${V1}/auth/sign-in?email=ana@example.com`);
    const before = (await browser.api('GET', '/me')).json();
    expect(before.email).toBe('ana@example.com');
    const csrf = await csrfOf(browser);

    // The server stops and starts again on the same home (database, identity file, key).
    await app.close();
    await krama.close();
    ({ krama, app } = await startKrama());

    const me = await browser.api('GET', '/me');
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ id: before.id, orgId: ORG_LOCAL, roles: ['viewer'] });
    // The CSRF token is the same (it is derived from the cookie), and signing out still reaches the provider with the
    // ID token, which was kept encrypted.
    expect(await csrfOf(browser)).toBe(csrf);
    const out = await browser.api('POST', '/auth/sign-out', { 'x-krama-csrf': csrf });
    expect(new URL(out.json().redirectTo).searchParams.get('id_token_hint')).toMatch(/^eyJ/);
    expect((await browser.api('GET', '/me')).statusCode).toBe(401);
  });

  it('are shared by two servers on one database: begun on one, finished and ended on the other', async () => {
    // A second replica: its own identity service (its own caches, nothing shared in memory) over the same database.
    const replica = await buildApi({
      krama,
      config: loadConfig({
        argv: ['--home', home, '--token', TOKEN, '--port', '0', '--public-url', KRAMA],
        env: { KRAMA_TEST_LOCAL_SECRET: LOCAL_CLIENT_SECRET },
      }),
      validateResponses: true,
      autoStartRuns: false,
      identity: new IdentityService({
        directory: krama.identity.directory,
        sessions: krama.identity.sessions,
        attempts: krama.identity.attempts,
        publicUrl: KRAMA,
        ids: krama.ports.ids,
        allowLoopbackProviders: true,
      }),
    });
    await replica.ready();
    try {
      loginAs = 'ana';
      const browser = new Browser();
      // Sign-in starts on the first server ...
      const first = await browser.get(`${V1}/auth/sign-in?email=ana@example.com`);
      expect(first.status).toBe(303);
      const back = await browser.throughProvider(new URL(first.location!, KRAMA).href);
      // ... and the provider's answer arrives at the second.
      browser.via = replica;
      const end = await browser.get(back);
      expect(end.location).toBe('/');
      expect((await browser.api('GET', '/me')).statusCode).toBe(200);
      browser.via = app;
      expect((await browser.api('GET', '/me')).json().email).toBe('ana@example.com');
      // Signing out on one ends the session on both.
      browser.via = replica;
      const csrf = await csrfOf(browser);
      expect(
        (await browser.api('POST', '/auth/sign-out', { 'x-krama-csrf': csrf })).statusCode,
      ).toBe(200);
      browser.via = app;
      expect((await browser.api('GET', '/me')).statusCode).toBe(401);
    } finally {
      await replica.close();
    }
  });
});
