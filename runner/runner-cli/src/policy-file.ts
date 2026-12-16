import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LocalPolicy } from '@kramahq/runner-core';

/**
 * The local policy file: what this machine allows, written by the person in the terminal and out of the control plane's
 * reach (ADR-0035). It lives in the user's own folder, readable and writable by the user only.
 *
 * HANDOVER (M13.3e to M13.3c): this is a clearly marked minimal writer so that `krama runner connect` can record the
 * three answers it asks for. M13.3c owns the real policy (consent by digest, pre-approved sources, MCP servers,
 * backends). When its policy API is on main, replace `readPolicyFile`, `writePolicyFile` and `toCorePolicy` with it; the
 * callers (`connect`, `run`, `status`) only use these three functions and `PolicyAnswers`.
 */
export interface PolicyAnswers {
  version: 1;
  /** Takes runs nobody is watching (scheduled and long runs). Off unless the person said yes. */
  acceptUnattended: boolean;
  /** Folders agents may work in. */
  workspaceRoots: string[];
  /** Keep this computer awake while a run is active (acted on by M13.3h). */
  keepAwake: boolean;
  /** Backends allowed; absent: all the runner knows. */
  allowedBackends?: string[];
}

export const DEFAULT_POLICY = (home: string): PolicyAnswers => ({
  version: 1,
  acceptUnattended: false,
  workspaceRoots: [home],
  keepAwake: true,
});

/** The policy on disk, or `undefined` when none was written. A file that cannot be read stops the runner: it fails closed. */
export async function readPolicyFile(path: string): Promise<PolicyAnswers | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  const v = JSON.parse(text) as Partial<PolicyAnswers>;
  if (
    v.version !== 1 ||
    typeof v.acceptUnattended !== 'boolean' ||
    typeof v.keepAwake !== 'boolean' ||
    !Array.isArray(v.workspaceRoots) ||
    !v.workspaceRoots.every((r) => typeof r === 'string')
  )
    throw new Error(
      `${path} is not a runner policy; remove it and run "krama runner connect" again`,
    );
  return v as PolicyAnswers;
}

export async function writePolicyFile(path: string, policy: PolicyAnswers): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

/** What the runner core enforces from the file. */
export function toCorePolicy(p: PolicyAnswers): LocalPolicy {
  return {
    workspaceRoots: p.workspaceRoots,
    ...(p.allowedBackends ? { allowedBackends: p.allowedBackends } : {}),
  };
}
