import {
  ORG_LOCAL,
  isOrgId,
  type OrgId,
  type OrgRole,
  type Organization,
  type Principal,
} from '@kramahq/contract';
import { DomainError } from './errors.js';

/** The built-in organisation of a local install (ADR-0036). Its data is what a local install has always had. */
export const LOCAL_ORGANIZATION: Organization = {
  id: ORG_LOCAL,
  name: 'Local',
  createdAt: '1970-01-01T00:00:00.000Z',
};

/**
 * The organisation id a command acts in, checked. Every way into tenant data goes through this, so a command without an
 * organisation (or with something that is not one) gets nothing.
 */
export function requireOrgId(value: unknown): OrgId {
  if (!isOrgId(value))
    throw new DomainError('invalid_org', 'An organisation is required', {
      orgId: typeof value === 'string' ? value : undefined,
    });
  return value;
}

/** The roles a principal holds in one organisation; none outside its memberships. */
export function rolesIn(principal: Pick<Principal, 'memberships'>, orgId: OrgId): OrgRole[] {
  return principal.memberships.find((m) => m.orgId === orgId)?.roles ?? [];
}

/** Whether a principal belongs to an organisation. */
export const isMember = (principal: Pick<Principal, 'memberships'>, orgId: OrgId): boolean =>
  principal.memberships.some((m) => m.orgId === orgId);

/**
 * The organisation a principal acts in: the one asked for when it belongs to it, otherwise its first. Throws when it
 * belongs to none, or to none that was asked for.
 */
export function actingOrg(principal: Pick<Principal, 'id' | 'memberships'>, wanted?: OrgId): OrgId {
  if (wanted !== undefined) {
    if (!isMember(principal, wanted))
      throw new DomainError('not_a_member', `Not a member of organisation ${wanted}`, {
        orgId: wanted,
      });
    return wanted;
  }
  const first = principal.memberships[0];
  if (!first)
    throw new DomainError('not_a_member', 'This caller belongs to no organisation', {
      principal: principal.id,
    });
  return first.orgId;
}
