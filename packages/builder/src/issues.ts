import type { StudioIssue } from '@kramahq/contract';
import { parsePath } from './edit.js';

type Part = NonNullable<StudioIssue['target']>['part'];

/** What a pack loader reports: the shape `@kramahq/pack` gives its issues. */
export interface LoaderIssue {
  severity: 'error' | 'warning';
  code: string;
  path: string;
  message: string;
}

const FIX: Record<string, string> = {
  unbound_variable: 'Give it the key under its secrets.',
  tool_refused:
    'Remove the tool and add it again. You are then asked whether it may be used without asking.',
  secret_in_config:
    'Take the value out and name a secret instead. A secret is never written in a pack.',
  backend_unknown: 'Choose what this agent runs on.',
  backend_not_allowed:
    'Choose a backend this instance allows, or ask an administrator to allow this one.',
  cannot_orchestrate:
    'Run the lead on a backend that can lead a team, or make another agent the lead.',
  unreachable_agent: 'Say who calls it, or remove it.',
  skill_from_git:
    'Remove it here, then add it again with Add a skill, From a repository. That copies it into the pack.',
  workspace_and_memory: 'Move what is under memory into workspace, in the pack file.',
  file_missing: 'Add the file to the pack, or remove the reference to it.',
  invalid_skill: 'A skill is a folder with a SKILL.md that has a name and a description.',
  external_needs_description: 'Say what this agent does, so its callers know when to use it.',
  bad_external_url: 'Give the http or https address of its agent card.',
  missing_agent_card: 'Give the agent a name and say what it does.',
  agent_source:
    'An agent is written here, taken from git, or run by someone else: exactly one of the three.',
  git_source_failed: 'Check the address and that this instance can reach the repository.',
};

function partOf(path: string, code: string): { agent?: string; part: Part } {
  const p = parsePath(path.replace(/\.git\(config\)/, '.config'));
  if (p[0] !== 'agents' || typeof p[1] !== 'string') {
    if (p[0] === 'inputsSchema') return { part: 'inputs' };
    if (p[0] === 'orchestrator') return { part: 'team' };
    return { part: code === 'graph' ? 'calls' : 'pack' };
  }
  const agent = p[1];
  const rest = p.slice(2).map(String);
  let part: Part = 'team';
  if (rest[0] === 'subAgents') part = 'calls';
  else if (rest[0] === 'secrets' || code === 'unbound_variable' || code === 'secret_in_config')
    part = 'secrets';
  else if (rest[0] === 'git' || rest[0] === 'external') part = 'source';
  else if (rest[0] === 'config') {
    if (rest[1] === 'mcp') part = 'tools';
    else if (rest[1] === 'workspace' || rest[1] === 'memory')
      part = rest[2] === 'skills' ? 'skills' : 'instructions';
    else if (rest[1] === 'agentCard') part = code === 'no_skills' ? 'calls' : 'team';
    else if (/prompt|instruction/i.test(rest.at(-1) ?? '')) part = 'instructions';
    else part = 'runs_on';
  }
  if (code === 'file_missing' && part === 'team') part = 'file';
  return { agent, part };
}

/** A loader's issue as the Studio gives it: its message, with the thing to open and, when there is one, what to do. */
export function toStudioIssue(i: LoaderIssue): StudioIssue {
  // The loader writes for whoever edits the pack file. In the Studio nobody sees that file, so it is said in plain words.
  const variable =
    i.code === 'unbound_variable'
      ? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(i.message)?.[1]
      : undefined;
  return {
    severity: i.severity,
    code: i.code,
    path: i.path,
    message: variable ? `It needs the key ${variable} and does not have it yet` : i.message,
    target: { ...partOf(i.path, i.code), ...(variable ? { variable } : {}) },
    ...(FIX[i.code] ? { fix: FIX[i.code]! } : {}),
  };
}
