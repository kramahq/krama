/*
 * What a person may do, asked in one place. The server decides for real (it refuses what a role may not do); these
 * only decide what a screen offers, so nobody is shown a button that would be refused.
 * The roles are the organisation roles of the contract (viewer, requester, approver, author, operator, admin).
 * There is no "owner" role.
 */

type Roles = readonly string[] | undefined;

/** Runs the installation: machines, credentials, limits, installing and removing packs. */
export const isAdmin = (roles: Roles): boolean => !!roles?.includes('admin');

/** Builds or looks after packs and agents: may check a source before it is installed. */
export const canAuthor = (roles: Roles): boolean =>
  !!roles?.some((r) => r === 'admin' || r === 'operator' || r === 'author');

/** Looks after day-to-day work: may create, pause, run and delete schedules. */
export const canOperate = (roles: Roles): boolean =>
  !!roles?.some((r) => r === 'admin' || r === 'operator');

// ---- Roles in the words of the screens --------------------------------------------------------------------------

/** The roles, lowest first: each one includes every role before it. The same ladder as the contract's. */
export const ROLE_LADDER = [
  'viewer',
  'requester',
  'approver',
  'author',
  'operator',
  'admin',
] as const;
export type RoleName = (typeof ROLE_LADDER)[number];

/** What a role is called on a screen. */
export const ROLE_WORD: Record<RoleName, string> = {
  viewer: 'Viewer',
  requester: 'Requester',
  approver: 'Approver',
  author: 'Author',
  operator: 'Operator',
  admin: 'Administrator',
};

/** What a role adds to the one below it, as the end of "can ...". */
export const ROLE_ADDS: Record<RoleName, string> = {
  viewer: 'see runs, results and activity',
  requester: 'start work and steer their own runs',
  approver: 'answer questions in the Inbox',
  author: 'build packs, agents and skills',
  operator: "control anyone's runs, schedules and the running system",
  admin: 'install packs, change settings, and manage machines, keys and people',
};

/** The words for a role, or the role as the server wrote it when it is not one this screen knows. */
export const roleWord = (role: string): string => ROLE_WORD[role as RoleName] ?? role;

const rank = (role: string): number => (ROLE_LADDER as readonly string[]).indexOf(role);

/** What a person gains and loses when their role goes from `from` to `to`, each as a short phrase. */
export function roleChange(from: string, to: string): { gains: string[]; loses: string[] } {
  const a = rank(from);
  const b = rank(to);
  if (a < 0 || b < 0 || a === b) return { gains: [], loses: [] };
  const between = (lo: number, hi: number) =>
    ROLE_LADDER.slice(lo + 1, hi + 1).map((r) => ROLE_ADDS[r]);
  return b > a ? { gains: between(a, b), loses: [] } : { gains: [], loses: between(b, a) };
}
