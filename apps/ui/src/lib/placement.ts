import type { AgentPlacement, Pack, PlacementRequest, PlacementTarget } from '@kramahq/contract';

/**
 * How the web app talks about where agents run (ADR-0035). A person chooses for the whole run: Automatic, their laptop or
 * hosted. An administrator may also choose per agent. Everything the engine decided, with its reasons, is shown on the
 * run; end users get a sentence, administrators every place that was looked at.
 */

export type RunOn = 'auto' | 'laptop' | 'hosted';

/** One agent's own choice: `inherit` follows the whole-run choice. */
export type AgentChoice = 'inherit' | 'hosted' | `runner:${string}`;

export interface RunTargetState {
  runOn: RunOn;
  /** The machine "My machine" means, when the person has more than one. */
  machineId?: string | undefined;
  agents: Record<string, AgentChoice>;
}

export const INITIAL_TARGET: RunTargetState = { runOn: 'auto', agents: {} };

const targetOfChoice = (c: AgentChoice): PlacementTarget | undefined =>
  c === 'inherit' ? undefined : c === 'hosted' ? 'hosted' : { runner: c.slice('runner:'.length) };

/** What to send with the run. Nothing when the person left everything Automatic (the pack's own wishes then apply). */
export function placementRequest(s: RunTargetState): PlacementRequest | undefined {
  const out: PlacementRequest = {};
  if (s.runOn === 'hosted') out.default = 'hosted';
  else if (s.runOn === 'laptop' && s.machineId) out.default = { runner: s.machineId };
  const agents: Record<string, PlacementTarget> = {};
  for (const [id, c] of Object.entries(s.agents)) {
    const t = targetOfChoice(c);
    if (t) agents[id] = t;
  }
  if (Object.keys(agents).length) out.agents = agents;
  return out.default || out.agents ? out : undefined;
}

/** The ids an administrator may place one by one: the orchestrator first, then the agents Krama runs. */
export function placeableAgents(pack: Pack | undefined): string[] {
  if (!pack) return [];
  if (!pack.agents || !pack.orchestrator) return ['orchestrator'];
  const rest = Object.entries(pack.agents)
    .filter(([id, a]) => id !== pack.orchestrator && !a.external)
    .map(([id]) => id);
  return [pack.orchestrator, ...rest];
}

/** Where an agent runs, in words for anyone. */
export function whereText(p: AgentPlacement): string {
  if (p.where.type === 'hosted') return 'A hosted sandbox';
  if (p.where.kind === 'inprocess') return 'This server';
  return p.where.name ?? 'A runner';
}
