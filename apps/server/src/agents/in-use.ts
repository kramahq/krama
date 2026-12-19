/** The part of a live agent that says which run it works for. */
export interface LiveAgent {
  definitionId: string;
  status: string;
  assignment?: { runId: string };
}

/**
 * Whether a live agent of `definitionId` works for a run of the organisation asked about. Agents carry only their run's
 * id, so the organisation's own store decides: a run it does not hold belongs to another organisation and does not
 * count, which keeps one organisation's runs from blocking another's agent changes (and from being visible to it).
 */
export async function liveAgentInOrg(
  agents: readonly LiveAgent[],
  definitionId: string,
  hasRun: (runId: string) => Promise<boolean>,
): Promise<boolean> {
  for (const a of agents) {
    if (a.definitionId !== definitionId || a.status === 'stopped' || !a.assignment) continue;
    if (await hasRun(a.assignment.runId)) return true;
  }
  return false;
}
