import { z } from 'zod';

/**
 * `bundle.files`: a bundle may carry the instruction and skill files its agent's config names, so an agent on another
 * machine starts with them. The files are part of the bundle's bytes, so its digest covers them: a changed instruction is
 * another digest, and a person's machine asks again. A control plane does not send such a bundle to a runner that has not
 * turned the feature on, because an older one would start the agent without its files.
 */
export const BUNDLE_FILES_FEATURE = 'bundle.files' as const;

/** The folder, next to the agent's config on the runner's machine, that its files are written to. */
export const AGENT_FILES_DIR = 'agent-files';

/** How many files one agent may bring, and how many bytes they may hold together. */
export const MAX_AGENT_FILES = 1000;
export const MAX_AGENT_FILES_BYTES = 8 * 1024 * 1024;

/** The instruction and skill files a config names, as it writes them: `memory.instructions` and each `memory.skills[]`. */
export function namedAgentFiles(config: Record<string, unknown>): {
  instructions?: string;
  skills: string[];
} {
  const memory = config['memory'];
  if (typeof memory !== 'object' || memory === null) return { skills: [] };
  const { instructions, skills } = memory as Record<string, unknown>;
  return {
    ...(typeof instructions === 'string' && instructions ? { instructions } : {}),
    skills: Array.isArray(skills)
      ? skills.filter((s): s is string => typeof s === 'string' && s !== '')
      : [],
  };
}

/** Names Windows opens as devices whatever the directory and extension. */
export const WINDOWS_DEVICE =
  /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Why a path cannot be used for an agent's file, or `undefined` when it can. The rule is the same on every machine: a
 * relative path with forward slashes that stays inside its folder and that Linux, macOS and Windows can all hold.
 */
export function agentFilePathProblem(path: string): string | undefined {
  if (!path || path.length > 1024) return 'it is empty or longer than 1024 characters';
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..') return 'it does not stay inside its folder';
    if (part.length > 255) return 'a name in it is longer than 255 characters';
    // eslint-disable-next-line no-control-regex
    if (/[\\:*?"<>|\u0000-\u001f]/.test(part) || /[ .]$/.test(part) || WINDOWS_DEVICE.test(part))
      return 'not every system can hold a file of that name';
  }
  return undefined;
}

/**
 * The first path that cannot be there beside the others on a system that takes `Notes` and `notes` for one name: the same
 * file twice, or a file where another needs a folder.
 */
export function agentFilesClash(paths: readonly string[]): string | undefined {
  const files = new Set<string>();
  const folders = new Set<string>();
  for (const path of paths) {
    const key = path.toLowerCase();
    const parents = key
      .split('/')
      .slice(0, -1)
      .map((_, i, all) => all.slice(0, i + 1).join('/'));
    if (files.has(key) || folders.has(key) || parents.some((p) => files.has(p))) return path;
    files.add(key);
    for (const p of parents) folders.add(p);
  }
  return undefined;
}

/** One file of an agent, with its path under `AGENT_FILES_DIR`. */
export const agentFile = z.object({
  path: z.string().superRefine((path, ctx) => {
    const why = agentFilePathProblem(path);
    if (why) ctx.addIssue({ code: 'custom', message: `"${path.slice(0, 200)}": ${why}` });
  }),
  /** The bytes, base64. */
  data: z.base64(),
  /** Set for a script that may be run. */
  executable: z.literal(true).optional(),
});
export type AgentFile = z.infer<typeof agentFile>;

/** All files of one agent, within the limits both ends apply. */
export const agentFiles = z
  .array(agentFile)
  .max(MAX_AGENT_FILES)
  .refine((files) => agentFilesClash(files.map((f) => f.path)) === undefined, {
    message: 'Two files have names that not every system can tell apart',
  })
  .refine(
    (files) =>
      files.reduce((n, f) => n + (f.data.length * 3) / 4, 0) <=
      MAX_AGENT_FILES_BYTES + 2 * files.length,
    { message: `An agent's files hold more than ${MAX_AGENT_FILES_BYTES / 1024 / 1024} MB` },
  );
