import {
  agentBlock,
  skillPaths,
  type BackendDescriptor,
  type Pack,
  type StudioIssue,
  type StudioOutline,
} from '@kramahq/contract';
import { agentName } from './agent-name';
import { agentSetup, type SetupDefinition } from './agent-setup';
import { asObject } from './pack-inputs';

/*
 * What a picture of a team is drawn from, and how it is laid out. A pack and a Studio outline both become the same plain
 * model, so there is one picture (`components/team-map.tsx`) wherever a team is shown.
 */

export interface TeamMapCall {
  agent: string;
  /** When the caller uses it. */
  hint?: string | undefined;
}

export interface TeamMapAgent {
  id: string;
  /** Its role as written; the map puts an id into words. */
  name: string;
  lead?: boolean | undefined;
  description?: string | undefined;
  runsOn?: string | undefined;
  model?: string | undefined;
  /** Where its setup comes from, in words. */
  source?: string | undefined;
  calls: readonly TeamMapCall[];
  tools?: number | undefined;
  skills?: number | undefined;
  /** Run by someone else. */
  external?: boolean | undefined;
  /** The run can do without it. */
  optional?: boolean | undefined;
  /** Something about it has to be fixed. */
  problem?: boolean | undefined;
}

const count = (v: unknown): number =>
  Array.isArray(v) ? v.length : Object.keys(asObject(v) ?? {}).length;

/** The team of a pack: its agents, or the roles of one that still has only a roster. */
export function teamOfPack(
  pack: Pack,
  backends: BackendDescriptor[],
  definitions: SetupDefinition[],
): TeamMapAgent[] {
  if (!pack.agents || !pack.orchestrator)
    return (pack.roster ?? []).map((r) => ({
      id: r.role,
      name: r.role,
      calls: [],
      optional: r.optional,
    }));
  return Object.entries(pack.agents).map(([id, a]) => {
    const setup = agentSetup(a, backends, definitions);
    return {
      id,
      name: a.role ?? id,
      lead: id === pack.orchestrator,
      description: a.description,
      runsOn: backends.find((b) => b.id === setup.backend)?.label ?? setup.backend,
      model: setup.model,
      source: a.external
        ? `Run by someone else, ${a.external.endpointUrlOverride ?? a.external.agentCardUrl}`
        : (a.git ??
          (a.definition ? `Agent catalogue, ${a.definition}` : a.config && 'Written in this pack')),
      calls: a.subAgents ?? [],
      tools: count(a.config?.['mcp']),
      skills: skillPaths(agentBlock(a.config)).length,
      external: !!a.external,
    };
  });
}

/** The team of a pack in the Studio. An agent an error is about needs fixing; a warning does not flag it. */
export function teamOfOutline(
  outline: StudioOutline,
  issues: readonly StudioIssue[] = [],
): TeamMapAgent[] {
  const wrong = new Set(issues.filter((i) => i.severity === 'error').map((i) => i.target?.agent));
  return outline.agents.map((a) => ({
    id: a.id,
    name: a.role || a.id,
    lead: a.lead || a.id === outline.lead,
    description: a.description,
    runsOn: a.backend?.label,
    model: a.model,
    source:
      a.source ??
      (a.external
        ? `Run by someone else, ${a.external.agentCardUrl}`
        : a.kind === 'own'
          ? 'Written in this pack'
          : undefined),
    calls: a.calls,
    tools: a.tools.length,
    skills: a.skills.length,
    external: a.kind === 'external',
    problem: wrong.has(a.id),
  }));
}

/** An agent as it stands in the picture. */
export interface MapNode extends TeamMapAgent {
  /** The name a person reads. */
  label: string;
  /** Who calls it, and when. */
  callers: { id: string; hint?: string | undefined }[];
  /** What is wrong with it, in words. */
  wrong?: string | undefined;
}

/** The agents one agent calls, drawn together under it. */
export interface MapGroup {
  caller: string;
  members: string[];
}

export interface TeamPicture {
  nodes: Map<string, MapNode>;
  lead: string | undefined;
  /** The lead's first, then the others in the order their callers are met. An agent is in one group only. */
  groups: MapGroup[];
  /** Agents nobody calls. When there is no lead this is everybody. */
  loose: string[];
}

/** Works out who is drawn where. Never throws on a pack that is wrong: a loop or an unknown agent is said in the picture. */
export function pictureOf(agents: readonly TeamMapAgent[]): TeamPicture {
  const nodes = new Map<string, MapNode>();
  const names = new Map<string, number>();
  for (const a of agents) {
    const label = agentName(a.name || a.id);
    names.set(label, (names.get(label) ?? 0) + 1);
  }
  for (const a of agents) {
    const label = agentName(a.name || a.id);
    // Two agents with the same role are told apart by their ids.
    nodes.set(a.id, {
      ...a,
      label: names.get(label)! > 1 ? agentName(a.id) : label,
      callers: [],
      wrong: a.problem ? 'Needs fixing' : undefined,
    });
  }
  for (const a of agents)
    for (const c of a.calls) {
      let to = nodes.get(c.agent);
      if (!to) {
        to = {
          id: c.agent,
          name: c.agent,
          label: agentName(c.agent),
          calls: [],
          callers: [],
          wrong: 'It is called, but it is not in the team',
        };
        nodes.set(c.agent, to);
      }
      to.callers.push({ id: a.id, hint: c.hint });
    }
  for (const id of nodes.keys())
    if (reaches(nodes, id, id)) {
      const n = nodes.get(id)!;
      n.wrong ??= 'It ends up calling itself';
    }

  const lead = agents.find((a) => a.lead)?.id;
  const drawn = new Set<string>();
  const groups: MapGroup[] = [];
  const walk = (from: string[]) => {
    const next = [...from];
    for (let caller = next.shift(); caller !== undefined; caller = next.shift()) {
      const members: string[] = [];
      for (const c of nodes.get(caller)!.calls)
        if (!drawn.has(c.agent)) {
          drawn.add(c.agent);
          members.push(c.agent);
        }
      if (members.length > 0) groups.push({ caller, members });
      next.push(...members);
    }
  };
  if (lead) {
    drawn.add(lead);
    walk([lead]);
  }
  const loose = [...nodes.keys()].filter(
    (id) => !drawn.has(id) && (!lead || nodes.get(id)!.callers.length === 0),
  );
  for (const id of loose) drawn.add(id);
  if (lead) walk(loose);
  // What is left is a loop nobody outside it calls.
  const rest = [...nodes.keys()].filter((id) => !drawn.has(id));
  return { nodes, lead, groups, loose: [...loose, ...rest] };
}

function reaches(nodes: Map<string, MapNode>, from: string, to: string): boolean {
  const seen = new Set<string>();
  const next = [from];
  while (next.length > 0)
    for (const c of nodes.get(next.pop()!)?.calls ?? []) {
      if (c.agent === to) return true;
      if (!seen.has(c.agent)) {
        seen.add(c.agent);
        next.push(c.agent);
      }
    }
  return false;
}

/** Splits a group into rows of about the same length, so a last row is never one agent on its own under six. */
export function rowsOf<T>(items: readonly T[], perRow: number): T[][] {
  const rows = Math.ceil(items.length / Math.max(1, perRow));
  const out: T[][] = [];
  let at = 0;
  for (let i = 0; i < rows; i++) {
    const n = Math.ceil((items.length - at) / (rows - i));
    out.push(items.slice(at, at + n));
    at += n;
  }
  return out;
}

/** What the team runs on, said once: the backend all of them share, and the model when that is shared too. */
export function sharedSetup(
  nodes: Iterable<MapNode>,
): { runsOn: string; model: string | undefined; sameModel: boolean } | undefined {
  const all = [...nodes].filter((n) => !n.wrong || n.runsOn);
  const first = all[0];
  if (!first?.runsOn || all.some((n) => n.runsOn !== first.runsOn)) return undefined;
  const sameModel = all.every((n) => n.model === first.model);
  return { runsOn: first.runsOn, model: sameModel ? first.model : undefined, sameModel };
}

/** What the agents of a pack are called in its picture, by id. */
export const teamNames = (pack: Pack): ReadonlyMap<string, string> =>
  new Map([...pictureOf(teamOfPack(pack, [], [])).nodes].map(([id, n]) => [id, n.label]));
