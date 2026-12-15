import { highestRole, roleRank, type OrgRole, type RoleMapping } from '@kramahq/contract';

/** What a sign-in through a connection is checked against: the connection's rules, not the provider's. */
export interface SignInPolicy {
  allowedDomains: readonly string[];
  defaultRole?: OrgRole | undefined;
  roleMapping?: RoleMapping | undefined;
  /** Let in an address the provider says nothing about (no `email_verified`). Off unless the connection opts in. */
  trustUnverifiedEmail?: boolean | undefined;
}

/** Why a person who proved who they are to the provider is still not let in. */
export type SignInRefusal =
  | 'email_missing'
  | 'email_unverified'
  | 'email_verification_unknown'
  | 'domain_not_allowed'
  | 'not_a_member';

export type SignInOutcome =
  | { ok: true; email: string; roles: OrgRole[] }
  /** `revoke`: the person's roles in the organisation come from the provider and it gives none now, so remove them. */
  | { ok: false; reason: SignInRefusal; revoke: boolean };

/** The domain of an email address, lower case, or `undefined` when it is not an address. */
export function emailDomainOf(email: string): string | undefined {
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return undefined;
  return email.slice(at + 1).toLowerCase();
}

const claimValues = (v: unknown): string[] =>
  typeof v === 'string'
    ? [v]
    : Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string')
      : [];

/** The roles a mapping gives for some claims: one per claim value it names, highest first, without repeats. */
export function rolesFromClaims(
  mapping: RoleMapping,
  claims: Readonly<Record<string, unknown>>,
): OrgRole[] {
  const found = new Set<OrgRole>();
  for (const value of claimValues(claims[mapping.claim])) {
    const role = Object.hasOwn(mapping.values, value) ? mapping.values[value] : undefined;
    if (role) found.add(role);
  }
  return [...found].sort((a, b) => roleRank(b) - roleRank(a));
}

/**
 * Decides a sign-in from the claims the provider vouched for (an ID token already checked, plus UserInfo) and the roles the
 * person already holds in the connection's organisation.
 *
 * - The email address must be present, verified, and in one of the connection's domains (exact match). An address the
 *   provider marks unverified is always refused; one it says nothing about (no `email_verified`) is refused unless the
 *   connection opts in with `trustUnverifiedEmail`.
 * - With a role mapping, the roles come from the provider at every sign-in: the mapped ones, else the default role, else
 *   none (and any held before are revoked).
 * - Without one, a member keeps their roles; a newcomer gets the default role (just-in-time membership) or is refused.
 */
export function resolveSignIn(
  policy: SignInPolicy,
  claims: Readonly<Record<string, unknown>>,
  existing: readonly OrgRole[] | undefined,
): SignInOutcome {
  const email = typeof claims['email'] === 'string' ? claims['email'].trim() : '';
  const domain = email ? emailDomainOf(email) : undefined;
  if (!email || !domain) return { ok: false, reason: 'email_missing', revoke: false };
  const verified = claims['email_verified'];
  if (verified === undefined || verified === null) {
    if (!policy.trustUnverifiedEmail)
      return { ok: false, reason: 'email_verification_unknown', revoke: false };
  } else if (verified !== true && verified !== 'true')
    return { ok: false, reason: 'email_unverified', revoke: false };
  if (!policy.allowedDomains.includes(domain))
    return { ok: false, reason: 'domain_not_allowed', revoke: false };

  if (policy.roleMapping) {
    const mapped = rolesFromClaims(policy.roleMapping, claims);
    if (mapped.length) return { ok: true, email, roles: mapped };
    if (policy.defaultRole) return { ok: true, email, roles: [policy.defaultRole] };
    return { ok: false, reason: 'not_a_member', revoke: true };
  }
  if (existing?.length && highestRole(existing)) return { ok: true, email, roles: [...existing] };
  if (policy.defaultRole) return { ok: true, email, roles: [policy.defaultRole] };
  return { ok: false, reason: 'not_a_member', revoke: false };
}
