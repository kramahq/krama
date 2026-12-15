import { describe, expect, it } from 'vitest';
import {
  ORG_LOCAL,
  ORG_ROLES,
  highestRole,
  roleIncludes,
  roleRank,
  commandContext,
  isOrgId,
  me,
  orgId,
  orgRole,
  organization,
  principal,
} from '../src/index.js';

describe('the role ladder', () => {
  it('ranks the six roles, each including the ones before it', () => {
    expect(ORG_ROLES).toEqual(['viewer', 'requester', 'approver', 'author', 'operator', 'admin']);
    expect(roleRank('viewer')).toBe(0);
    expect(roleRank('admin')).toBe(5);
    expect(roleRank('owner')).toBe(-1);
    expect(roleIncludes('author', 'approver')).toBe(true);
    expect(roleIncludes('approver', 'author')).toBe(false);
    expect(roleIncludes('admin', 'nope')).toBe(false);
    expect(roleIncludes('nope', 'viewer')).toBe(false);
    expect(highestRole(['viewer', 'operator', 'requester'])).toBe('operator');
    expect(highestRole(['nope'])).toBeUndefined();
  });
});

describe('organisations', () => {
  it('takes org_ ids, prefixed ULIDs and the built-in org_local', () => {
    expect(orgId.safeParse('org_01JABCDEF0123456789ABCDEFG').success).toBe(true);
    expect(orgId.safeParse(ORG_LOCAL).success).toBe(true);
    expect(orgId.safeParse('run_01JABC').success).toBe(false);
    expect(isOrgId(ORG_LOCAL)).toBe(true);
    expect(isOrgId('org_')).toBe(false);
    expect(isOrgId('org_a/b')).toBe(false);
    expect(isOrgId(undefined)).toBe(false);
  });

  it('describes an organisation', () => {
    expect(
      organization.safeParse({ id: ORG_LOCAL, name: 'Local', createdAt: '2026-12-16T00:00:00Z' })
        .success,
    ).toBe(true);
  });

  it('gives a principal roles per organisation', () => {
    const p = principal.parse({
      id: 'u_1',
      name: 'Ana',
      memberships: [
        { orgId: ORG_LOCAL, roles: ['admin'] },
        { orgId: 'org_01JB', roles: ['viewer'] },
      ],
      permissions: [],
    });
    expect(p.memberships.map((m) => m.orgId)).toEqual([ORG_LOCAL, 'org_01JB']);
    expect(orgRole.options).toEqual([
      'viewer',
      'requester',
      'approver',
      'author',
      'operator',
      'admin',
    ]);
    expect(
      principal.safeParse({ ...p, memberships: [{ orgId: ORG_LOCAL, roles: ['owner'] }] }).success,
    ).toBe(false);
    expect(principal.safeParse({ ...p, memberships: [{ orgId: 'x', roles: [] }] }).success).toBe(
      false,
    );
  });

  it('puts the organisation on every command and on /me', () => {
    expect(
      commandContext.safeParse({ orgId: ORG_LOCAL, actor: { type: 'user', id: 'u_1' } }).success,
    ).toBe(true);
    expect(commandContext.safeParse({ actor: { type: 'user', id: 'u_1' } }).success).toBe(false);
    expect(
      me.safeParse({
        id: 'u_1',
        name: 'Ana',
        orgId: ORG_LOCAL,
        roles: ['admin'],
        permissions: ['*'],
        organizations: [{ orgId: ORG_LOCAL, roles: ['admin'] }],
        preferences: {},
      }).success,
    ).toBe(true);
  });
});
