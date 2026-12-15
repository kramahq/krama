import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identityDirectoryContract } from '@kramahq/engine/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryIdentityDirectory, readIdentityFile } from '../src/identity/directory.js';
import {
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
    expect(connections[0]).toMatchObject({ id: 'idp_main', source: 'config', clientSecret: 'v' });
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

describe('sessions', () => {
  it('end after their longest life and after being idle, and keep only a digest of the cookie', () => {
    let t = 0;
    const s = new SessionStore({ maxAgeMs: 1000, idleMs: 300 }, () => t);
    const { cookie } = s.create({ userId: 'usr_1', connectionId: 'idp_x', orgId: 'org_local' });
    expect(
      JSON.stringify([...(s as unknown as { sessions: Map<string, unknown> }).sessions]),
    ).not.toContain(cookie);
    t = 200;
    expect(s.get(cookie)).toBeDefined();
    t = 450;
    expect(s.get(cookie)).toBeDefined();
    t = 800;
    expect(s.get(cookie)).toBeUndefined(); // idle since 450
    const b = s.create({ userId: 'usr_1', connectionId: 'idp_x', orgId: 'org_local' }).cookie;
    for (t = 900; t < 1800; t += 200) expect(s.get(b)).toBeDefined();
    t = 1800;
    expect(s.get(b)).toBeUndefined(); // created at 800, lives 1000
    expect(s.get('nonsense')).toBeUndefined();
  });

  it('can all be ended for one person', () => {
    const s = new SessionStore();
    const a = s.create({ userId: 'usr_a', connectionId: 'idp_x', orgId: 'org_local' }).cookie;
    const b = s.create({ userId: 'usr_b', connectionId: 'idp_x', orgId: 'org_local' }).cookie;
    s.deleteForUser('usr_a');
    expect(s.get(a)).toBeUndefined();
    expect(s.get(b)).toBeDefined();
  });

  it('keeps sign-in attempts once, for ten minutes, and only so many', () => {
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
    const c1 = attempts.start(a)!;
    const c2 = attempts.start(a)!;
    expect(attempts.start(a)).toBeUndefined();
    expect(attempts.take(c1)).toMatchObject({ state: 's' });
    expect(attempts.take(c1)).toBeUndefined();
    t = 10 * 60 * 1000;
    expect(attempts.take(c2)).toBeUndefined();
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
