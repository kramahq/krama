import type { MemoryContext, MemoryLevel } from './types.js';

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Project and agent names become folder names, so only plain ones are allowed: no separators, no `..`, no leading
 * dot, no trailing dot (Windows drops it), nothing outside letters, digits, `.`, `_`, `-`.
 */
export function isSafeName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= 100 &&
    SAFE_NAME.test(name) &&
    !name.includes('..') &&
    !name.endsWith('.')
  );
}

/** Most general first. A later level wins when two records disagree. */
export const DEFAULT_LEVELS: MemoryLevel[] = [
  { name: 'project', dir: (c) => (isSafeName(c.project) ? `projects/${c.project}` : undefined) },
  { name: 'agent', dir: (c) => (isSafeName(c.agent) ? `agents/${c.agent}` : undefined) },
  {
    name: 'agent-in-project',
    dir: (c) =>
      isSafeName(c.agent) && isSafeName(c.project)
        ? `agents/${c.agent}/projects/${c.project}`
        : undefined,
  },
];

/** Which level a relative file path belongs to, and the project and agent its folder names. */
export function levelOf(
  path: string,
  levels: MemoryLevel[] = DEFAULT_LEVELS,
): { level: string; project?: string; agent?: string } | undefined {
  if (path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return undefined;
  const parts = path.split('/');
  const file = parts.pop();
  if (!file || parts.length === 0 || parts.some((p) => p === '' || p === '.' || p === '..'))
    return undefined;
  const dir = parts.join('/');

  // Read the names out of the folder, then ask each level whether it would use exactly this folder. That keeps
  // levels as plain functions: a new one needs no matching rule here.
  const ctx: MemoryContext = {};
  for (let i = 0; i + 1 < parts.length; i++) {
    if (parts[i] === 'projects') ctx.project = parts[i + 1];
    else if (parts[i] === 'agents') ctx.agent = parts[i + 1];
  }
  for (let i = levels.length - 1; i >= 0; i--) {
    const level = levels[i]!;
    if (level.dir(ctx) !== dir) continue;
    const out: { level: string; project?: string; agent?: string } = { level: level.name };
    if (ctx.project !== undefined && dirUses(dir, 'projects', ctx.project))
      out.project = ctx.project;
    if (ctx.agent !== undefined && dirUses(dir, 'agents', ctx.agent)) out.agent = ctx.agent;
    return out;
  }
  return undefined;
}

function dirUses(dir: string, marker: string, name: string): boolean {
  return `/${dir}/`.includes(`/${marker}/${name}/`);
}
