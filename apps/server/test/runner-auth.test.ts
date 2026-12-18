/**
 * Runner identity (ADR-0038) on the real authorization server (`oidc-provider`, configured as in production) over
 * in-memory storage: fast, no database, no network. A runner library attaches through a simulated browser; the checks
 * here are the ones that must never regress: PKCE and redirect rules, DPoP binding and replay, `private_key_jwt`,
 * enrolment tokens, revocation, the role to attach, and what is (not) recorded. The end-to-end run through the HTTP API
 * and the database is `runner-auth.e2e.test.ts` (KRAMA_SLOW_TESTS=1).
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  FileKeyStore,
  RunnerCredentials,
  attachWithDevice,
  attachWithEnrolment,
  clientAssertion,
  dpopProof,
  generateDeviceKey,
  MemoryKeyStore,
  type DeviceKey,
} from '@kramahq/runner-identity';
import { ATTACH_CLIENT_ID, AUTH_PATHS, SCOPE_REGISTER, authUrl } from '@kramahq/runner-protocol';
import { decodeJwt, decodeProtectedHeader, jwtVerify, createLocalJWKSet } from 'jose';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunnerAuthError } from '../src/runner-auth/index.js';
import { ISSUER, ORG_ACME, PEOPLE, attach, startEnv, type Env } from './runner-auth-fixture.js';

let env: Env;
beforeAll(async () => {
  env = await startEnv();
});
afterAll(() => env.close());

const TOKEN_URL = authUrl(ISSUER, AUTH_PATHS.token);
const CONNECT = `${ISSUER}/api/v1/runners/connect`;
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

/** What the connect endpoint would do with an upgrade request. */
const verify = (headers: Record<string, string>, method = 'GET') =>
  env.auth.verifyRunnerAccess({ method, headers });
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(RunnerAuthError);
    return e as RunnerAuthError;
  }
  throw new Error('expected a refusal');
};

describe('metadata and keys', () => {
  it('publishes RFC 8414 metadata for S256 only, DPoP and private_key_jwt', async () => {
    const res = await env.fetch(`${ISSUER}${AUTH_PATHS.metadata}`);
    const m = (await res.json()) as Record<string, unknown>;
    expect(m).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: TOKEN_URL,
      jwks_uri: `${ISSUER}/oauth/jwks`,
      registration_endpoint: `${ISSUER}/oauth/register`,
      revocation_endpoint: `${ISSUER}/oauth/revoke`,
      device_authorization_endpoint: `${ISSUER}/oauth/device/auth`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'],
      dpop_signing_alg_values_supported: ['EdDSA', 'ES256'],
      authorization_response_iss_parameter_supported: true,
    });
    expect(m['grant_types_supported']).not.toContain('refresh_token');
    expect(m['grant_types_supported']).not.toContain('password');
    expect(m['grant_types_supported']).not.toContain('implicit');
  });

  it('serves the public signing keys and never a private member', async () => {
    const jwks = (await (await env.fetch(`${ISSUER}/oauth/jwks`)).json()) as {
      keys: Record<string, unknown>[];
    };
    expect(jwks.keys.length).toBeGreaterThan(0);
    for (const k of jwks.keys) {
      expect(k).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' });
      for (const m of ['d', 'p', 'q', 'k']) expect(k).not.toHaveProperty(m);
    }
  });

  it('rotates the signing key: both published, old tokens still verify, new ones use the new key', async () => {
    const { creds } = await attach(env);
    const before = (await creds.accessToken()).token;
    const oldKid = decodeProtectedHeader(before).kid;
    await env.auth.authority.rotateKeys();
    const jwks = (await (await env.fetch(`${ISSUER}/oauth/jwks`)).json()) as {
      keys: { kid: string }[];
    };
    expect(jwks.keys.map((k) => k.kid)).toContain(oldKid);
    expect(jwks.keys).toHaveLength(2);
    // A token signed before the rotation is still good for its short life.
    const old = await creds.connectHeaders();
    expect((await verify(old)).kind).toBe('client');
    const fresh = new RunnerCredentials({ identity: creds.identity, fetch: env.fetch });
    const newKid = decodeProtectedHeader((await fresh.accessToken()).token).kid;
    expect(newKid).not.toBe(oldKid);
    // After the retirement time the old key is gone.
    env.clock.skew += 2 * 24 * 60 * 60 * 1000;
    await env.auth.authority.refresh();
    const later = (await (await env.fetch(`${ISSUER}/oauth/jwks`)).json()) as {
      keys: { kid: string }[];
    };
    expect(later.keys.map((k) => k.kid)).toEqual([newKid]);
    env.clock.skew = 0;
  });
});

describe('the signing keys', () => {
  it('make one key at first, replace it when it is old, and retire all but the newest when replicas raced', async () => {
    const { MemorySigningKeys } = await import('@kramahq/engine/testing');
    const { SigningKeys } = await import('../src/runner-auth/index.js');
    let now = 1_000_000;
    const storage = new MemorySigningKeys();
    const keys = new SigningKeys(storage, {
      now: () => now,
      rotateAfterMs: 1000,
      retireAfterMs: 500,
    });
    expect(await keys.refresh()).toBe(true);
    const first = keys.current.kid;
    expect(keys.privateJwks().keys).toHaveLength(1);
    expect(keys.publicJwks().keys[0]).not.toHaveProperty('d');
    expect(await keys.refresh()).toBe(false); // nothing to do
    now += 1500; // old: replaced, the old one is published a little longer
    await keys.refresh();
    expect(keys.current.kid).not.toBe(first);
    expect(keys.publicJwks().keys.map((k) => k.kid)).toContain(first);
    now += 600; // the old one retires
    await keys.refresh();
    expect(keys.publicJwks().keys.map((k) => k.kid)).toEqual([keys.current.kid]);
    // Two replicas each made a key at once: both are live until the next look, which keeps the newest.
    const other = new SigningKeys(storage, {
      now: () => now,
      rotateAfterMs: 10_000,
      retireAfterMs: 500,
    });
    await other.rotate();
    await keys.refresh();
    const live = (await storage.list()).filter((k) => k.retireAt === undefined);
    expect(live).toHaveLength(1);
    expect(keys.current.kid).toBe(live[0]!.kid);
  });
});

describe('PKCE and the redirect URI', () => {
  const challenge = (v: string) => createHash('sha256').update(v).digest('base64url');
  const authorize = (over: Record<string, string | undefined> = {}) => {
    const verifier = randomBytes(40).toString('base64url');
    const params: Record<string, string | undefined> = {
      response_type: 'code',
      client_id: ATTACH_CLIENT_ID,
      redirect_uri: 'http://127.0.0.1:41000/callback',
      scope: SCOPE_REGISTER,
      resource: `${ISSUER}/oauth/register`,
      code_challenge: challenge(verifier),
      code_challenge_method: 'S256',
      state: 'abc',
      machine_name: 'A box',
      ...over,
    };
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, v);
    return { verifier, url: `${ISSUER}/oauth/authorize?${q}` };
  };
  const open = async (url: string) => {
    const b = env.browser();
    return { b, r: await b.request('GET', url) };
  };

  it('takes a loopback redirect on any port, at 127.0.0.1 or [::1], and sends the person to approve', async () => {
    for (const redirect of [
      'http://127.0.0.1:41000/callback',
      'http://127.0.0.1:1/callback',
      'http://[::1]:52000/callback',
    ]) {
      const { r } = await open(authorize({ redirect_uri: redirect }).url);
      expect(r.status, redirect).toBe(303);
      expect(r.location, redirect).toMatch(/^\/oauth\/interaction\//);
    }
  });

  it('refuses every other redirect URI with a page, never with a redirect to it', async () => {
    for (const redirect of [
      'http://localhost:41000/callback', // names, not addresses: RFC 8252 section 8.3
      'http://127.0.0.1:41000/other', // the path is exact
      'http://127.0.0.1:41000/callback/', // so is the whole of it
      'http://127.0.0.1:41000/callback?x=1',
      'https://127.0.0.1:41000/callback', // loopback is plain http
      'http://127.0.0.1.evil.example/callback',
      'http://evil.example/callback',
      'http://[::2]:41000/callback',
      'com.example.app:/callback',
      'http://user:pass@127.0.0.1:41000/callback',
    ]) {
      const { r } = await open(authorize({ redirect_uri: redirect }).url);
      expect([r.status, r.location ?? ''], redirect).toEqual([400, '']);
    }
  });

  it('refuses a request without PKCE, and a challenge method that is not S256', async () => {
    const none = await open(
      authorize({ code_challenge: undefined, code_challenge_method: undefined }).url,
    );
    expect(none.r.status).toBe(303);
    expect(none.r.location).toMatch(
      /^http:\/\/127\.0\.0\.1:41000\/callback\?.*error=invalid_request/,
    );
    const plain = await open(authorize({ code_challenge_method: 'plain' }).url);
    expect(plain.r.location).toMatch(/error=invalid_request/);
    expect(plain.r.location).not.toMatch(/code=/);
  });

  it('refuses another resource, a scope that is not the attach scope, and a response type other than code', async () => {
    for (const over of [
      { resource: `${ISSUER}/api/v1/runners/connect` }, // an attach token never opens the connect endpoint
      { resource: 'https://elsewhere.example/' },
      { response_type: 'token' },
      { response_type: 'id_token' },
    ]) {
      const { r } = await open(authorize(over).url);
      expect(r.location ?? '', JSON.stringify(over)).not.toMatch(/^\/oauth\/interaction/);
    }
  });

  /** Gets an authorization code through the approval page (no runner library), to test the exchange. */
  const codeFor = async (key: DeviceKey, o: { verifier?: string } = {}) => {
    const a = authorize({ dpop_jkt: key.thumbprint });
    const b = env.browser();
    const r = await b.approve(a.url, 'ana');
    expect(r.loopback).toBeDefined();
    const code = r.loopback!.searchParams.get('code')!;
    expect(r.loopback!.searchParams.get('iss')).toBe(ISSUER); // RFC 9207
    expect(r.loopback!.searchParams.get('state')).toBe('abc');
    return { code, verifier: o.verifier ?? a.verifier };
  };
  const exchange = async (key: DeviceKey, p: Record<string, string>) =>
    env.fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        ...FORM,
        dpop: await dpopProof(key, { method: 'POST', url: TOKEN_URL }),
      },
      body: form({
        grant_type: 'authorization_code',
        client_id: ATTACH_CLIENT_ID,
        redirect_uri: 'http://127.0.0.1:41000/callback',
        ...p,
      }),
    });

  it('exchanges a code only with its verifier, only once, and only for the same redirect URI', async () => {
    const key = await generateDeviceKey();
    const a = await codeFor(key);
    const wrong = await exchange(key, {
      code: a.code,
      code_verifier: randomBytes(40).toString('base64url'),
    });
    expect([wrong.status, ((await wrong.json()) as { error: string }).error]).toEqual([
      400,
      'invalid_grant',
    ]);
    // A failed try gives nothing away: the right verifier is still needed, and then it works once.

    const b = await codeFor(key);
    const other = await exchange(key, {
      code: b.code,
      code_verifier: b.verifier,
      redirect_uri: 'http://127.0.0.1:41001/callback',
    });
    // A different port is allowed to be registered, but it must be the one the code was issued for.
    expect(other.status).toBe(400);

    const c = await codeFor(key);
    const ok = await exchange(key, { code: c.code, code_verifier: c.verifier });
    expect(ok.status).toBe(200);
    const t = (await ok.json()) as Record<string, unknown>;
    expect(t['token_type']).toBe('DPoP');
    expect(t['expires_in']).toBeLessThanOrEqual(300);
    expect(t).not.toHaveProperty('refresh_token');
    expect(t).not.toHaveProperty('id_token');
    const replay = await exchange(key, { code: c.code, code_verifier: c.verifier });
    expect(replay.status).toBe(400);
  });

  it('revokes a registration token at the revocation endpoint (RFC 7009), so it can no longer be used', async () => {
    const key = await generateDeviceKey();
    const a = await codeFor(key);
    const ok = await exchange(key, { code: a.code, code_verifier: a.verifier });
    const { access_token: token } = (await ok.json()) as { access_token: string };
    const { provider } = env.auth.authority;
    expect(await provider.AccessToken.find(token)).toBeDefined();
    const revoke = await env.fetch(authUrl(ISSUER, AUTH_PATHS.revoke), {
      method: 'POST',
      headers: {
        ...FORM,
        dpop: await dpopProof(key, { method: 'POST', url: authUrl(ISSUER, AUTH_PATHS.revoke) }),
      },
      body: form({ token, token_type_hint: 'access_token', client_id: ATTACH_CLIENT_ID }),
    });
    expect(revoke.status).toBe(200);
    expect(await provider.AccessToken.find(token)).toBeUndefined();
  });

  it('binds the token to the key that asked, and refuses a request with no DPoP proof', async () => {
    const key = await generateDeviceKey();
    const a = await codeFor(key);
    const noProof = await env.fetch(TOKEN_URL, {
      method: 'POST',
      headers: FORM,
      body: form({
        grant_type: 'authorization_code',
        client_id: ATTACH_CLIENT_ID,
        redirect_uri: 'http://127.0.0.1:41000/callback',
        code: a.code,
        code_verifier: a.verifier,
      }),
    });
    expect(noProof.status).toBe(400);
    // Another key than the one named in dpop_jkt cannot take the code.
    const thief = await generateDeviceKey();
    const b = await codeFor(key);
    const stolen = await exchange(thief, { code: b.code, code_verifier: b.verifier });
    expect(stolen.status).toBe(400);
  });
});

describe('attaching through the browser', () => {
  it('records a runner owned by the person, shows the machine honestly, and keeps no secret anywhere', async () => {
    const { identity, store } = await attach(env, 'ana', { machineName: "Ana's laptop" });
    const rec = (await env.runners.forOrg(ORG_ACME).get(identity.clientId))!;
    expect(rec).toMatchObject({
      status: 'active',
      kind: 'client',
      attachedVia: 'browser',
      ownerId: PEOPLE['ana']!.id,
      name: "Ana's laptop",
      os: 'linux',
      key: { thumbprint: identity.key.thumbprint, alg: 'EdDSA' },
    });
    expect(rec.key!.jwk).not.toHaveProperty('d');
    expect((await store.load())!.key.privateJwk).toHaveProperty('d'); // only on the runner
    // Nothing the server keeps (records, artifacts, audit) holds the private key, a token or a code.
    const everything = JSON.stringify([env.runners.dump(), env.oauth.dump(), env.audit]);
    expect(everything).not.toContain(identity.key.privateJwk['d']);
    expect(env.audit.map((a) => a.kind)).toEqual(
      expect.arrayContaining(['runner.attach.approved', 'runner.attached']),
    );
    const attached = env.audit.find(
      (a) => a.kind === 'runner.attached' && a.subject.id === identity.clientId,
    )!;
    expect(attached).toMatchObject({ orgId: ORG_ACME, actor: { id: PEOPLE['ana']!.id } });
  });

  it('lets an approval lapse after ten minutes: it cannot be registered under, and is not listed as a runner', async () => {
    const carol = {
      id: PEOPLE['carol']!.id,
      name: 'Carol',
      memberships: [{ orgId: ORG_ACME, roles: ['admin' as const] }],
      permissions: [],
    };
    const pending = await env.auth.service.approveAttach({
      orgId: ORG_ACME,
      owner: carol,
      grantId: 'grant_lapse_check',
      machineName: 'Slow laptop',
      via: 'browser',
    });
    expect((await env.auth.service.list(ORG_ACME, carol)).map((r) => r.id)).toContain(pending.id);
    expect(await env.auth.service.pendingForGrant('grant_lapse_check')).toBeDefined();
    env.clock.skew = 11 * 60_000;
    expect(await env.auth.service.pendingForGrant('grant_lapse_check')).toBeUndefined();
    expect((await env.auth.service.list(ORG_ACME, carol)).map((r) => r.id)).not.toContain(
      pending.id,
    );
    env.clock.skew = 0;
  });

  it('keeps the name the person approved, whatever the runner calls itself afterwards', async () => {
    const carol = {
      id: PEOPLE['carol']!.id,
      name: 'Carol',
      memberships: [{ orgId: ORG_ACME, roles: ['admin' as const] }],
      permissions: [],
    };
    const pending = await env.auth.service.approveAttach({
      orgId: ORG_ACME,
      owner: carol,
      grantId: 'grant_name_check',
      machineName: 'Carol laptop',
      via: 'browser',
    });
    const key = await generateDeviceKey();
    const done = await env.auth.service.completeAttach(
      pending,
      { client_name: 'Production database server', jwks: { keys: [key.publicJwk as never] } },
      {
        thumbprint: key.thumbprint,
        jwk: key.publicJwk as never,
        alg: 'EdDSA',
        addedAt: new Date().toISOString(),
      },
    );
    expect(done!.name).toBe('Carol laptop');
    // The approval works once.
    expect(
      await env.auth.service.completeAttach(
        pending,
        { client_name: 'x', jwks: { keys: [key.publicJwk as never] } },
        done!.key!,
      ),
    ).toBeUndefined();
  });

  it('shows the short version to people and the details to administrators, with the machine name escaped', async () => {
    const browser = env.browser();
    // Read the page the person sees (the runner library is not needed for that).
    const verifier = randomBytes(40).toString('base64url');
    const url = `${ISSUER}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: ATTACH_CLIENT_ID,
      redirect_uri: 'http://127.0.0.1:41000/callback',
      scope: SCOPE_REGISTER,
      resource: `${ISSUER}/oauth/register`,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 's',
      machine_name: '<script>alert(1)</script> Mac',
      os: 'macos',
      dpop_jkt: 'THUMBPRINT_FROM_THE_RUNNER',
    })}`;
    await browser.follow('GET', url);
    browser.setCookie(env.identity.cookies.session, await env.signIn('ana'));
    const r = await browser.follow('GET', browser.at);
    const page = r.body;
    expect(r.status).toBe(200);
    expect(page).toContain(
      'Attach <strong>&#60;script&#62;alert(1)&#60;/script&#62; Mac</strong> to <strong>Acme</strong>?',
    );
    expect(page).not.toContain('<script');
    // The plain answers first: what Krama does, what it receives, what stays on the computer.
    expect(page.indexOf('What Krama will do')).toBeLessThan(page.indexOf('<details>'));
    expect(page).toContain('What stays on the computer');
    // What is uploaded and what never is, from the one text the runner's own connect command prints too.
    expect(page).toContain('What Krama receives');
    for (const want of [
      'The transcript',
      'Tool calls and their results',
      'Usage',
      'Changes to the files the agents work in',
      'up to 1 MiB each',
      'Secret values',
      'Your sign-ins to command-line tools',
      'outside the agents',
    ])
      expect(page).toContain(want);
    expect(page).toContain('Attach this computer');
    // The details are folded away, and carry what an administrator needs.
    const details = page.slice(page.indexOf('<details>'));
    for (const want of [
      'org_acme',
      'operator',
      'macos',
      'THUMBPRINT_FROM_THE_RUNNER',
      SCOPE_REGISTER,
      ATTACH_CLIENT_ID,
    ])
      expect(details).toContain(want);
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('sends a person who is not signed in to sign in, and takes the organisation from their sign-in', async () => {
    const verifier = randomBytes(40).toString('base64url');
    const b = env.browser();
    const r = await b.follow(
      'GET',
      `${ISSUER}/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: ATTACH_CLIENT_ID,
        redirect_uri: 'http://127.0.0.1:41000/callback',
        scope: SCOPE_REGISTER,
        resource: `${ISSUER}/oauth/register`,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state: 's',
        machine_name: 'Box',
      })}`,
    );
    expect(r.body).toContain('Sign in to Krama');
    expect(r.body).toContain('returnTo');
    const asked = await b.follow(
      'GET',
      `${ISSUER}/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: ATTACH_CLIENT_ID,
        redirect_uri: 'http://127.0.0.1:41000/callback',
        scope: SCOPE_REGISTER,
        resource: `${ISSUER}/oauth/register`,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state: 's',
        krama_org: ORG_ACME,
      })}`,
    );
    // With the organisation named, the person goes straight to that organisation's own sign-in.
    expect(b.visited).toContain('GET /api/v1/orgs/org_acme/sign-in');
    void asked;
  });
});

describe('who may attach a machine', () => {
  it('needs operator or higher: a viewer is refused on the page and by the server if they post anyway', async () => {
    const before = (await env.runners.forOrg(ORG_ACME).list()).length;
    await expect(attach(env, 'ben')).rejects.toThrow(/not approved/);
    expect((await env.runners.forOrg(ORG_ACME).list()).length).toBe(before);
    // The page says why, and who to ask.
    const b = env.browser();
    b.setCookie(env.identity.cookies.session, await env.signIn('ben'));
    const verifier = randomBytes(40).toString('base64url');
    const r = await b.follow(
      'GET',
      `${ISSUER}/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: ATTACH_CLIENT_ID,
        redirect_uri: 'http://127.0.0.1:41000/callback',
        scope: SCOPE_REGISTER,
        resource: `${ISSUER}/oauth/register`,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state: 's',
        machine_name: 'Ben box',
      })}`,
    );
    expect(r.status).toBe(403);
    expect(r.body).toContain('needs the <strong>operator</strong> role');
    expect(r.body).toContain('yours is <strong>viewer</strong>');
    expect(r.body).not.toContain('Attach this computer');
  });

  it('lets an operator and an administrator attach, and follows the setting an administrator changes', async () => {
    await attach(env, 'ana');
    await attach(env, 'carol');
    const carol = {
      id: PEOPLE['carol']!.id,
      name: 'Carol',
      memberships: [{ orgId: ORG_ACME, roles: ['admin' as const] }],
      permissions: [],
    };
    await env.auth.service.updateSettings(ORG_ACME, { attachRole: 'admin' }, carol);
    await expect(attach(env, 'ana')).rejects.toThrow(/not approved/);
    await attach(env, 'carol');
    // Only a role that is allowed to attach at all can be set: never a viewer or requester.
    await expect(
      env.auth.service.updateSettings(ORG_ACME, { attachRole: 'viewer' }, carol),
    ).rejects.toThrow(/one of/);
    await env.auth.service.updateSettings(ORG_ACME, { attachRole: 'operator' }, carol);
    expect(env.audit.filter((a) => a.kind === 'runner.settings.updated')).toHaveLength(2);
  });

  it('refuses an organisation the person does not belong to', async () => {
    await expect(attach(env, 'dave', { org: ORG_ACME })).rejects.toThrow(/not approved|timed out/i);
  });

  it('lets the person say no, and the runner hears it', async () => {
    const before = (await env.runners.forOrg(ORG_ACME).list()).length;
    await expect(attach(env, 'ana', { decision: 'deny' })).rejects.toThrow(/not approved/);
    expect((await env.runners.forOrg(ORG_ACME).list()).length).toBe(before);
  });
});

describe('access tokens and DPoP', () => {
  let runner: Awaited<ReturnType<typeof attach>>;
  beforeAll(async () => {
    runner = await attach(env, 'ana');
  });

  it('issues a short-lived JWT access token (RFC 9068) for the connect endpoint, bound to the key', async () => {
    const { token } = await runner.creds.accessToken();
    expect(decodeProtectedHeader(token)).toMatchObject({ typ: 'at+jwt', alg: 'ES256' });
    const jwks = createLocalJWKSet(env.auth.authority.jwks());
    const { payload } = await jwtVerify(token, jwks, {
      issuer: ISSUER,
      audience: CONNECT,
      typ: 'at+jwt',
    });
    expect(payload).toMatchObject({
      client_id: runner.identity.clientId,
      sub: runner.identity.clientId,
      scope: 'runner:connect',
      org_id: ORG_ACME,
      cnf: { jkt: runner.identity.key.thumbprint },
    });
    expect(payload.exp! - payload.iat!).toBe(900);
    expect(payload.jti).toBeTruthy();
    expect(token).not.toContain(String(runner.identity.key.privateJwk['d']));
  });

  it('accepts a fresh proof once, and says who the runner is from its own record', async () => {
    const h = await runner.creds.connectHeaders();
    expect(await verify(h)).toEqual({
      orgId: ORG_ACME,
      runnerId: runner.identity.clientId,
      kind: 'client',
      ownerId: PEOPLE['ana']!.id,
      keyThumbprint: runner.identity.key.thumbprint,
    });
    // The same request again is a replay: refused, whoever sends it.
    const again = await refusal(verify(h));
    expect([again.status, again.code, again.message]).toEqual([
      401,
      'invalid_dpop_proof',
      'The proof was already used',
    ]);
    expect(again.challenge).toMatch(/^DPoP error="invalid_dpop_proof"/);
    // A new connection makes a new proof and is accepted.
    expect((await verify(await runner.creds.connectHeaders())).runnerId).toBe(
      runner.identity.clientId,
    );
  });

  it('authenticates a rescue poll like the connection: the same token, a proof that names the rescue address', async () => {
    const { token } = await runner.creds.accessToken();
    const RESCUE = `${ISSUER}/api/v1/runners/rescue`;
    const headers = async (url: string, method: string) => ({
      authorization: `DPoP ${token}`,
      dpop: await dpopProof(runner.identity.key, { method, url, accessToken: token }),
    });
    const who = await env.auth.verifyRunnerAccess(
      { method: 'POST', headers: await headers(RESCUE, 'POST') },
      'rescue',
    );
    expect(who.runnerId).toBe(runner.identity.clientId);
    // The runner's own credential helper makes the right headers for it.
    expect(
      (
        await env.auth.verifyRunnerAccess(
          {
            method: 'POST',
            headers: await runner.creds.connectHeaders({ url: RESCUE, method: 'POST' }),
          },
          'rescue',
        )
      ).runnerId,
    ).toBe(runner.identity.clientId);
    // A proof for the connect address does not open the rescue one, nor the other way round.
    expect(
      (
        await refusal(
          env.auth.verifyRunnerAccess(
            { method: 'POST', headers: await headers(CONNECT, 'POST') },
            'rescue',
          ),
        )
      ).message,
    ).toMatch(/htu/);
    expect((await refusal(verify(await headers(RESCUE, 'GET')))).message).toMatch(/htu/);
  });

  it('refuses a proof for another method or address, from another key, or that is stale or unbound', async () => {
    const { token } = await runner.creds.accessToken();
    const key = runner.identity.key;
    const proof = (o: Partial<Parameters<typeof dpopProof>[1]> & { key?: DeviceKey } = {}) =>
      dpopProof(o.key ?? key, { method: 'GET', url: CONNECT, accessToken: token, ...o });
    const headers = async (p: Promise<string>) => ({
      authorization: `DPoP ${token}`,
      dpop: await p,
    });
    // wrong method
    expect((await refusal(verify(await headers(proof({ method: 'POST' }))))).message).toMatch(
      /htm/,
    );
    // wrong address
    expect((await refusal(verify(await headers(proof({ url: `${CONNECT}x` }))))).message).toMatch(
      /htu/,
    );
    // a proof made for another token
    expect(
      (
        await refusal(
          verify(await headers(proof({ accessToken: 'some-other-token-value-1234567890' }))),
        )
      ).message,
    ).toMatch(/ath/);
    // no proof at all
    await refusal(verify({ authorization: `DPoP ${token}` }));
    // a bearer is not enough: the token is sender-constrained
    expect((await refusal(verify({ authorization: `Bearer ${token}` }))).code).toBe(
      'use_dpop_token',
    );
    // the right token with a proof from a key that is not the one it is bound to
    const thief = await generateDeviceKey();
    expect((await refusal(verify(await headers(proof({ key: thief }))))).message).toMatch(
      /not the key the token is bound to/,
    );
    // a proof with a nonce this server never asked for
    expect((await refusal(verify(await headers(proof({ nonce: 'x' }))))).message).toMatch(/nonce/);
    // a stale proof, and one from the future
    env.clock.skew = 5 * 60_000;
    expect((await refusal(verify(await headers(proof())))).message).toMatch(/not recent/);
    env.clock.skew = -5 * 60_000;
    expect((await refusal(verify(await headers(proof())))).message).toMatch(/not recent/);
    env.clock.skew = 0;
    // none of the refusals used the proof up: a good one still works
    expect((await verify(await headers(proof()))).runnerId).toBe(runner.identity.clientId);
  });

  it('refuses tokens that are not the server’s: wrong audience, another issuer, a forged signature, no confirmation, expired', async () => {
    const { token } = await runner.creds.accessToken();
    const h = async (t: string) => ({
      authorization: `DPoP ${t}`,
      dpop: await dpopProof(runner.identity.key, { method: 'GET', url: CONNECT, accessToken: t }),
    });
    const [head, body, sig] = token.split('.') as [string, string, string];
    const claims = decodeJwt(token);
    const forge = (c: object) =>
      `${head}.${Buffer.from(JSON.stringify(c)).toString('base64url')}.${sig}`;
    for (const t of [
      forge({ ...claims, aud: 'https://other.example/' }),
      forge({ ...claims, iss: 'https://evil.example' }),
      forge({ ...claims, client_id: 'rnr_someoneelse' }),
      forge({ ...claims, cnf: undefined }),
      `${head}.${body}.${sig.slice(0, -4)}AAAA`,
      `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'at+jwt' })).toString('base64url')}.${body}.`,
    ])
      expect((await refusal(verify(await h(t)))).status, t.slice(0, 20)).toBe(401);
    // Past its end.
    env.clock.skew = 20 * 60_000;
    const late = await refusal(verify(await h(token)));
    expect(late.message).toBe('The access token is not valid');
    env.clock.skew = 0;
  });

  it('renews a token before it ends, and not before it is needed', async () => {
    let now = Date.now();
    const calls: string[] = [];
    const counting: typeof fetch = async (u, i) => {
      calls.push(String(u));
      return env.fetch(u, i);
    };
    const creds = new RunnerCredentials({
      identity: runner.identity,
      fetch: counting,
      now: () => now,
    });
    const first = await creds.accessToken();
    const n = calls.length;
    expect((await creds.accessToken()).token).toBe(first.token); // held
    expect(calls.length).toBe(n);
    now += 14 * 60_000; // one minute from the end: inside the renewal margin
    const next = await creds.accessToken();
    expect(next.token).not.toBe(first.token);
    expect(next.expiresAt).toBeGreaterThan(first.expiresAt);
  });
});

describe('private_key_jwt at the token endpoint', () => {
  let runner: Awaited<ReturnType<typeof attach>>;
  beforeAll(async () => {
    runner = await attach(env, 'ana');
  });
  const request = async (assertion: string, key: DeviceKey, over: Record<string, string> = {}) =>
    env.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { ...FORM, dpop: await dpopProof(key, { method: 'POST', url: TOKEN_URL }) },
      body: form({
        grant_type: 'client_credentials',
        client_id: runner.identity.clientId,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: assertion,
        scope: 'runner:connect',
        resource: CONNECT,
        ...over,
      }),
    });
  const error = async (res: Response) => ((await res.json()) as { error: string }).error;
  const good = () =>
    clientAssertion(runner.identity.key, {
      clientId: runner.identity.clientId,
      audience: TOKEN_URL,
    });

  it('accepts an assertion signed with the runner key, once', async () => {
    const a = await good();
    const first = await request(a, runner.identity.key);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { token_type: string }).token_type).toBe('DPoP');
    // The same assertion again (even with a fresh proof) is a replay.
    const second = await request(a, runner.identity.key);
    expect([second.status, await error(second)]).toEqual([401, 'invalid_client']);
  });

  it('refuses an assertion from another key, for another client or audience, expired, or with a client secret instead', async () => {
    const thief = await generateDeviceKey();
    const id = runner.identity.clientId;
    const cases: [string, Promise<string> | string][] = [
      ['another key', clientAssertion(thief, { clientId: id, audience: TOKEN_URL })],
      [
        'another audience',
        clientAssertion(runner.identity.key, {
          clientId: id,
          audience: 'https://other.example/token',
        }),
      ],
      [
        'another client',
        clientAssertion(runner.identity.key, { clientId: 'rnr_other', audience: TOKEN_URL }),
      ],
      [
        'expired',
        clientAssertion(runner.identity.key, {
          clientId: id,
          audience: TOKEN_URL,
          now: () => Date.now() - 10 * 60_000,
        }),
      ],
    ];
    for (const [name, a] of cases) {
      const res = await request(await a, runner.identity.key);
      expect([
        name,
        [400, 401].includes(res.status),
        ['invalid_client', 'invalid_request'].includes(await error(res)),
      ]).toEqual([name, true, true]);
    }
    const secret = await env.fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        ...FORM,
        dpop: await dpopProof(runner.identity.key, { method: 'POST', url: TOKEN_URL }),
      },
      body: form({
        grant_type: 'client_credentials',
        client_id: id,
        client_secret: 'guess',
        scope: 'runner:connect',
        resource: CONNECT,
      }),
    });
    expect(secret.status).toBe(401);
  });

  it('issues a token only for the connect endpoint and only with a DPoP proof', async () => {
    const noProof = await env.fetch(TOKEN_URL, {
      method: 'POST',
      headers: FORM,
      body: form({
        grant_type: 'client_credentials',
        client_id: runner.identity.clientId,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: await good(),
        scope: 'runner:connect',
        resource: CONNECT,
      }),
    });
    expect(noProof.status).toBe(400);
    const wrongResource = await request(await good(), runner.identity.key, {
      resource: `${ISSUER}/oauth/register`,
    });
    expect(wrongResource.status).toBe(400);
    const wrongScope = await request(await good(), runner.identity.key, {
      scope: 'runner:register',
    });
    expect(wrongScope.status).toBe(400);
    for (const grant of ['refresh_token', 'password', 'authorization_code']) {
      const res = await request(await good(), runner.identity.key, { grant_type: grant });
      expect(res.status, grant).toBe(400);
    }
  });
});

describe('the device flow', () => {
  it('attaches a machine with no browser: a code typed on another device, polled at the pace asked', async () => {
    const store = new MemoryKeyStore();
    const browser = env.browser();
    let shown: { userCode: string; verificationUri: string } | undefined;
    let polls = 0;
    const identity = await attachWithDevice({
      issuer: ISSUER,
      machineName: 'headless box',
      keyStore: store,
      fetch: env.fetch,
      sleep: async () => {
        polls++;
        // The person does their part while the runner waits.
        if (polls === 2 && shown) {
          const entry = await browser.follow('GET', shown.verificationUri);
          const xsrf = /name="xsrf" value="([^"]+)"/.exec(entry.body)![1]!;
          const confirm = await browser.follow('POST', shown.verificationUri, {
            xsrf,
            user_code: shown.userCode,
          });
          expect(confirm.body).toContain('Is this the code on your computer?');
          expect(confirm.body).toContain(shown.userCode);
          await browser.follow('POST', shown.verificationUri, {
            xsrf: /name="xsrf" value="([^"]+)"/.exec(confirm.body)![1]!,
            user_code: shown.userCode,
            confirm: 'yes',
          });
          browser.setCookie(env.identity.cookies.session, await env.signIn('ana'));
          const page = await browser.follow('GET', browser.at);
          expect(page.body).toContain('Attach <strong>headless box</strong>');
          expect(page.body).toContain('a device code');
          await browser.follow('POST', browser.at, {
            csrf: /name="csrf" value="([^"]+)"/.exec(page.body)![1]!,
            decision: 'approve',
          });
        }
      },
      onUserCode: (c) => (shown = c),
    });
    expect(polls).toBeGreaterThanOrEqual(2);
    expect(shown!.userCode).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    const rec = (await env.runners.forOrg(ORG_ACME).get(identity.clientId))!;
    expect(rec).toMatchObject({
      attachedVia: 'device',
      ownerId: PEOPLE['ana']!.id,
      name: 'headless box',
    });
    expect(
      (await verify(await new RunnerCredentials({ identity, fetch: env.fetch }).connectHeaders()))
        .runnerId,
    ).toBe(identity.clientId);
  });

  it('is refused when the person lacks the role, whatever the code says', async () => {
    const browser = env.browser();
    let shown: { userCode: string; verificationUri: string } | undefined;
    await expect(
      attachWithDevice({
        issuer: ISSUER,
        machineName: 'viewer box',
        keyStore: new MemoryKeyStore(),
        fetch: env.fetch,
        sleep: async () => {
          if (!shown) return;
          const code = shown;
          shown = undefined;
          const entry = await browser.follow('GET', code.verificationUri);
          const xsrf = /name="xsrf" value="([^"]+)"/.exec(entry.body)![1]!;
          const confirm = await browser.follow('POST', code.verificationUri, {
            xsrf,
            user_code: code.userCode,
          });
          await browser.follow('POST', code.verificationUri, {
            xsrf: /name="xsrf" value="([^"]+)"/.exec(confirm.body)![1]!,
            user_code: code.userCode,
            confirm: 'yes',
          });
          browser.setCookie(env.identity.cookies.session, await env.signIn('ben'));
          const page = await browser.follow('GET', browser.at);
          expect(page.status).toBe(403);
          await browser.follow('POST', browser.at, {
            csrf: /name="csrf" value="([^"]+)"/.exec(page.body)![1]!,
            decision: 'approve', // posted by hand: the server decides, not the page
          });
        },
        onUserCode: (c) => (shown = c),
      }),
    ).rejects.toThrow(/not approved/);
  });
});

describe('enrolment tokens', () => {
  const carol = {
    id: PEOPLE['carol']!.id,
    name: 'Carol',
    memberships: [{ orgId: ORG_ACME, roles: ['admin' as const] }],
    permissions: [],
  };
  const enrol = (token: string, o: { key?: DeviceKey; name?: string } = {}) =>
    attachWithEnrolment({
      issuer: ISSUER,
      machineName: o.name ?? 'build farm 3',
      enrolmentToken: token,
      keyStore: new MemoryKeyStore(),
      fetch: env.fetch,
      ...(o.key ? { key: o.key } : {}),
    });

  it('is off by default: no token can be made until an administrator turns it on', async () => {
    expect((await env.auth.service.settings('org_fresh' as never)).enrolmentEnabled).toBe(false);
    await expect(env.auth.service.createEnrolment(ORG_ACME, carol)).rejects.toThrow(
      /off for this organisation/,
    );
  });

  it('works once, with the key it was used with, and the runner belongs to whoever made the token', async () => {
    await env.auth.service.updateSettings(ORG_ACME, { enrolmentEnabled: true }, carol);
    const { record, token } = await env.auth.service.createEnrolment(ORG_ACME, carol, {
      label: 'farm',
    });
    expect(token).toMatch(/^kre_[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(record.expiresAt) - Date.parse(record.createdAt)).toBe(60 * 60_000);
    // Only the digest is kept.
    expect(JSON.stringify(env.runners.dump())).not.toContain(token);

    const identity = await enrol(token);
    expect(identity.orgId).toBe(ORG_ACME);
    const rec = (await env.runners.forOrg(ORG_ACME).get(identity.clientId))!;
    expect(rec).toMatchObject({ attachedVia: 'enrolment', ownerId: carol.id, status: 'active' });
    expect(
      (await env.auth.service.listEnrolments(ORG_ACME)).find((t) => t.id === record.id),
    ).toMatchObject({
      state: 'used',
      runnerId: identity.clientId,
    });
    // Second use, even with a different key: refused, and nothing new is made.
    const count = (await env.runners.forOrg(ORG_ACME).list()).length;
    await expect(enrol(token)).rejects.toThrow(/invalid_token|not valid/);
    expect((await env.runners.forOrg(ORG_ACME).list()).length).toBe(count);
    // The runner authenticates like any other.
    const creds = new RunnerCredentials({ identity, fetch: env.fetch });
    expect((await verify(await creds.connectHeaders())).ownerId).toBe(carol.id);
  });

  it('is usable only together with the public key of the registering runner: a request that does not hold it is refused and does not spend the token', async () => {
    const { token } = await env.auth.service.createEnrolment(ORG_ACME, carol);
    const mine = await generateDeviceKey();
    const theirs = await generateDeviceKey();
    const url = `${ISSUER}/oauth/register`;
    const body = JSON.stringify({ client_name: 'x', jwks: { keys: [mine.publicJwk] } });
    const post = async (proofKey: DeviceKey | undefined, extra: Record<string, string> = {}) =>
      env.fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...(proofKey
            ? { dpop: await dpopProof(proofKey, { method: 'POST', url, accessToken: token }) }
            : {}),
          ...extra,
        },
        body,
      });
    // a stolen token, used with a key the thief controls but registering someone else's key: no proof of that key
    expect((await post(theirs)).status).toBe(401);
    // no proof at all
    expect((await post(undefined)).status).toBe(401);
    // a body that registers no key, two keys, or a key set by address
    for (const bad of [
      { client_name: 'x' },
      { client_name: 'x', jwks: { keys: [mine.publicJwk, theirs.publicJwk] } },
      { client_name: 'x', jwks_uri: 'https://evil.example/keys' },
      {
        client_name: 'x',
        jwks: { keys: [mine.publicJwk] },
        redirect_uris: ['https://evil.example/'],
      },
      { client_name: 'x', jwks: { keys: [mine.publicJwk] }, grant_types: ['authorization_code'] },
    ]) {
      const res = await env.fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          dpop: await dpopProof(mine, { method: 'POST', url, accessToken: token }),
        },
        body: JSON.stringify(bad),
      });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    // The token is still good, with the right key.
    expect((await enrol(token, { key: mine })).clientId).toMatch(/^rnr_/);
  });

  it('lapses after an hour, and ends everywhere when the organisation turns enrolment off', async () => {
    const stale = (await env.auth.service.createEnrolment(ORG_ACME, carol)).token;
    env.clock.skew = 61 * 60_000;
    await expect(enrol(stale)).rejects.toThrow();
    env.clock.skew = 0;

    const live = (await env.auth.service.createEnrolment(ORG_ACME, carol)).token;
    await env.auth.service.updateSettings(ORG_ACME, { enrolmentEnabled: false }, carol);
    await expect(enrol(live)).rejects.toThrow();
    await expect(env.auth.service.createEnrolment(ORG_ACME, carol)).rejects.toThrow(/off/);
    expect(env.audit.some((a) => a.kind === 'runner.enrolment.refused')).toBe(true);
    // A made-up token is no better: refused, with the same answer as one that was spent.
    await expect(enrol('kre_' + 'A'.repeat(43))).rejects.toThrow(/invalid_token|not valid/);
  });
});

describe('revoking a runner', () => {
  const person = (id: string, roles: string[]) => ({
    id,
    name: id,
    memberships: [{ orgId: ORG_ACME, roles: roles as never }],
    permissions: [],
  });

  it('ends its key, its tokens and its live link, and records who did it', async () => {
    const { identity, creds } = await attach(env, 'ana');
    env.connected.add(identity.clientId);
    const live = await creds.connectHeaders();
    expect((await verify(live)).runnerId).toBe(identity.clientId);
    const token = (await creds.accessToken()).token;

    const done = await env.auth.service.revoke(
      ORG_ACME,
      identity.clientId,
      person(PEOPLE['ana']!.id, ['operator']),
    );
    expect(done).toMatchObject({ status: 'revoked', revokedBy: PEOPLE['ana']!.id });
    // The link is closed (the hub is told), the token the runner still holds stops working, and so does its key.
    expect(env.revoked).toContain(identity.clientId);
    const stale = await refusal(
      verify({
        authorization: `DPoP ${token}`,
        dpop: await dpopProof(identity.key, { method: 'GET', url: CONNECT, accessToken: token }),
      }),
    );
    expect(stale.message).toBe('This runner is not allowed to connect');
    const fresh = new RunnerCredentials({ identity, fetch: env.fetch });
    await expect(fresh.accessToken()).rejects.toThrow(/no longer accepts this runner/);
    // The audit trail has the revocation and the refusals, naming the runner, never a credential.
    const kinds = env.audit.filter((a) => a.subject.id === identity.clientId).map((a) => a.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'runner.attach.approved',
        'runner.attached',
        'runner.revoked',
        'runner.access.denied',
      ]),
    );
    expect(kinds).toContain('runner.token.denied');
    expect(JSON.stringify(env.audit)).not.toContain(token);
    // Revoking again changes nothing and is not an error.
    const count = env.audit.filter((a) => a.kind === 'runner.revoked').length;
    await env.auth.service.revoke(
      ORG_ACME,
      identity.clientId,
      person(PEOPLE['carol']!.id, ['admin']),
    );
    expect(env.audit.filter((a) => a.kind === 'runner.revoked')).toHaveLength(count);
  });

  it('lets its owner and an administrator revoke it, and shows nobody else that it exists', async () => {
    const { identity } = await attach(env, 'ana');
    const other = person('usr_other', ['operator']);
    await expect(env.auth.service.get(ORG_ACME, identity.clientId, other)).rejects.toThrow(
      /No runner/,
    );
    await expect(env.auth.service.revoke(ORG_ACME, identity.clientId, other)).rejects.toThrow(
      /No runner/,
    );
    expect((await env.auth.service.list(ORG_ACME, other)).map((r) => r.id)).not.toContain(
      identity.clientId,
    );
    const admin = person(PEOPLE['carol']!.id, ['admin']);
    expect((await env.auth.service.list(ORG_ACME, admin)).map((r) => r.id)).toContain(
      identity.clientId,
    );
    expect((await env.auth.service.revoke(ORG_ACME, identity.clientId, admin)).status).toBe(
      'revoked',
    );
    // Another organisation's administrator sees nothing of it.
    const foreign = {
      id: 'usr_f',
      name: 'F',
      memberships: [{ orgId: 'org_other' as never, roles: ['admin' as const] }],
      permissions: [],
    };
    await expect(
      env.auth.service.get('org_other' as never, identity.clientId, foreign),
    ).rejects.toThrow(/No runner/);
  });
});

describe('the device key', () => {
  it('rotates: the new key works, the old key and its tokens do not, and the server is told by both keys', async () => {
    const { identity, creds, store } = await attach(env, 'ana');
    const oldToken = await creds.connectHeaders();
    const oldThumb = identity.key.thumbprint;
    const next = await creds.rotateKey();
    expect(next.key.thumbprint).not.toBe(oldThumb);
    expect((await store.load())!.key.thumbprint).toBe(next.key.thumbprint);
    expect((await refusal(verify(oldToken))).message).toBe('This runner is not allowed to connect');
    expect((await verify(await creds.connectHeaders())).keyThumbprint).toBe(next.key.thumbprint);
    // The old key can no longer authenticate.
    const old = new RunnerCredentials({ identity, fetch: env.fetch });
    await expect(old.accessToken()).rejects.toThrow(/no longer accepts/);
    expect(
      env.audit.find((a) => a.kind === 'runner.key.rotated' && a.subject.id === identity.clientId)
        ?.detail,
    ).toMatchObject({ from: oldThumb, to: next.key.thumbprint });
  });

  it('refuses a rotation that is not signed by the current key, or whose new key does not agree', async () => {
    const { identity } = await attach(env, 'ana');
    const url = authUrl(ISSUER, AUTH_PATHS.rotateKey);
    const fresh = await generateDeviceKey();
    const thief = await generateDeviceKey();
    const send = async (current: DeviceKey, agree: DeviceKey) =>
      env.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: identity.clientId,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: await clientAssertion(current, {
            clientId: identity.clientId,
            audience: url,
          }),
          jwk: fresh.publicJwk,
          new_key_assertion: await clientAssertion(agree, {
            clientId: identity.clientId,
            audience: url,
          }),
        }),
      });
    expect((await send(thief, fresh)).status).toBe(401); // not the current key
    expect((await send(identity.key, thief)).status).toBe(401); // the new key did not sign
    expect((await send(identity.key, fresh)).status).toBe(200);
    expect((await send(identity.key, fresh)).status).toBe(401); // the old key is no longer the key
  });

  it('knows when it is due', async () => {
    const { creds } = await attach(env, 'ana');
    expect(creds.keyIsDue()).toBe(false);
    expect(
      new RunnerCredentials({
        identity: creds.identity,
        fetch: env.fetch,
        now: () => Date.now() + 61 * 86_400_000,
      }).keyIsDue(),
    ).toBe(true);
  });

  it('is kept in a file only its owner can read, and replaced all at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'krama-key-'));
    try {
      const file = join(dir, 'sub', 'runner.json');
      const store = new FileKeyStore(file);
      expect(await store.load()).toBeUndefined();
      const { identity } = await attach(env, 'ana');
      await store.save(identity);
      if (process.platform !== 'win32') {
        expect(statSync(file).mode & 0o077).toBe(0);
        expect(statSync(join(dir, 'sub')).mode & 0o077).toBe(0);
      }
      expect((await store.load())!.key.thumbprint).toBe(identity.key.thumbprint);
      expect(readFileSync(file, 'utf8')).toContain(String(identity.key.privateJwk['d']));
      await store.delete();
      expect(await store.load()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the runner library refuses a hostile server', () => {
  it('will not talk plain http to anything but this machine, nor follow metadata to another host', async () => {
    await expect(
      attachWithEnrolment({
        issuer: 'http://krama.example.com',
        machineName: 'x',
        enrolmentToken: 'kre_x',
        keyStore: new MemoryKeyStore(),
      }),
    ).rejects.toThrow(/https/);
    const liar: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: 'https://evil.example/a',
          token_endpoint: `${ISSUER}/oauth/token`,
          device_authorization_endpoint: `${ISSUER}/d`,
          registration_endpoint: `${ISSUER}/r`,
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    await expect(
      attachWithEnrolment({
        issuer: ISSUER,
        machineName: 'x',
        enrolmentToken: 'kre_x',
        keyStore: new MemoryKeyStore(),
        fetch: liar,
      }),
    ).rejects.toThrow(/another host/);
  });
});
