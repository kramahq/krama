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
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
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
