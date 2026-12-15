import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  identityDirectoryContract,
  sessionStorageContract,
  signInAttemptStorageContract,
} from '@kramahq/engine/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryIdentityDirectory, readIdentityFile } from '../src/identity/directory.js';
import {
  MemorySessionStorage,
  MemorySignInAttemptStorage,
  SessionStore,
  SignInAttempts,
  parseCookies,
  serializeCookie,
} from '../src/identity/sessions.js';
import { safeReturnTo } from '../src/identity/service.js';

identityDirectoryContract({ describe, it, expect }, () => new MemoryIdentityDirectory());

const dir = mkdtempSync(join(tmpdir(), 'krama-identity-file-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const file = (content: unknown) => {
  const p = join(dir, `identity-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(content));
  return p;
};
const conn = {
  id: 'idp_main',
  orgId: 'org_local',
  name: 'Main',
  issuer: 'https://login.example.com',
  clientId: 'krama',
  clientAuth: 'client_secret_basic',
  clientSecretEnv: 'MAIN_SECRET',
  allowedDomains: ['example.com'],
};

describe('the identity file', () => {
  it('reads connections with their credential from the environment', () => {
    const { connections } = readIdentityFile(file({ connections: [conn] }), { MAIN_SECRET: 'v' });
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({
      id: 'idp_main',
      source: 'config',
      clientSecret: 'v',
      // The database keeps where the secret is, never the secret.
      credentialRef: { env: 'MAIN_SECRET' },
    });
    expect(connections[0]!.trustUnverifiedEmail).toBeUndefined();
    const trusting = readIdentityFile(
      file({ connections: [{ ...conn, trustUnverifiedEmail: true }] }),
      {
        MAIN_SECRET: 'v',
      },
    );
    expect(trusting.connections[0]!.trustUnverifiedEmail).toBe(true);
    expect(connections[0]!.scopes).toEqual(['openid', 'email', 'profile']);
  });

  it('refuses a missing credential without printing any value, and a secret in the file', () => {
    expect(() => readIdentityFile(file({ connections: [conn] }), {})).toThrow(
      /MAIN_SECRET|clientSecretEnv/,
    );
    expect(() =>
      readIdentityFile(file({ connections: [{ ...conn, clientSecret: 'inline' }] }), {
        MAIN_SECRET: 'v',
      }),
    ).toThrow(/Invalid identity file/);
    expect(() =>
      readIdentityFile(file({ connections: [conn, conn] }), { MAIN_SECRET: 'v' }),
    ).toThrow(/twice/);
    try {
      readIdentityFile(
        file({ connections: [{ ...conn, clientAuth: 'private_key_jwt', privateKeyEnv: 'K' }] }),
        {
          K: '{"kty":"EC","alg":"ES256"}',
        },
      );
    } catch (e) {
      expect((e as Error).message).not.toContain('ES256');
    }
  });
});

sessionStorageContract({ describe, it, expect }, () => new MemorySessionStorage());
signInAttemptStorageContract({ describe, it, expect }, () => new MemorySignInAttemptStorage());

describe('sessions', () => {
  it('end after their longest life and after being idle, and keep only a digest of the cookie', async () => {
    let t = 0;
    const storage = new MemorySessionStorage();
    const s = new SessionStore({ maxAgeMs: 1000, idleMs: 300 }, () => t, storage);
    const { cookie, session } = await s.create({
      userId: 'usr_1',
      connectionId: 'idp_x',
      orgId: 'org_local',
    });
    const held = JSON.stringify([
      ...(storage as unknown as { sessions: Map<string, unknown> }).sessions,
    ]);
    expect(held).not.toContain(cookie);
    // The CSRF token is derived from the cookie, not stored, and gives nothing of it away.
    expect(held).not.toContain(session.csrfToken);
    expect(session.csrfToken).not.toBe(cookie);
    t = 200;
    expect((await s.get(cookie))?.csrfToken).toBe(session.csrfToken);
    t = 450;
    expect(await s.get(cookie)).toBeDefined();
    t = 800;
    expect(await s.get(cookie)).toBeUndefined(); // idle since 450
    const b = (await s.create({ userId: 'usr_1', connectionId: 'idp_x', orgId: 'org_local' }))
      .cookie;
    for (t = 900; t < 1800; t += 200) expect(await s.get(b)).toBeDefined();
    t = 1800;
    expect(await s.get(b)).toBeUndefined(); // created at 800, lives 1000
    expect(await s.get('nonsense')).toBeUndefined();
  });

  it('can all be ended for one person, and are swept once ended', async () => {
    let t = 0;
    const s = new SessionStore({ maxAgeMs: 1000, idleMs: 1000 }, () => t);
    const a = (await s.create({ userId: 'usr_a', connectionId: 'idp_x', orgId: 'org_local' }))
      .cookie;
    const b = (await s.create({ userId: 'usr_b', connectionId: 'idp_x', orgId: 'org_local' }))
      .cookie;
    await s.deleteForUser('usr_a');
    expect(await s.get(a)).toBeUndefined();
    expect(await s.get(b)).toBeDefined();
    t = 5000;
    expect(await s.sweep()).toBe(1);
  });

  it('keeps sign-in attempts once, for ten minutes, and only so many', async () => {
    let t = 0;
    const attempts = new SignInAttempts(2, () => t);
    const a = {
      connectionId: 'idp_x' as const,
      orgId: 'org_local' as const,
      state: 's',
      nonce: 'n',
      codeVerifier: 'v',
      returnTo: '/',
    };
    const c1 = (await attempts.start(a))!;
    const c2 = (await attempts.start(a))!;
    expect(await attempts.start(a)).toBeUndefined();
    expect(await attempts.take(c1)).toMatchObject({ state: 's' });
    expect(await attempts.take(c1)).toBeUndefined();
    t = 10 * 60 * 1000;
    expect(await attempts.take(c2)).toBeUndefined();
  });

  it('writes and reads cookies', () => {
    expect(serializeCookie('a', 'b c', { secure: true, maxAge: 60 })).toBe(
      'a=b%20c; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=60',
    );
    expect(serializeCookie('a', '', { secure: false, maxAge: 0 })).toMatch(
      /^a=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=/,
    );
    expect([...parseCookies('x=1; y="2"; x=3; bad; z=%41')]).toEqual([
      ['x', '1'],
      ['y', '2'],
      ['z', 'A'],
    ]);
  });

  it('returns only to paths of this app', () => {
    expect(safeReturnTo('/runs/run_1?x=1')).toBe('/runs/run_1?x=1');
    for (const bad of [
      undefined,
      '',
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '/a\nb',
    ])
      expect(safeReturnTo(bad)).toBe('/');
  });
});
