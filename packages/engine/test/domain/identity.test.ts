import { describe, expect, it } from 'vitest';
import {
  emailDomainOf,
  resolveSignIn,
  rolesFromClaims,
  type SignInPolicy,
} from '../../src/index.js';

const policy: SignInPolicy = { allowedDomains: ['example.com'] };
const ana = { email: 'ana@example.com', email_verified: true };

describe('signing in through a connection', () => {
  it('reads the domain of an address', () => {
    expect(emailDomainOf('Ana@Example.COM')).toBe('example.com');
    expect(emailDomainOf('no-at-sign')).toBeUndefined();
    expect(emailDomainOf('@example.com')).toBeUndefined();
    expect(emailDomainOf('ana@')).toBeUndefined();
  });

  it('refuses an address that is missing, unverified or of another domain', () => {
    const r = (claims: Record<string, unknown>) =>
      resolveSignIn({ ...policy, defaultRole: 'viewer' }, claims, undefined);
    expect(r({})).toMatchObject({ ok: false, reason: 'email_missing' });
    expect(r({ email: 'ana@example.com', email_verified: false })).toMatchObject({
      ok: false,
      reason: 'email_unverified',
    });
    expect(r({ email: 'ana@evil.com', email_verified: true })).toMatchObject({
      ok: false,
      reason: 'domain_not_allowed',
    });
    expect(r({ email: 'ana@sub.example.com', email_verified: true })).toMatchObject({
      ok: false,
      reason: 'domain_not_allowed',
    });
    expect(r({ email: 'ana@example.com', email_verified: 'no' })).toMatchObject({
      ok: false,
      reason: 'email_unverified',
    });
  });

  it('refuses an address the provider says nothing about, unless the connection trusts it', () => {
    const trusting = { ...policy, defaultRole: 'viewer' as const, trustUnverifiedEmail: true };
    for (const claims of [
      { email: 'ana@example.com' },
      { email: 'ana@example.com', email_verified: null },
    ])
      expect(resolveSignIn({ ...policy, defaultRole: 'viewer' }, claims, undefined)).toEqual({
        ok: false,
        reason: 'email_verification_unknown',
        revoke: false,
      });
    expect(resolveSignIn(trusting, { email: 'ana@example.com' }, undefined)).toMatchObject({
      ok: true,
      roles: ['viewer'],
    });
    expect(
      resolveSignIn(trusting, { email: 'ana@example.com', email_verified: 'true' }, undefined),
    ).toMatchObject({ ok: true });
    // Trusting the silent provider never lets in an address it marks unverified.
    for (const v of [false, 'false'])
      expect(
        resolveSignIn(trusting, { email: 'ana@example.com', email_verified: v }, undefined),
      ).toMatchObject({ ok: false, reason: 'email_unverified' });
  });

  it('gives a newcomer the default role, and refuses one when there is none', () => {
    expect(resolveSignIn({ ...policy, defaultRole: 'requester' }, ana, undefined)).toEqual({
      ok: true,
      email: 'ana@example.com',
      roles: ['requester'],
    });
    expect(resolveSignIn(policy, ana, undefined)).toEqual({
      ok: false,
      reason: 'not_a_member',
      revoke: false,
    });
  });

  it('keeps a member’s roles when nothing maps them', () => {
    expect(resolveSignIn({ ...policy, defaultRole: 'viewer' }, ana, ['operator'])).toMatchObject({
      ok: true,
      roles: ['operator'],
    });
  });

  it('takes the roles from mapped claims at every sign-in, string or list', () => {
    const mapped: SignInPolicy = {
      ...policy,
      roleMapping: { claim: 'groups', values: { ops: 'operator', staff: 'viewer' } },
    };
    expect(resolveSignIn(mapped, { ...ana, groups: ['staff', 'ops', 'x'] }, ['admin'])).toEqual({
      ok: true,
      email: 'ana@example.com',
      roles: ['operator', 'viewer'],
    });
    expect(resolveSignIn(mapped, { ...ana, groups: 'staff' }, undefined)).toMatchObject({
      roles: ['viewer'],
    });
    // Mapped before, mapped no more: the roles go.
    expect(resolveSignIn(mapped, { ...ana, groups: ['x'] }, ['operator'])).toEqual({
      ok: false,
      reason: 'not_a_member',
      revoke: true,
    });
    expect(
      resolveSignIn({ ...mapped, defaultRole: 'viewer' }, { ...ana, groups: [] }, ['operator']),
    ).toMatchObject({ ok: true, roles: ['viewer'] });
  });

  it('ignores values a mapping does not name, including inherited names', () => {
    const m = { claim: 'roles', values: { a: 'admin' as const } };
    expect(rolesFromClaims(m, { roles: ['constructor', 'toString', 'b'] })).toEqual([]);
    expect(rolesFromClaims(m, { roles: 42 })).toEqual([]);
  });
});
