import { z } from 'zod';

/** ISO-8601 UTC timestamp. */
export const iso = z.iso.datetime();

/** Opaque prefixed id, e.g. `run_01J…`. */
export const id = <P extends string>(prefix: P) => z.templateLiteral([prefix, '_', z.string()]);

/** The control-plane HTTP API path an agent's artifact reads go through (API version 1). */
export const API_BASE_PATH = '/api/v1' as const;

/** The states an agent process can report. */
export const agentStatus = z.enum(['starting', 'idle', 'busy', 'unhealthy', 'stopped']);

/** One entry of a workspace directory listing. */
export const treeEntry = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'dir']),
  size: z.number().optional(),
});

/** The git state of a workspace. */
export const gitStatus = z.object({
  branch: z.string().optional(),
  files: z.array(
    z.object({
      path: z.string(),
      status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']),
    }),
  ),
});
