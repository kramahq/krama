import type { CatalogueAgent, CatalogueAgentOrigin, CatalogueAgentRisk } from '@kramahq/contract';
import type { Tone } from './status';
import { RISK } from './tool-words';

/*
 * The plain words for an agent in the catalogue. Never show the raw value from the API (`unknown`, `embedded`,
 * `installed`). Whether it is allowed, and whether it can run somewhere, use the tool words (`STATUS`, `VERDICT`).
 */

export const AGENT_RISK: Record<
  CatalogueAgentRisk,
  { label: string; tone: Tone; sentence: string }
> = {
  ...RISK,
  unknown: {
    label: 'Not known',
    tone: 'warn',
    sentence: 'Krama cannot tell what it can change. Read what it carries before you use it.',
  },
};

export const AGENT_ORIGIN: Record<CatalogueAgentOrigin, string> = {
  reviewed: 'Reviewed by Krama',
  installed: 'Installed here',
  home: 'Made here',
  pack: 'From a pack',
};

export const COST: Record<CatalogueAgent['cost']['level'], string> = {
  low: 'Low cost',
  medium: 'Medium cost',
  high: 'High cost',
  unknown: 'Cost not known',
};

/** The two kinds of agent, as a filter and as a word. */
export const AGENT_KIND: Record<CatalogueAgent['kind'], string> = {
  independent: 'Independent',
  part_of_pack: 'Part of a pack',
};

/** What choosing the agent writes into a team. */
export const WRITES: Record<CatalogueAgent['source']['kind'], string> = {
  embedded: 'A full copy is written into the team, so the pack needs nothing from this instance.',
  git: 'The team refers to it in git, pinned to this exact commit.',
  external: 'Adding it writes its address into the pack. Someone else runs it.',
  config: 'It is written inside its pack and nowhere else.',
};
