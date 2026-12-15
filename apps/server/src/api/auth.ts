import { createHash, timingSafeEqual } from 'node:crypto';
import {
  ORG_LOCAL,
  ORG_ROLES,
  roleRank,
  type Me,
  type OrgId,
  type OrgRole,
  type Principal,
} from '@kramahq/contract';
import { DomainError, actingOrg, rolesIn } from '@kramahq/engine';
import { ApiProblem } from './problems.js';

/**
 * The caller behind a request: the contract's principal, which belongs to organisations with roles in each (ADR-0036).
 * The static token stands for one local principal; people who sign in with an identity provider (ADR-0038) are the same
 * shape.
 */
export type { Principal };

/** What the static local token stands for: an admin of the built-in organisation. */
export const LOCAL_PRINCIPAL: Principal = {
  id: 'u_local',
  name: 'Local user',
  memberships: [{ orgId: ORG_LOCAL, roles: ['admin'] }],
  permissions: ['*'],
};

/** A principal of the built-in organisation with these roles (tests and single-organisation setups). */
export const localPrincipal = (
  id: string,
  name: string,
  roles: OrgRole[],
  permissions: string[] = [],
): Principal => ({ id, name, memberships: [{ orgId: ORG_LOCAL, roles }], permissions });

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Static bearer-token authenticator (D11). Compares digests in constant time. */
export class TokenAuth {
  private readonly expected: Buffer;
  constructor(
    token: string,
    private readonly principal: Principal = LOCAL_PRINCIPAL,
  ) {
    this.expected = digest(token);
  }

  /** The principal for an `Authorization` header value, or `undefined` when it is missing or wrong. */
  authenticate(header: string | undefined): Principal | undefined {
    if (!header) return undefined;
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
    if (!m) return undefined;
    return timingSafeEqual(digest(m[1]!), this.expected) ? this.principal : undefined;
  }
}

export const toMe = (p: Principal, orgId: OrgId, preferences: Record<string, unknown>): Me => ({
  id: p.id,
  name: p.name,
  ...(p.email ? { email: p.email } : {}),
  orgId,
  roles: rolesIn(p, orgId),
  permissions: p.permissions,
  organizations: p.memberships,
  preferences,
});

/** The contract's roles, lowest first; each one includes everything below it (section 6.8). One definition: the contract's. */
export const ROLES = ORG_ROLES;
const rank = (role: string): number => roleRank(role === 'owner' ? 'admin' : role);

/**
 * Whether a principal may call a route with the contract's `perm` text in organisation `orgId`: `public` and `any` need
 * no role, otherwise any alternative (`requester(own)/operator`) is enough, and a higher role includes the lower ones.
 * Only the roles held in that organisation count. Ownership (`(own)`) is a per-resource check the handler makes; here it
 * counts as the bare role.
 */
export function satisfies(p: Principal, perm: string, orgId: OrgId): boolean {
  if (perm === 'public' || perm === 'any') return true;
  const need = perm
    .split('/')
    // `owner` is the person who made the thing (an operation, say), not a role: any signed-in caller passes the route and
    // the handler checks it is theirs. Everything else is a role.
    .map((a) => {
      const name = a.replace(/\(.*\)/, '').trim();
      return name === 'owner' ? rank('viewer') : rank(name);
    })
    .filter((r) => r >= 0);
  if (!need.length) return false; // an unknown requirement is never silently granted
  const has = Math.max(-1, ...rolesIn(p, orgId).map(rank));
  return has >= Math.min(...need);
}

/** The highest role a principal holds in an organisation, for the record of who acted (not for deciding anything). */
export const topRole = (p: Principal, orgId: OrgId): string | undefined =>
  [...rolesIn(p, orgId)].sort((a, b) => rank(b) - rank(a))[0];

/**
 * The organisation a caller acts in: the one it asked for (the `X-Krama-Org` header) when it belongs to it, else the first
 * it belongs to (the static local token's is `org_local`). A caller that belongs to none, or asks for one it does not
 * belong to, is refused.
 */
export function orgFor(p: Principal, wanted?: string | string[] | undefined): OrgId {
  const asked = typeof wanted === 'string' && wanted.trim() ? wanted.trim() : undefined;
  try {
    return actingOrg(p, asked as OrgId | undefined);
  } catch (e) {
    if (e instanceof DomainError) throw new ApiProblem('forbidden', e.message);
    throw e;
  }
}
