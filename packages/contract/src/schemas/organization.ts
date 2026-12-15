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

/** The roles of ADR-0014, given per organisation. */
export const orgRole = z.enum(['admin', 'operator', 'approver', 'viewer']);
export type OrgRole = z.infer<typeof orgRole>;

/**
 * A principal's place in one organisation. `roles` holds `orgRole` values; it is a list of strings because the route
 * table still names `requester` and `author` as requirements, which the server ranks among them.
 */
export const orgMembership = z.object({
  orgId,
  roles: z.array(z.string()),
});
export type OrgMembership = z.infer<typeof orgMembership>;

/**
 * Who is calling: a person, a token or (later) a runner. A principal belongs to one or more organisations and holds roles
 * in each; it holds no role outside them. The static local token maps to a principal in `org_local`.
 */
export const principal = z.object({
  id: z.string(),
  name: z.string(),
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
