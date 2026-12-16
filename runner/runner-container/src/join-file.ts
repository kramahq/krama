import { readFileSync, rmSync } from 'node:fs';
import { RunnerConfigError } from './config.js';

/**
 * A sandbox that was started before its run existed (a warm sandbox) cannot be given its identity in its environment.
 * `KRAMA_JOIN_FILE` names a file the provisioner writes into the running sandbox once it is claimed: JSON with
 * `runnerId`, `token`, and optionally `orgId` and `runId`. The runner waits for it (at most `KRAMA_JOIN_FILE_WAIT_SEC`,
 * default 1 hour), reads it, deletes it, and carries on exactly as if those had been in its environment.
 */
export async function applyJoinFile(
  env: NodeJS.ProcessEnv,
  options: { pollMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<NodeJS.ProcessEnv> {
  const path = env['KRAMA_JOIN_FILE']?.trim();
  if (!path) return env;
  const waitSec = Number(env['KRAMA_JOIN_FILE_WAIT_SEC'] ?? 3600);
  if (!Number.isFinite(waitSec) || waitSec < 0 || waitSec > 7 * 86_400)
    throw new RunnerConfigError('KRAMA_JOIN_FILE_WAIT_SEC must be a number of seconds');
  const pollMs = options.pollMs ?? 500;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = Date.now() + waitSec * 1000;
  for (;;) {
    let text: string | undefined;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new RunnerConfigError(
          `KRAMA_JOIN_FILE cannot be read: ${(e as NodeJS.ErrnoException).code ?? 'error'}`,
        );
    }
    if (text !== undefined && text.trim() !== '') {
      let parsed: { runnerId?: unknown; token?: unknown; orgId?: unknown; runId?: unknown };
      try {
        parsed = JSON.parse(text) as typeof parsed;
      } catch {
        // The provisioner writes it in one move, so a half-written file is not expected; wait for the next look.
        parsed = {};
      }
      if (typeof parsed.runnerId === 'string' && typeof parsed.token === 'string') {
        rmSync(path, { force: true });
        const out: NodeJS.ProcessEnv = { ...env };
        delete out['KRAMA_JOIN_FILE'];
        delete out['KRAMA_JOIN_FILE_WAIT_SEC'];
        out['KRAMA_RUNNER_ID'] = parsed.runnerId;
        out['KRAMA_JOIN_TOKEN'] = parsed.token;
        if (typeof parsed.orgId === 'string') out['KRAMA_ORG_ID'] = parsed.orgId;
        if (typeof parsed.runId === 'string') out['KRAMA_RUN_ID'] = parsed.runId;
        return out;
      }
    }
    if (Date.now() >= until)
      throw new RunnerConfigError('The join file did not appear: nobody claimed this sandbox');
    await sleep(pollMs);
  }
}
