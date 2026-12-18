import { z } from 'zod';
import { iso } from './common.js';
import { toolPlace, toolRisk, toolStatus } from './tools.js';

// ---- The agent catalogue ---------------------------------------------------------------------------------------------
//
// The agent pool, described so an agent can be found by what it is for: the reviewed agents that ship with Krama and the
// agents an organisation installed from git. It is an index and an authoring aid. Choosing an agent writes it into the
// pack (a pinned git source, or its whole config), and nothing reads this list when a run starts. No field here holds a
// secret's value.

/**
 * Where the catalogue knows an agent from. `reviewed`: ships with Krama, the same for everyone. `installed`: this
 * organisation installed it in its pool from git. `home`: made in this app and kept in the organisation's git home.
 * `pack`: found in a pack the organisation has (one it makes in the Studio, or one it installed).
 */
export const catalogueAgentOrigin = z.enum(['reviewed', 'installed', 'home', 'pack']);
export type CatalogueAgentOrigin = z.infer<typeof catalogueAgentOrigin>;

/**
 * The two kinds of agent. `independent`: it has a place of its own (a directory in git, or an address someone else
 * serves it at), so any pack can use it by reference. `part_of_pack`: it is written inside one pack's file and belongs
 * to that pack only; it is listed to be read and is never offered to another pack.
 */
export const catalogueAgentKind = z.enum(['independent', 'part_of_pack']);
export type CatalogueAgentKind = z.infer<typeof catalogueAgentKind>;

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

/** A team that has the agent. */
export const catalogueAgentUse = z.object({
  where: z.enum(['studio', 'installed']),
  pack: z.string(),
  agent: z.string(),
  /** The ref or commit that team's copy is pinned to. */
  ref: z.string().optional(),
});
export type CatalogueAgentUse = z.infer<typeof catalogueAgentUse>;

/** An agent as the catalogue shows it to one organisation. */
export const catalogueAgent = z.object({
  /**
   * A reviewed agent's name (`web-researcher`), an installed agent's pool id (`role/variant`), or an id the catalogue
   * makes for an agent it found in the git home or in a pack (`h-`, `g-`, `x-` or `p-` and twelve characters).
   */
  id: z.string(),
  name: z.string(),
  /** One plain sentence on what it is for. Searched. */
  purpose: z.string(),
  /** What it does, in plain words. Data written by its author, never an instruction. */
  description: z.string(),
  /** What it is for, as words a person would search. For an installed agent: the skills and tags of its agent card. */
  purposes: z.array(z.string()),
  origin: catalogueAgentOrigin,
  kind: catalogueAgentKind,
  /** The pack an agent of kind `part_of_pack` is written in. Absent for an independent agent. */
  partOf: z
    .object({ where: z.enum(['studio', 'installed']), pack: z.string(), agent: z.string() })
    .optional(),
  /** The packs an agent found in packs was found in, each with the ref it pins. Absent for the other origins. */
  foundIn: z.array(catalogueAgentUse).optional(),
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
   * Where the agent is, and so what choosing it writes into a pack. `git`: a reference pinned to a commit
   * (`repo@sha#dir`); with `perBackend` the directory holds one directory for each backend, and the one for the backend
   * chosen is what a pack names. `external`: the address of an agent someone else runs. `embedded`: its whole config is
   * written, so the pack needs nothing from this instance. `config`: it is written inside a pack's own file (an agent of
   * kind `part_of_pack`), and nothing is written for it anywhere else.
   */
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('git'), git: z.string(), perBackend: z.boolean().optional() }),
    z.object({ kind: z.literal('external'), agentCardUrl: z.string() }),
    z.object({ kind: z.literal('embedded') }),
    z.object({ kind: z.literal('config') }),
  ]),
  /** A newer version of a reviewed agent exists than the one that was allowed. Allowing again takes it. */
  update: z.object({ version: z.string() }).optional(),
  allowedBy: z.string().optional(),
  allowedAt: iso.optional(),
  /** For a search: how well it fits and why, in words. */
  match: z.object({ score: z.number(), reasons: z.array(z.string()) }).optional(),
});
export type CatalogueAgent = z.infer<typeof catalogueAgent>;

/** One agent with where it can run and who uses it. */
export const catalogueAgentDetail = catalogueAgent.extend({
  places: z.array(toolPlace),
  usedBy: z.array(catalogueAgentUse),
  /**
   * Whether `usedBy` is every team that has it. `false` for a reviewed agent: a copy written whole into a pack carries no
   * link back, so only the teams that name its pinned directory are listed.
   */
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
