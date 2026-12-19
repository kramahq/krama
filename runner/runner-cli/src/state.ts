import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** What the running runner tells `krama runner status`. Nothing secret. */
export interface RunnerState {
  pid: number;
  version: string;
  startedAt: string;
  /** `connecting` until the control plane has answered; `connected` while it is; `offline` between attempts. */
  connection: 'connecting' | 'connected' | 'offline';
  sessionId?: string;
  protocol?: number;
  /** Runs this runner holds a lease for, with the last change. */
  leases: { runId: string; state: 'renewed' | 'lapsed' | 'released'; at: string }[];
  /** The last thing that went wrong, in words for a person. */
  lastProblem?: { text: string; at: string };
  /**
   * While the WebSocket is blocked and the runner reaches Krama through the fallback (feature `rescue`): since when,
   * why the WebSocket fails, and how many attempts in a row failed.
   */
  fallback?: { since: string; reason: string; attempts: number };
  proxy?: string;
  caFile?: string;
  /** The version policy the server announced: channel, mode, minimum and recommended. */
  update?: {
    channel: string;
    mode: string;
    minimum?: string | undefined;
    recommended?: string | undefined;
    belowMinimum?: boolean;
  };
  updatedAt: string;
}

export async function writeState(path: string, state: RunnerState): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    await replace(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Windows refuses to replace a file another process has open (`krama runner status` reading it, an antivirus scan):
 * the rename fails with EPERM, EBUSY or EACCES for a moment. Try again for a short while rather than lose the state.
 */
async function replace(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
      await new Promise((r) => setTimeout(r, 5 + attempt * 5));
    }
  }
}

export async function readState(path: string): Promise<RunnerState | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as RunnerState;
  } catch {
    return undefined;
  }
}

export const clearState = (path: string) => rm(path, { force: true });
