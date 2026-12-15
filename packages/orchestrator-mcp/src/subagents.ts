import type { AgentRef } from '@kramahq/engine';

/** One entry of an a2a-wrapper `subAgents.agents[]` list. */
export interface SubAgentEntry {
  name: string;
  agentCardUrl: string;
  endpointUrlOverride?: string | undefined;
  auth?:
    | { mode: 'none' }
    | { mode: 'bearer'; token: string }
    | { mode: 'api_key'; [k: string]: unknown };
}

/** The wrapper's shared `subAgents` config section. The wrapper turns it into the reserved `a2a-subagents` MCP entry (a2a-mcp-skillmap). */
export interface SubAgentsConfig {
  agents: SubAgentEntry[];
  options: { responseMode: 'artifact' | 'message'; probeTimeoutMs: number; syncBudgetMs: number };
}

export interface SubAgentsOptions {
  /** How long skillmap waits for an agent card at startup. Default 5 s. */
  probeTimeoutMs?: number;
  /**
   * How long a call blocks before skillmap returns a task handle. Default 30 s. The same budget is how long each
   * `task_result` / `task_status` call waits for the task (skillmap has no separate wait argument), so a tiny value
   * makes those calls return at once and the model loop on them. Keep it well under the backend's own limit on how long
   * one tool call may take.
   */
  syncBudgetMs?: number;
}

/** Roles become tool prefixes, so keep them to a safe alphabet. */
export const subAgentName = (role: string): string =>
  role.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');

/** A `subAgents` section for any agent, from the entries it may call. The caller can reach exactly these and nothing else. */
export function subAgentsConfig(
  entries: readonly SubAgentEntry[],
  o: SubAgentsOptions = {},
): SubAgentsConfig {
  return {
    agents: [...entries],
    options: {
      responseMode: 'artifact',
      probeTimeoutMs: o.probeTimeoutMs ?? 5_000,
      syncBudgetMs: o.syncBudgetMs ?? 30_000,
    },
  };
}

/** The agent card address of a running agent. */
export const cardUrl = (agent: { url: string }): string =>
  `${agent.url.replace(/\/$/, '')}/.well-known/agent-card.json`;

/**
 * The orchestrator's `subAgents` section, generated from the run's resolved roster: one entry per local worker,
 * pointing at that worker's agent card. The orchestrator can only reach agents that are listed here, which is how
 * the allowed-agents rule holds in `native` mode without a handler to check it.
 */
export function buildSubAgents(
  workers: readonly AgentRef[],
  o: SubAgentsOptions = {},
): SubAgentsConfig {
  return subAgentsConfig(
    workers.map((w) => ({
      name: subAgentName(w.role),
      agentCardUrl: cardUrl(w),
      auth: { mode: 'none' as const },
    })),
    o,
  );
}
