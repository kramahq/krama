import { z } from 'zod';
import { actorRef, id, iso } from './common.js';

// ---- Organisations (ADR-0036) ----------------------------------------------

/** An organisation id: `org_` and a ULID (ADR-0027), or the built-in `org_local`. */
export const orgId = id('org');
export type OrgId = z.infer<typeof orgId>;

/**
 * The one built-in organisation of a local install. It is the same on every install, so it is a well-known name rather than
 * a ULID (like `u_local` for the local principal). Local and hosted run the same code paths with it.
 */
export const ORG_LOCAL = 'org_local' satisfies OrgId;

/** Whether a value has the shape of an organisation id. */
export const isOrgId = (value: unknown): value is OrgId =>
  typeof value === 'string' && /^org_[0-9A-Za-z]+$/.test(value);

/** Everything an organisation configures and produces belongs to it and is invisible to every other organisation. */
export const organization = z.object({
  id: orgId,
  name: z.string(),
  createdAt: iso,
});
export type Organization = z.infer<typeof organization>;

/**
 * The roles of ADR-0014 (revised 2026-12-16), given per organisation, lowest first. They form a ladder: each role includes
 * every role before it. This list is the one definition of the ladder; the server ranks route requirements against it.
 *
 * - `viewer` reads runs, artifacts and activity.
 * - `requester` starts work and steers their own runs.
 * - `approver` answers decisions in the Inbox.
 * - `author` builds packs, agents and skills.
 * - `operator` controls anyone's runs and the running system.
 * - `admin` installs, trust, settings, people, runners and policy.
 */
export const ORG_ROLES = [
  'viewer',
  'requester',
  'approver',
  'author',
  'operator',
  'admin',
] as const;
export const orgRole = z.enum(ORG_ROLES);
export type OrgRole = z.infer<typeof orgRole>;

/** A role's place on the ladder, lowest `0`; `-1` for anything that is not a role. */
export const roleRank = (role: string): number => (ORG_ROLES as readonly string[]).indexOf(role);

/** Whether holding `held` includes `needed` on the ladder. An unknown role neither grants nor is granted. */
export const roleIncludes = (held: string, needed: string): boolean => {
  const h = roleRank(held);
  const n = roleRank(needed);
  return h >= 0 && n >= 0 && h >= n;
};

/** The highest of some roles, or `undefined` when there is none. */
export const highestRole = (roles: readonly string[]): OrgRole | undefined =>
  [...roles]
    .filter((r): r is OrgRole => roleRank(r) >= 0)
    .sort((a, b) => roleRank(b) - roleRank(a))[0];

/** A principal's place in one organisation: the roles it holds there. */
export const orgMembership = z.object({
  orgId,
  roles: z.array(orgRole),
});
export type OrgMembership = z.infer<typeof orgMembership>;

/**
 * Who is calling: a person, a token or (later) a runner. A principal belongs to one or more organisations and holds roles
 * in each; it holds no role outside them. The static local token maps to a principal in `org_local`.
 */
export const principal = z.object({
  id: z.string(),
  name: z.string(),
  /** The address the identity provider gave, for a person who signed in with one. */
  email: z.string().optional(),
  memberships: z.array(orgMembership),
  permissions: z.array(z.string()),
});
export type Principal = z.infer<typeof principal>;

/** What every command carries: the organisation it acts in and who acts. */
export const commandContext = z.object({
  orgId,
  actor: actorRef,
});
export type CommandContext = z.infer<typeof commandContext>;
