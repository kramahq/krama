/*
 * What an agent is given besides its own prompt: an instructions file and skills. The wrappers read them from `workspace`
 * and, under its old name, from `memory`. Everything in Krama that reads or changes them goes through here, so the two
 * names cannot come to mean different things.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The two names of the block, the current one first. */
export const AGENT_BLOCKS = ['workspace', 'memory'] as const;
export type AgentBlockName = (typeof AGENT_BLOCKS)[number];

export interface AgentBlock {
  /** Under which name it was found; what is added to it is written there. */
  name: AgentBlockName;
  /** The path of an instructions file, as the config writes it. */
  instructions?: string;
  /** Instructions written in the block itself. Only `workspace` has them. */
  text?: string;
  /** Every entry of the list, as it is written: its place in the list is how one is changed or removed. */
  skills: unknown[];
}

export interface AgentBlockProblem {
  /** Below the config: `workspace.skills[0]`. */
  path: string;
  code: 'workspace_and_memory' | 'workspace_invalid' | 'skill_from_git' | 'workspace_directory';
  /** `workspace_directory` is the one that does no harm: Krama leaves it out. */
  severity: 'error' | 'warning';
  message: string;
}

/** The block a config has, or `undefined`. A `workspace` that is no block at all is `agentBlockProblems`' business. */
export function agentBlock(config: Obj | undefined): AgentBlock | undefined {
  const name = AGENT_BLOCKS.find((n) => isObj(config?.[n]));
  if (!name) return undefined;
  const block = config![name] as Obj;
  const { instructions } = block;
  const text = name === 'workspace' && isObj(instructions) ? instructions['text'] : undefined;
  return {
    name,
    ...(typeof instructions === 'string' && instructions ? { instructions } : {}),
    ...(typeof text === 'string' ? { text } : {}),
    skills: Array.isArray(block['skills']) ? block['skills'] : [],
  };
}

/** The skill folders of a block, by path. */
export const skillPaths = (block: AgentBlock | undefined): string[] =>
  (block?.skills ?? []).filter((s): s is string => typeof s === 'string' && s !== '');

/** The same config with the block's file paths rewritten. The input is not changed. */
export function mapAgentFiles(config: Obj, to: (path: string) => string): Obj {
  const block = agentBlock(config);
  if (!block) return config;
  const next: Obj = { ...(config[block.name] as Obj) };
  if (block.instructions) next['instructions'] = to(block.instructions);
  if (Array.isArray(next['skills']))
    next['skills'] = next['skills'].map((s) => (typeof s === 'string' && s ? to(s) : s));
  return { ...config, [block.name]: next };
}

const KNOWN = ['directory', 'instructions', 'skills', '$comment'];

/**
 * What a pack may not say in its `workspace` block. The wrapper refuses most of it when the agent starts; here it is said
 * while the pack is written. Three things the wrapper would take are refused because of what Krama promises: a block kept
 * in another file and skills fetched at every start could change after a person allowed the pack, and where an agent works
 * is the run's to say.
 */
export function agentBlockProblems(config: Obj): AgentBlockProblem[] {
  const block = config['workspace'];
  if (block === undefined) return [];
  const out: AgentBlockProblem[] = [];
  const add = (
    path: string,
    message: string,
    code: AgentBlockProblem['code'] = 'workspace_invalid',
  ) =>
    out.push({
      path,
      code,
      severity: code === 'workspace_directory' ? 'warning' : 'error',
      message,
    });
  if (config['memory'] !== undefined)
    add(
      'memory',
      '`memory` is the old name of `workspace`, and an agent with both does not start. Move its instructions and skills into `workspace`.',
      'workspace_and_memory',
    );
  if (!isObj(block)) {
    add(
      'workspace',
      typeof block === 'string'
        ? 'Write the block here. One kept in a file of its own is not read, because the file could change after the pack was allowed.'
        : 'This must be a block with `instructions` and `skills`.',
    );
    return out;
  }
  for (const key of Object.keys(block))
    if (!KNOWN.includes(key))
      add(`workspace.${key}`, `There is no setting "${key}" here. Known: instructions, skills.`);
  if (block['directory'] !== undefined)
    add(
      'workspace.directory',
      'This is left out: an agent works in the folder of its run.',
      'workspace_directory',
    );
  const { instructions, skills } = block;
  if (instructions !== undefined && !(typeof instructions === 'string' && instructions.trim())) {
    const text = isObj(instructions) ? instructions['text'] : undefined;
    if (!(typeof text === 'string' && text.trim()) || Object.keys(instructions as Obj).length > 1)
      add('workspace.instructions', 'Give the path of a file, or `{ text: "..." }`.');
  }
  if (skills !== undefined && !Array.isArray(skills))
    add('workspace.skills', 'This must be a list of skill folders.');
  else
    (skills ?? []).forEach((s: unknown, i: number) => {
      const path = `workspace.skills[${i}]`;
      if (typeof s === 'string' && s.trim()) return;
      if (isObj(s) && 'git' in s)
        add(
          path,
          'An agent does not fetch a skill from a repository when it starts: it could be another one than the one that was allowed. Copy the skill into the pack.',
          'skill_from_git',
        );
      else add(path, 'Give the path of a skill folder.');
    });
  return out;
}
