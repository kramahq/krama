import type { ReplayGuard } from '@kramahq/runner-link';

/**
 * The control plane's record of `replay: never` requests (PROTOCOL.md section 5), kept for the life of the run each
 * belongs to: the A2A sends, cancels and replies it opened, and the MCP calls it received. An id is tied to its run when
 * the stream is opened or served, and forgotten when the run is released.
 *
 * Kept in memory: the record does not survive a restart of the server. That is the limit, and it is safe here: a server
 * that restarts has no session to resume, so every runner gets a `reset`, and after a reset nothing of the old session
 * is sent again by either end (the runner keeps its own record of what it received for the life of each agent).
 */
export class RunReplayGuard implements ReplayGuard {
  private readonly ids = new Map<string, string | undefined>();
  private readonly byRun = new Map<string, Set<string>>();

  claim(requestId: string): boolean {
    if (this.ids.has(requestId)) return false;
    this.ids.set(requestId, undefined);
    return true;
  }

  release(requestId: string): void {
    const run = this.ids.get(requestId);
    this.ids.delete(requestId);
    if (run) this.byRun.get(run)?.delete(requestId);
  }

  /** Ties a claimed id to its run, so it is forgotten with the run. */
  associate(requestId: string, runId: string): void {
    if (!this.ids.has(requestId) || this.ids.get(requestId) === runId) return;
    this.ids.set(requestId, runId);
    let set = this.byRun.get(runId);
    if (!set) this.byRun.set(runId, (set = new Set()));
    set.add(requestId);
  }

  /** The run is over: its requests can no longer be opened again in any case, so their ids are dropped. */
  forgetRun(runId: string): void {
    for (const id of this.byRun.get(runId) ?? []) this.ids.delete(id);
    this.byRun.delete(runId);
  }

  get size(): number {
    return this.ids.size;
  }
}
