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
