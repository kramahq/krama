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

// ---- Trying the push again by itself -----------------------------------------------------------------------------------

/**
 * The app tries a push that did not reach the remote again by itself, waiting longer each time up to a limit, and then
 * stops and leaves it to a person. What is tried is told from the repository itself (commits the remote does not have),
 * so a restart picks it up again. `attempts`: how many were made since the last one a person asked for. `nextAt`: when
 * the next one is, absent once it `stopped`.
 */
export const gitHomeAutoRetry = z.object({
  attempts: z.number().int(),
  max: z.number().int(),
  nextAt: iso.optional(),
  stopped: z.boolean(),
});
export type GitHomeAutoRetry = z.infer<typeof gitHomeAutoRetry>;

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
  /** The push the app tries again by itself, while commits are not on the remote. See `gitHomeAutoRetry`. */
  retry: gitHomeAutoRetry.optional(),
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

// ---- What a repository holds ------------------------------------------------------------------------------------------

/** One thing kept in a repository of the git home: an agent (`agents/<name>/<backend>`) or a pack (`packs/<name>`). */
export const gitHomeContents = z.object({
  repository: gitHomeRepositoryName,
  agents: z.array(
    z.object({
      /** Its id in the agent catalogue. */
      id: z.string(),
      name: z.string(),
      backend: z.string(),
      dir: z.string(),
      /** The newest commit that changed its directory. */
      sha: z.string(),
    }),
  ),
  packs: z.array(
    z.object({
      name: z.string(),
      dir: z.string(),
      sha: z.string(),
      /** It is a pack made in this organisation's Studio, kept here from there. */
      studio: z.boolean(),
    }),
  ),
});
export type GitHomeContents = z.infer<typeof gitHomeContents>;

// ---- An independent agent kept in the git home ------------------------------------------------------------------------

/** A pack that names an agent of the git home, and whether it names the newest commit of it. */
export const gitHomeAgentUse = z.object({
  where: z.enum(['studio', 'installed']),
  pack: z.string(),
  agent: z.string(),
  /** The commit the pack pins. */
  ref: z.string(),
  /** A newer commit of the agent exists than the one the pack pins. */
  behind: z.boolean(),
  /**
   * Whether the app can move this pack to the newest commit in one step: a pack made in the Studio can (its draft is
   * saved). An installed pack moves with a new version of its own.
   */
  canUpdate: z.boolean(),
});
export type GitHomeAgentUse = z.infer<typeof gitHomeAgentUse>;

/** What changed in an agent's directory between two commits, as git says it. */
export const gitHomeDiff = z.object({
  from: z.string(),
  to: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      status: z.enum(['added', 'modified', 'deleted', 'renamed', 'other']),
    }),
  ),
  /** The unified diff, cut at a size a page can show; `truncated` says when it was. */
  patch: z.string(),
  truncated: z.boolean(),
});
export type GitHomeDiff = z.infer<typeof gitHomeDiff>;

/**
 * An independent agent kept in the git home, as it is at its newest commit, ready to be read and changed: its config
 * (`config.json`), the instructions it is given, and which packs use it at which commit. No field holds a secret's
 * value: a config names its secrets as variables.
 */
export const gitHomeAgent = z.object({
  /** Its id in the agent catalogue (`h-` and twelve characters). */
  id: z.string(),
  repository: gitHomeRepositoryName,
  url: z.string(),
  dir: z.string(),
  name: z.string(),
  backend: z.string(),
  /** The newest commit that changed its directory: what a change is made on (`expectedSha`). */
  sha: z.string(),
  /** `url@sha#dir`: what a pack names to use it as it is now. */
  source: z.string(),
  description: z.string(),
  model: z.string().optional(),
  /** Its instructions: the text in its config (`inline`) or the file its config points at (`file`, with its path). */
  instructions: z
    .object({ where: z.enum(['inline', 'file']), path: z.string().optional(), text: z.string() })
    .optional(),
  /** Its config, as `config.json` holds it. */
  config: z.record(z.string(), z.unknown()),
  /** Every file of its directory, by path inside it. */
  files: z.array(z.string()),
  uses: z.array(gitHomeAgentUse),
  /** Runs going on now of the packs that use it. */
  activeRuns: z.number().int(),
  /** Why it cannot be removed from the git home now, in words, when it cannot. */
  removeBlocked: z.string().optional(),
});
export type GitHomeAgent = z.infer<typeof gitHomeAgent>;

/**
 * A change to an independent agent of the git home, committed when it is confirmed. The plain fields cover what a person
 * changes most; `config` replaces the whole `config.json` (it may not change what the agent runs on: its directory is
 * for one backend). `expectedSha` is the commit the change was made on: when the agent was changed since, nothing is
 * written. `preview` says what would change and writes nothing.
 */
export const editGitHomeAgent = z.object({
  expectedSha: z.string().min(7).max(64),
  description: z.string().max(500).optional(),
  model: z.string().min(1).max(200).optional(),
  instructions: z.string().max(200_000).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  /** The commit's message. Absent: one is written from what changed. */
  message: z.string().max(500).optional(),
  preview: z.boolean().optional(),
});
export type EditGitHomeAgent = z.infer<typeof editGitHomeAgent>;

export const gitHomeAgentChangeResult = z.object({
  agent: gitHomeAgent,
  /** What changed, or would change with `preview`. */
  diff: gitHomeDiff,
  /** The commit, and whether it reached the remote. Absent for a preview, and when nothing changed. */
  write: gitHomeWrite.optional(),
});
export type GitHomeAgentChangeResult = z.infer<typeof gitHomeAgentChangeResult>;

/**
 * Moves the packs that use an agent of the git home to a newer commit of it, in one step. Absent `uses`: every pack made
 * in the Studio that pins an older commit. `preview` gives what changed in the agent between each pinned commit and
 * `to`, and moves nothing.
 */
export const updateGitHomeAgentUses = z.object({
  /** The commit to move to. Absent: the newest. */
  to: z.string().min(7).max(64).optional(),
  uses: z
    .array(z.object({ pack: z.string(), agent: z.string() }))
    .max(200)
    .optional(),
  preview: z.boolean().optional(),
});
export type UpdateGitHomeAgentUses = z.infer<typeof updateGitHomeAgentUses>;

export const gitHomeAgentUpdateResult = z.object({
  to: z.string(),
  /** What changed in the agent, one for each commit a pack moves from. */
  diffs: z.array(gitHomeDiff),
  /** The packs moved (or, with `preview`, that would be), each with the save of its draft. */
  updated: z.array(
    z.object({
      pack: z.string(),
      agent: z.string(),
      from: z.string(),
      to: z.string(),
      saved: z.string().optional(),
    }),
  ),
  /** The packs asked for that were not moved, each with why. */
  skipped: z.array(
    z.object({
      where: z.enum(['studio', 'installed']),
      pack: z.string(),
      agent: z.string(),
      reason: z.string(),
    }),
  ),
});
export type GitHomeAgentUpdateResult = z.infer<typeof gitHomeAgentUpdateResult>;
