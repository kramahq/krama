import { z } from 'zod';
import { iso } from './common.js';

// ---- What an agent turn changed in its workspace (ADR-0013) --------------------
//
// A runner uploads, after each agent turn, which files changed and how. The control plane records it in the run's
// transcript and shows it per step. The shapes follow what the runner protocol carries (`workspace.changes`); the files
// themselves are fetched by the hash of their content.

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** A body held by the control plane, named by the hash of its bytes. */
export const changeBodyRef = z.object({ sha256, size: z.number().int().nonnegative() });

export const changeOmitReason = z.enum([
  'too_large',
  'binary',
  'turn_limit',
  'spool_full',
  'policy',
  'unreadable',
]);

export const changedFile = z.object({
  path: z.string(),
  change: z.enum(['added', 'modified', 'deleted', 'renamed']),
  /** The old path of a renamed file. */
  from: z.string().optional(),
  /** The file now: its size and the sha256 of the file on the machine. */
  size: z.number().int().nonnegative().optional(),
  sha256: sha256.optional(),
  /** The file before the turn. */
  previousSize: z.number().int().nonnegative().optional(),
  previousSha256: sha256.optional(),
  binary: z.boolean(),
  /** The content that was uploaded; read it with `getRunChangeContent`. Absent when only the hash and size went up. */
  body: changeBodyRef.optional(),
  /** Why there is no body. */
  omitted: changeOmitReason.optional(),
});
export type ChangedFile = z.infer<typeof changedFile>;

export const runChangeSet = z.object({
  /** The transcript record this was read from. */
  id: z.string(),
  seq: z.number().int(),
  /** When the control plane recorded it. */
  at: iso,
  runId: z.string(),
  /** The step the turn was part of, when the control plane could tell. */
  stepId: z.string().optional(),
  phaseId: z.string().optional(),
  agent: z.object({ id: z.string(), role: z.string().optional() }),
  /** The runner that uploaded it. */
  runnerId: z.string().optional(),
  workspaceId: z.string(),
  turn: z.object({
    turnId: z.string(),
    startedAt: iso,
    endedAt: iso,
    messageId: z.string().optional(),
    taskId: z.string().optional(),
    state: z.string().optional(),
    endedBy: z.enum(['task_state', 'response_end', 'next_turn', 'agent_stopped']),
  }),
  /** `git`: the files were listed with git, so `.gitignore` applied. `snapshot`: the folder was walked. */
  method: z.enum(['git', 'snapshot']),
  git: z.object({ before: z.string().optional(), after: z.string().optional() }).optional(),
  files: z.array(changedFile),
  /** Changed files beyond the list. */
  omittedFiles: z.number().int().nonnegative(),
  /** A unified diff of the text files, read with `getRunChangeContent`. */
  patch: changeBodyRef.extend({ truncated: z.boolean() }).optional(),
  /** What the runner applied: the largest file whose content it uploads. */
  limits: z.object({ maxFileBytes: z.number().int().nonnegative() }),
});
export type RunChangeSet = z.infer<typeof runChangeSet>;

/** The transcript record kind a runner's report of a turn is written as. */
export const WORKSPACE_CHANGES_KIND = 'workspace.changes' as const;
