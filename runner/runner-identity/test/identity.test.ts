import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { decodeJwt, decodeProtectedHeader, jwtVerify, importJWK } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  MemoryKeyStore,
  accessTokenHash,
  attachWithBrowser,
  clientAssertion,
  dpopProof,
  generateDeviceKey,
  htuOf,
  checkIssuer,
} from '../src/index.js';

const ISSUER = 'https://krama.example';
const META = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth/authorize`,
  token_endpoint: `${ISSUER}/oauth/token`,
  device_authorization_endpoint: `${ISSUER}/oauth/device/auth`,
  registration_endpoint: `${ISSUER}/oauth/register`,
};

describe('proofs', () => {
  it('signs a DPoP proof that names one request, carries only the public key, and binds the token', async () => {
    const key = await generateDeviceKey();
    expect(key.alg).toBe('EdDSA');
    expect(key.privateJwk).toMatchObject({ kty: 'OKP', crv: 'Ed25519', kid: key.thumbprint });
    expect(key.publicJwk).not.toHaveProperty('d');
    const proof = await dpopProof(key, {
      method: 'get',
      url: 'https://krama.example/api/v1/runners/connect?x=1#frag',
      accessToken: 'tok-123',
    });
    const header = decodeProtectedHeader(proof);
    expect(header).toMatchObject({ typ: 'dpop+jwt', alg: 'EdDSA' });
    expect(header.jwk).not.toHaveProperty('d');
    const { payload } = await jwtVerify(proof, await importJWK(header.jwk!, 'EdDSA'), {
      typ: 'dpop+jwt',
    });
    expect(payload).toMatchObject({
      htm: 'GET',
      htu: 'https://krama.example/api/v1/runners/connect',
      ath: createHash('sha256').update('tok-123').digest('base64url'),
    });
    expect(payload['ath']).toBe(accessTokenHash('tok-123'));
    // A new proof every time: no jti is ever reused.
    const other = decodeJwt(
      await dpopProof(key, { method: 'GET', url: 'https://krama.example/x' }),
    );
    expect(other.jti).not.toBe(payload.jti);
    expect(htuOf('https://a.example:8443/p?q#f')).toBe('https://a.example:8443/p');
  });

  it('makes a client assertion that lasts a minute, names the client twice and the audience once', async () => {
    const key = await generateDeviceKey();
    const a = decodeJwt(
      await clientAssertion(key, {
        clientId: 'rnr_1',
        audience: 'https://krama.example/oauth/token',
      }),
    );
    expect(a).toMatchObject({
      iss: 'rnr_1',
      sub: 'rnr_1',
      aud: 'https://krama.example/oauth/token',
    });
    expect(a.exp! - a.iat!).toBe(60);
    expect(a.jti).toBeTruthy();
  });

  it('can use ECDSA P-256 where Ed25519 is not wanted', async () => {
    const key = await generateDeviceKey('ES256');
    expect(key.publicJwk).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256' });
    expect(
      decodeProtectedHeader(await dpopProof(key, { method: 'POST', url: 'https://k.example/t' }))
        .alg,
    ).toBe('ES256');
  });
});

describe('the server address', () => {
  it('is https, or http on this machine only, and nothing with a query or credentials', () => {
    expect(() => checkIssuer('https://krama.example')).not.toThrow();
    expect(() => checkIssuer('http://127.0.0.1:4747')).not.toThrow();
    expect(() => checkIssuer('http://[::1]:4747')).not.toThrow();
    for (const bad of [
      'http://krama.example',
      'http://10.0.0.5',
      'ftp://x',
      'https://u:p@krama.example',
      'https://krama.example/?a=1',
    ])
      expect(() => checkIssuer(bad), bad).toThrow();
  });
});

describe('the loopback listener of the browser attach', () => {
  const json = (o: unknown) =>
    new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
  const serverOnly: typeof fetch = async (u) => {
    if (String(u).includes('.well-known')) return json(META);
    throw new Error(`unexpected request to ${String(u)}`);
  };
  const attach = (
    visit: (redirectUri: string, state: string) => Promise<void>,
    timeoutMs = 3000,
  ) => {
    let redirectUri = '';
    return {
      redirect: () => redirectUri,
      done: attachWithBrowser({
        issuer: ISSUER,
        machineName: 'box',
        keyStore: new MemoryKeyStore(),
        fetch: serverOnly,
        timeoutMs,
        openUrl: async (url) => {
          const u = new URL(url);
          redirectUri = u.searchParams.get('redirect_uri')!;
          // What the person's browser would send to the server, as the runner built it.
          expect(u.searchParams.get('code_challenge_method')).toBe('S256');
          expect(u.searchParams.get('client_id')).toBe('krama-runner-attach');
          expect(u.searchParams.get('resource')).toBe(`${ISSUER}/oauth/register`);
          expect(u.searchParams.get('machine_name')).toBe('box');
          expect(u.searchParams.get('dpop_jkt')).toMatch(/^[\w-]{43}$/);
          expect(u.searchParams.has('code_verifier')).toBe(false);
          expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
          await visit(redirectUri, u.searchParams.get('state')!);
        },
      }),
    };
  };
  const hit = async (base: string, q: Record<string, string>) => {
    const res = await fetch(`${base}?${new URLSearchParams(q)}`);
    await res.text();
    return res.status;
  };
  const portFree = (uri: string) =>
    new Promise<boolean>((resolve) => {
      const s = createServer().once('error', () => resolve(false));
      s.listen(Number(new URL(uri).port), '127.0.0.1', () => s.close(() => resolve(true)));
    });

  it('refuses an answer whose state is not the one it sent, and stops listening', async () => {
    const a = attach(
      async (uri) => void (await hit(uri, { code: 'x', state: 'forged', iss: ISSUER })),
    );
    await expect(a.done).rejects.toThrow(/does not belong to this request/);
    expect(await portFree(a.redirect())).toBe(true);
  });

  it('refuses an answer from another server (RFC 9207), or one with an error, or with no code', async () => {
    for (const [q, why] of [
      [{ iss: 'https://evil.example' }, /different server/],
      [{ iss: ISSUER, error: 'access_denied' }, /not approved/],
      [{ iss: ISSUER }, /no code/],
    ] as const) {
      const a = attach(async (uri, state) => void (await hit(uri, { state, ...q })));
      await expect(a.done).rejects.toThrow(why);
    }
  });

  it('answers nothing but the callback path, and gives up when nobody approves', async () => {
    const a = attach(async (uri) => {
      expect(await hit(uri.replace('/callback', '/other'), { state: 's' })).toBe(404);
      expect(await hit(uri.replace('/callback', '/'), {})).toBe(404);
    }, 300);
    await expect(a.done).rejects.toThrow(/Timed out/);
    expect(await portFree(a.redirect())).toBe(true);
  });

  it('will not follow a server whose metadata names another host', async () => {
    const liar: typeof fetch = async () =>
      json({ ...META, token_endpoint: 'https://evil.example/token' });
    await expect(
      attachWithBrowser({
        issuer: ISSUER,
        machineName: 'x',
        keyStore: new MemoryKeyStore(),
        fetch: liar,
        openUrl: () => undefined,
      }),
    ).rejects.toThrow(/another host/);
    const wrongIssuer: typeof fetch = async () =>
      json({ ...META, issuer: 'https://other.example' });
    await expect(
      attachWithBrowser({
        issuer: ISSUER,
        machineName: 'x',
        keyStore: new MemoryKeyStore(),
        fetch: wrongIssuer,
        openUrl: () => undefined,
      }),
    ).rejects.toThrow(/different issuer/);
  });
});
