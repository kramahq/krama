import { describe, expect, it } from 'vitest';
import {
  ROUTES,
  buildOpenApi,
  createIdentityConnection,
  identityConnection,
  isConnectionId,
  issuerUrl,
  signInQuery,
  updateIdentityConnection,
} from '../src/index.js';

const base = {
  name: 'Example',
  issuer: 'https://login.example.com/tenant',
  clientId: 'krama',
  clientAuth: 'client_secret_basic',
  clientSecret: 'placeholder',
  allowedDomains: ['example.com'],
};

describe('identity provider connections', () => {
  it('takes https issuers, and plain http only on loopback', () => {
    expect(issuerUrl.safeParse('https://login.example.com').success).toBe(true);
    expect(issuerUrl.safeParse('http://127.0.0.1:9000').success).toBe(true);
    expect(issuerUrl.safeParse('http://localhost:9000/realms/x').success).toBe(true);
    expect(issuerUrl.safeParse('http://login.example.com').success).toBe(false);
    expect(issuerUrl.safeParse('https://login.example.com/?x=1').success).toBe(false);
    expect(issuerUrl.safeParse('https://login.example.com/#x').success).toBe(false);
  });

  it('needs the credential its client authentication uses, and defaults scopes', () => {
    const ok = createIdentityConnection.parse(base);
    expect(ok.scopes).toEqual(['openid', 'email', 'profile']);
    expect(ok.enabled).toBe(true);
    const { clientSecret, ...noSecret } = base;
    void clientSecret;
    expect(createIdentityConnection.safeParse(noSecret).success).toBe(false);
    expect(
      createIdentityConnection.safeParse({ ...noSecret, clientAuth: 'private_key_jwt' }).success,
    ).toBe(false);
    expect(
      createIdentityConnection.safeParse({
        ...noSecret,
        clientAuth: 'private_key_jwt',
        privateKeyJwk: { kty: 'EC', alg: 'ES256', crv: 'P-256', d: 'x', x: 'y', y: 'z' },
      }).success,
    ).toBe(true);
    expect(createIdentityConnection.safeParse({ ...base, allowedDomains: [] }).success).toBe(false);
    expect(
      createIdentityConnection.safeParse({ ...base, allowedDomains: ['Example.com'] }).success,
    ).toBe(false);
    expect(
      createIdentityConnection.safeParse({ ...base, clientAuth: 'client_secret_post' }).success,
    ).toBe(false);
  });

  it('maps claims only to Krama roles', () => {
    const mapped = { ...base, roleMapping: { claim: 'groups', values: { admins: 'admin' } } };
    expect(createIdentityConnection.safeParse(mapped).success).toBe(true);
    expect(
      createIdentityConnection.safeParse({
        ...base,
        roleMapping: { claim: 'groups', values: { admins: 'owner' } },
      }).success,
    ).toBe(false);
    expect(
      updateIdentityConnection.safeParse({ roleMapping: null, defaultRole: null }).success,
    ).toBe(true);
  });

  it('never has a place for a secret in what the API returns', () => {
    const shape = Object.keys(identityConnection.shape);
    expect(shape).not.toContain('clientSecret');
    expect(shape).not.toContain('privateKeyJwk');
    expect(shape).toContain('credentialSet');
  });

  it('names connections idp_', () => {
    expect(isConnectionId('idp_01JABC')).toBe(true);
    expect(isConnectionId('idp_')).toBe(false);
    expect(isConnectionId('org_1')).toBe(false);
  });

  it('starts a sign-in by email or organisation', () => {
    expect(signInQuery.safeParse({ email: 'ana@example.com' }).success).toBe(true);
    expect(signInQuery.safeParse({ org: 'org_local' }).success).toBe(true);
    expect(signInQuery.safeParse({ email: 'not an address' }).success).toBe(false);
  });

  it('documents the sign-in steps as public redirects and the connections as admin routes', () => {
    const byId = new Map(ROUTES.map((r) => [r.operationId, r]));
    for (const id of ['signIn', 'signInToOrganization', 'completeSignIn']) {
      expect(byId.get(id)?.perm).toBe('public');
      expect(byId.get(id)?.status).toBe(303);
    }
    for (const id of [
      'listIdentityConnections',
      'createIdentityConnection',
      'getIdentityConnection',
      'updateIdentityConnection',
      'deleteIdentityConnection',
    ])
      expect(byId.get(id)?.perm).toBe('admin');
    const doc = buildOpenApi('0.0.0') as { paths: Record<string, Record<string, unknown>> };
    const cb = doc.paths['/auth/callback']!['get'] as { responses: Record<string, unknown> };
    expect(cb.responses['303']).toMatchObject({ headers: { Location: { required: true } } });
  });
});
