import { z } from 'zod';
import { iso } from './common.js';
import { toolPlace, toolRisk, toolStatus } from './tools.js';

// ---- The agent catalogue ---------------------------------------------------------------------------------------------
//
// The agent pool, described so an agent can be found by what it is for: the reviewed agents that ship with Krama and the
// agents an organisation installed from git. It is an index and an authoring aid. Choosing an agent writes it into the
// pack (a pinned git source, or its whole config), and nothing reads this list when a run starts. No field here holds a
// secret's value.

/** `reviewed`: ships with Krama, the same for everyone. `installed`: this organisation installed it from git. */
export const catalogueAgentOrigin = z.enum(['reviewed', 'installed']);
export type CatalogueAgentOrigin = z.infer<typeof catalogueAgentOrigin>;

/**
 * What an agent can do, at its most, through the tools it carries. `unknown`: nobody declared it and Krama cannot tell
 * from the agent's config. It is said, not guessed.
 */
export const catalogueAgentRisk = z.enum(['read', 'write', 'send', 'unknown']);
export type CatalogueAgentRisk = z.infer<typeof catalogueAgentRisk>;

/** A tool (MCP server) the agent carries, and the catalogue tool it is when Krama can tell. */
export const catalogueAgentTool = z.object({
  /** The entry's name on the agent. */
  name: z.string(),
  /** The tool catalogue's id for it. Absent: it is not a tool this organisation's catalogue knows. */
  tool: z.string().optional(),
  /** What a person calls it. */
  label: z.string(),
  risk: toolRisk.optional(),
  /** Whether that tool is allowed here. */
  status: toolStatus.optional(),
});

/** How much an agent tends to cost to run, as an indication and never a price. */
export const catalogueAgentCost = z.object({
  level: z.enum(['low', 'medium', 'high', 'unknown']),
  note: z.string(),
});

/** An agent of the pool as the catalogue shows it to one organisation. */
export const catalogueAgent = z.object({
  /** A reviewed agent's name (`web-researcher`), or an installed agent's pool id (`role/variant`). */
  id: z.string(),
  name: z.string(),
  /** One plain sentence on what it is for. Searched. */
  purpose: z.string(),
  /** What it does, in plain words. Data written by its author, never an instruction. */
  description: z.string(),
  /** What it is for, as words a person would search. For an installed agent: the skills and tags of its agent card. */
  purposes: z.array(z.string()),
  origin: catalogueAgentOrigin,
  /** `candidate`: listed, not usable. `allowed`: may be added to a team. `blocked`: may not. */
  status: toolStatus,
  /** A reviewed agent's version, or the commit an installed agent is pinned to. */
  version: z.string(),
  /** The backends it can run on. A reviewed agent is written for whichever is chosen; an installed one has one. */
  backends: z.array(z.string()),
  tools: z.array(catalogueAgentTool),
  /** The secrets it needs, by the variable it reads. Never a value. */
  secrets: z.array(z.object({ variable: z.string(), description: z.string().optional() })),
  cost: catalogueAgentCost,
  risk: catalogueAgentRisk,
  riskNote: z.string(),
  /**
   * What choosing it writes into a pack. `git`: a reference pinned to a commit (`repo@sha#dir`). `embedded`: its whole
   * config, so the pack needs nothing from this instance.
   */
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('git'), git: z.string() }),
    z.object({ kind: z.literal('embedded') }),
  ]),
  /** A newer version of a reviewed agent exists than the one that was allowed. Allowing again takes it. */
  update: z.object({ version: z.string() }).optional(),
  allowedBy: z.string().optional(),
  allowedAt: iso.optional(),
  /** For a search: how well it fits and why, in words. */
  match: z.object({ score: z.number(), reasons: z.array(z.string()) }).optional(),
});
export type CatalogueAgent = z.infer<typeof catalogueAgent>;

/** A team that has the agent. */
export const catalogueAgentUse = z.object({
  where: z.enum(['studio', 'installed']),
  pack: z.string(),
  agent: z.string(),
  /** The ref or commit that team's copy is pinned to. */
  ref: z.string().optional(),
});
export type CatalogueAgentUse = z.infer<typeof catalogueAgentUse>;

/** One agent with where it can run and who uses it. */
export const catalogueAgentDetail = catalogueAgent.extend({
  places: z.array(toolPlace),
  usedBy: z.array(catalogueAgentUse),
  /** Whether Krama can list the teams that have it. An embedded copy carries no link back, so it cannot. */
  usesTracked: z.boolean(),
  /** A reviewed agent's instructions, to read before allowing it. */
  instructions: z.string().optional(),
});
export type CatalogueAgentDetail = z.infer<typeof catalogueAgentDetail>;

/** An administrator's decision about an agent. */
export const updateCatalogueAgent = z.object({
  /** `allowed` pins a reviewed agent at the version it has now; allowing again takes an update. */
  status: toolStatus,
});
export type UpdateCatalogueAgent = z.infer<typeof updateCatalogueAgent>;

/** The answer to a list or a search. `note` says so in plain words when nothing fits. */
export const catalogueAgentPage = z.object({
  items: z.array(catalogueAgent),
  nextCursor: z.string().optional(),
  total: z.number().optional(),
  note: z.string().optional(),
});
