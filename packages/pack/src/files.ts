import { isAbsolute, posix, resolve } from 'node:path';
import type { ResolvedAgent } from './load.js';

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The config with the paths of the files it points at (`memory.instructions`, each `memory.skills[]`) made absolute against
 * `dir`, the directory they were written for. The wrapper resolves them against its own config file, which Krama writes
 * elsewhere, so a relative path would not be found. The input is not changed.
 */
export function withAbsolutePaths(
  config: Record<string, unknown>,
  dir: string,
): Record<string, unknown> {
  const memory = config['memory'];
  if (!isObject(memory)) return config;
  const at = (p: unknown) => (typeof p === 'string' && !isAbsolute(p) ? resolve(dir, p) : p);
  const next: Record<string, unknown> = { ...memory };
  if ('instructions' in next) next['instructions'] = at(next['instructions']);
  if (Array.isArray(next['skills'])) next['skills'] = next['skills'].map(at);
  return { ...config, memory: next };
}

/**
 * The checkout an installed source's folder is in: `dir` is exactly `path` in it. Never a folder above the checkout: a path
 * that leaves it, which no source may have, gives `dir` itself.
 */
export function checkoutOf(dir: string, path: string): string {
  const parts = posix
    .normalize(path.replaceAll('\\', '/'))
    .split('/')
    .filter((p) => p && p !== '.');
  return parts.includes('..') ? resolve(dir) : resolve(dir, ...parts.map(() => '..'));
}

/**
 * The folder an agent's files must be in to be sent to another machine: the pack's own folder for an agent whose config is
 * in the pack file, the whole checkout for one taken from a repository. The checkout is what the source says it is, never
 * worked out from a path that a pack wrote.
 */
export const filesRoot = (agent: Pick<ResolvedAgent, 'dir' | 'checkout'>): string | undefined =>
  agent.checkout ?? agent.dir;

/** One agent's wrapper config as it is started: its file paths absolute, and the folder those files belong to. */
export interface AgentConfigFiles {
  config: Record<string, unknown>;
  root?: string;
}

/** What an agent of a loaded pack is started from; `undefined` for one without a config (an external agent). */
export function agentConfigFiles(
  agent: Pick<ResolvedAgent, 'config' | 'dir' | 'checkout'>,
): AgentConfigFiles | undefined {
  if (!agent.config) return undefined;
  const root = filesRoot(agent);
  return {
    config: agent.dir ? withAbsolutePaths(agent.config, agent.dir) : agent.config,
    ...(root ? { root } : {}),
  };
}
