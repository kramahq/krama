import type { RunLease } from '@kramahq/engine';

export interface SandboxLivenessOptions {
  /** Whether this server holds the organisation (an organisation it does not hold is not its to judge). */
  knows: (orgId: string) => boolean;
  /** The run's status from the shared store; `undefined` when the run does not exist. */
  status: (orgId: string, runId: string) => Promise<string | undefined>;
  isTerminal: (status: string) => boolean;
  /** The run's lease on the shared database, if it has one. */
  lease: (orgId: string, runId: string) => Promise<RunLease | undefined>;
  now: () => Date;
  /** How long a run that a server should be driving may have had no live lease before its sandbox is an orphan. Default 15 min. */
  graceMs?: number;
}

/**
 * Whether a sandbox must be kept, read only from state every replica shares (ADR-0035, M13.6b): the run's record and its lease.
 * "This process does not hold it" says nothing, because another replica may.
 *
 * - The run ended or no longer exists: an orphan.
 * - The run is being driven (planning, running), the sandbox is older than the grace period and the run has no live lease: its
 *   server is gone for good (a lapsed lease is taken over within seconds), an orphan.
 * - Anything else is kept, a run waiting for a person included (it has no lease, and its sandbox is tracked only by the server
 *   that placed it). Such a sandbox goes when the run ends or at its own lifetime, which every reaper enforces.
 */
export function sandboxLiveness(o: SandboxLivenessOptions) {
  return async (s: { orgId: string; runId: string; createdAt?: number }): Promise<boolean> => {
    if (!o.knows(s.orgId)) return true;
    const status = await o.status(s.orgId, s.runId);
    if (status === undefined || o.isTerminal(status)) return false;
    const driven = status === 'planning' || status === 'running';
    if (
      driven &&
      s.createdAt !== undefined &&
      o.now().getTime() - s.createdAt > (o.graceMs ?? 15 * 60_000)
    ) {
      const lease = await o.lease(s.orgId, s.runId);
      if (!lease || lease.expiresAt <= o.now().toISOString()) return false;
    }
    return true;
  };
}
