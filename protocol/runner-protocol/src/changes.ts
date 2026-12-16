import { z } from 'zod';

import { iso } from './primitives.js';
import { agentInstanceId, runId, sha256Hex, workspacePath } from './common.js';

/**
 * Workspace changes (ADR-0013, ADR-0035 "Data"): after each agent turn the runner uploads what the turn changed in the
 * agent's workspace, so the record of a run is lossless. It is a feature (`workspace.changes`), so an older control plane
 * never receives it, and it is made of two additive parts:
 *
 * - the **content**, one idempotent HTTP stream per body to the runner-owned endpoint `changes`
 *   (`POST /workspace-changes/objects/{sha256}`), addressed by the hash of its bytes, so sending it twice is harmless;
 * - the **event** `workspace.changes`, sent after the bodies it names, which says what changed and how.
 *
 * What the runner puts in `workspace.changes` is decided on the machine (size limit, local policy); the control plane
 * records it and never asks for more. A body that was not uploaded is fetched on demand through `workspace.read`.
 */
export const WORKSPACE_CHANGES_FEATURE = 'workspace.changes' as const;

/** The path of one body on the `changes` endpoint. */
export const CHANGES_OBJECT_PATH = /^\/workspace-changes\/objects\/([0-9a-f]{64})$/;
export const changesObjectPath = (sha256: string): string => `/workspace-changes/objects/${sha256}`;

/** The default size above which a file goes up as a hash and a size only (1 MiB). A runner's local policy may lower it. */
export const DEFAULT_MAX_CHANGE_FILE_BYTES = 1024 * 1024;
/** The most bytes the control plane takes as one body. A runner never sends more than its own limit, which is lower. */
export const MAX_CHANGE_BODY_BYTES = 8 * 1024 * 1024;
/** The most files one event lists. A turn that changed more says how many were left out (`omittedFiles`). */
export const MAX_CHANGE_FILES = 2000;

/** Why a changed file has no stored content. */
export const changeOmitReason = z.enum([
  /** Larger than the size limit. */
  'too_large',
  /** Not text. */
  'binary',
  /** This turn's uploads reached their total limit. */
  'turn_limit',
  /** The runner could not hold it for sending (its spool was full). */
  'spool_full',
  /** The local policy of the machine does not upload it. */
  'policy',
  /** It could not be read (it changed or vanished while it was read). */
  'unreadable',
]);
export type ChangeOmitReason = z.infer<typeof changeOmitReason>;

/** A body stored by the control plane, named by the hash of its bytes (which are what the runner sent, after masking). */
export const changeBody = z.object({ sha256: sha256Hex, size: z.int().nonnegative() });
export type ChangeBody = z.infer<typeof changeBody>;

export const workspaceFileChange = z.object({
  path: workspacePath.min(1),
  change: z.enum(['added', 'modified', 'deleted', 'renamed']),
  /** The old path of a renamed file. */
  from: workspacePath.min(1).optional(),
  /** The file as it is now (absent for `deleted`): its size and the sha256 of the file on the machine. */
  size: z.int().nonnegative().optional(),
  sha256: sha256Hex.optional(),
  /** The file as it was before this turn (absent for `added`). */
  previousSize: z.int().nonnegative().optional(),
  previousSha256: sha256Hex.optional(),
  binary: z.boolean().default(false),
  /** The content as uploaded. Absent when only the hash and size went up (see `omitted`). */
  body: changeBody.optional(),
  omitted: changeOmitReason.optional(),
});
export type WorkspaceFileChange = z.infer<typeof workspaceFileChange>;

export const workspaceChanges = z.object({
  runId,
  agentInstanceId,
  /** The workspace the agent works in, as `workspace.list` names it (`shared`, or the agent's directory). */
  workspaceId: z.string().min(1).max(128),
  /** One agent turn. Unique, chosen by the runner; a second event with the same `turnId` is the same turn. */
  turn: z.object({
    turnId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    startedAt: iso,
    endedAt: iso,
    /** The A2A `messageId` of the message that began the turn, and the task it ran as, when the runner saw them. */
    messageId: z.string().max(256).optional(),
    taskId: z.string().max(256).optional(),
    /** The A2A task state the turn ended in (`completed`, `input-required`, ...), when the runner saw one. */
    state: z.string().max(64).optional(),
    /** How the turn's end was recognised (`task_state`, `response_end`, `next_turn`, `agent_stopped`). */
    endedBy: z.enum(['task_state', 'response_end', 'next_turn', 'agent_stopped']),
  }),
  /** How the change was found: `git` lists the files with git (so `.gitignore` applies); `snapshot` walks the folder. */
  method: z.enum(['git', 'snapshot']),
  /** The commit the workspace was on before and after the turn, for a git workspace. */
  git: z
    .object({ before: z.string().max(64).optional(), after: z.string().max(64).optional() })
    .optional(),
  files: z.array(workspaceFileChange).max(MAX_CHANGE_FILES),
  /** Changed files beyond the list. */
  omittedFiles: z.int().nonnegative().default(0),
  /** A unified diff of the text files that changed, stored by hash. `truncated`: it was cut at the runner's limit. */
  patch: changeBody.extend({ truncated: z.boolean().default(false) }).optional(),
  /** What the runner applied: the size limit per file, so the control plane can say what "up to" meant. */
  limits: z.object({ maxFileBytes: z.int().nonnegative() }),
  at: iso,
});
export type WorkspaceChanges = z.infer<typeof workspaceChanges>;
export type WorkspaceChangesInput = z.input<typeof workspaceChanges>;
