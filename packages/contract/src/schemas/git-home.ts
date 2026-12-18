import { z } from 'zod';
import { iso } from './common.js';

// ---- The git home ----------------------------------------------------------------------------------------------------
//
// Where what an organisation's people make in the app is kept: one or more git repositories its administrators name, one
// of them the default. A repository is shared: it holds many agents and many packs, each in a directory of its own
// (`agents/<name>/<backend>/`, `packs/<name>/`), so a pack refers to an agent as `repo@commit#directory`. The app commits
// when a person confirms, then pushes as a step of its own whose state is kept here. No field holds a credential: a
// repository names the secret to use, and the address never carries a user name or a token.

/** The name a repository has in the organisation's settings. */
export const gitHomeRepositoryName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'Use lowercase letters, digits and hyphens');

/**
 * Whether what was committed has reached the remote. `empty`: nothing was written yet. `pushed`: the remote has every
 * commit. `committed_not_pushed`: commits are kept on this instance and were not sent yet. `push_failed`: sending was
 * tried and did not work; `reason` says why, and the commits are still kept on this instance.
 */
export const gitHomePushState = z.enum(['empty', 'pushed', 'committed_not_pushed', 'push_failed']);
export type GitHomePushState = z.infer<typeof gitHomePushState>;

export const gitHomePush = z.object({
  state: gitHomePushState,
  /** Why the last push failed, in words. Never a credential. */
  reason: z.string().optional(),
  /** Commits kept on this instance that the remote does not have. */
  ahead: z.number().int(),
  /** The newest commit kept on this instance. */
  head: z.string().optional(),
  /** When a push was last tried, and when one last worked. */
  attemptedAt: iso.optional(),
  pushedAt: iso.optional(),
});
export type GitHomePush = z.infer<typeof gitHomePush>;

export const gitHomeRepository = z.object({
  name: gitHomeRepositoryName,
  /** The repository's address, https or ssh. It holds no user name and no token. */
  url: z.string(),
  branch: z.string(),
  /** The name of the secret that holds the token to push with. The value is never returned, logged or recorded. */
  credential: z.string().optional(),
  /** Where agents and packs made in the app go when nobody chooses another repository. */
  default: z.boolean(),
  push: gitHomePush,
  updatedBy: z.string().optional(),
  updatedAt: iso.optional(),
});
export type GitHomeRepository = z.infer<typeof gitHomeRepository>;

export const gitHome = z.object({
  repositories: z.array(gitHomeRepository),
  /** Whether the caller may add, change or remove a repository (an administrator). */
  canEdit: z.boolean(),
});
export type GitHome = z.infer<typeof gitHome>;

export const setGitHomeRepository = z.object({
  url: z.string().min(1).max(2000),
  /** Absent: `main`. */
  branch: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/, 'That is not the name of a branch')
    .optional(),
  /** The name of a secret of this organisation; `null` takes the credential away. Only for an https address. */
  credential: z.string().min(1).max(200).nullable().optional(),
  /** Make it the default. The first repository is the default whatever is sent. */
  default: z.boolean().optional(),
});
export type SetGitHomeRepository = z.infer<typeof setGitHomeRepository>;

/** One thing the app wrote to a repository of the git home: the commit, and whether it reached the remote. */
export const gitHomeWrite = z.object({
  repository: gitHomeRepositoryName,
  url: z.string(),
  /** The directory that was written, and nothing outside it. */
  dir: z.string(),
  /** The commit that holds it. */
  sha: z.string(),
  /** `false` when the directory already held exactly this, so no new commit was made. */
  committed: z.boolean(),
  push: gitHomePush,
});
export type GitHomeWrite = z.infer<typeof gitHomeWrite>;
