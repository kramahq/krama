import type { BackendDescriptor, BackendOption, StudioChange } from '@kramahq/contract';

/*
 * The settings of an agent beside its model, instructions and tools: the few a person is likely to want, in plain words,
 * and every other one its backend takes, as the backend describes it. The second list is read from the backend, so an
 * option a new wrapper brings is there without anybody adding it here.
 */

type Obj = Record<string, unknown>;
type EditPath = (string | number)[];
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface Setting {
  /** Where it is in the agent's config. */
  path: string[];
  label: string;
  help?: string;
  /** What it says when nothing is set. */
  unset: string;
  /** The values to choose from; without them it is a number. */
  options?: { value: string; label: string }[];
  /** A number as a person says it, for one kept in a smaller unit. */
  per?: number;
}

const THINKING: Setting['options'] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Very high' },
];
const thinks = (path: string[], more: Setting['options'] = []): Setting => ({
  path,
  label: 'How hard it thinks',
  help: 'More takes longer and costs more',
  unset: 'It decides itself',
  options: [...THINKING!, ...more!],
});
const permission: Setting = {
  path: ['interactions', 'mode'],
  label: 'When it needs permission',
  unset: 'Its own rules decide',
  options: [{ value: 'ask', label: 'It asks a person' }],
};
const timeout: Setting = {
  path: ['timeouts', 'prompt'],
  label: 'Stop a turn after, in minutes',
  help: '0 lets it run until it is done',
  unset: '',
  per: 60_000,
};

const OF: Record<string, Setting[]> = {
  'a2a-claude': [
    thinks(['claude', 'effort'], [{ value: 'max', label: 'Highest' }]),
    permission,
    { path: ['claude', 'maxTurns'], label: 'Most steps in one turn', unset: '' },
    { path: ['claude', 'maxBudgetUsd'], label: 'Spend at most in one turn, in USD', unset: '' },
  ],
  'a2a-codex': [
    thinks(['codex', 'configOverrides', 'model_reasoning_effort']),
    {
      path: ['codex', 'webSearchMode'],
      label: 'Searching the web',
      unset: 'Codex decides',
      options: [
        { value: 'disabled', label: 'Off' },
        { value: 'cached', label: 'Only pages kept by OpenAI' },
        { value: 'live', label: 'Live' },
      ],
    },
    {
      path: ['codex', 'sandboxMode'],
      label: 'Files of the run',
      unset: 'It can change them',
      options: [{ value: 'read-only', label: 'It only reads them' }],
    },
  ],
  'a2a-copilot': [permission],
  'a2a-opencode': [permission],
};

/** The settings a person is likely to want for an agent on this backend. */
export const settingsOf = (backend: string | undefined): Setting[] =>
  backend && OF[backend] ? [...OF[backend], timeout] : backend ? [timeout] : [];

export const settingValue = (config: Obj | undefined, path: readonly string[]): unknown =>
  path.reduce<unknown>((at, k) => (isObj(at) ? at[k] : undefined), config);

/** Groups of settings every wrapper has, beside the provider's own section. */
const SHARED = ['interactions', 'timeouts'];

/** Keys the agent page sets elsewhere, or Krama sets for the run. */
const ELSEWHERE = [
  'customSystemPrompt',
  'systemPromptAppend',
  'systemPrompt',
  'developerInstructions',
  'systemInstructions',
];

export interface OtherSetting {
  option: BackendOption;
  path: string[];
}

/** Every other option of the backend, except those with a place of their own. */
export function otherSettings(backend: BackendDescriptor | undefined): OtherSetting[] {
  if (!backend) return [];
  const taken = new Set(settingsOf(backend.id).map((s) => s.path.join('.')));
  return backend.options
    .map((option) => ({ option, path: [backend.providerKey, ...option.key.split('.')] }))
    .filter(
      ({ option, path }) =>
        !taken.has(path.join('.')) &&
        !option.secret &&
        option.key !== backend.mapping.workspace &&
        option.key !== backend.mapping.model &&
        !ELSEWHERE.includes(option.key),
    );
}

/** What an option is for. The descriptions come from the wrapper, where some stop in the middle of an example. */
export const describeOption = (o: BackendOption): string =>
  o.description.replace(/\s*\(?(e\.g|i\.e)\.?\s*$/i, '').replace(/([^.!?])$/, '$1.');

/** The change that sets a value, or takes it out (`undefined`) with a group that would be left empty. */
export function settingChange(
  agent: string,
  config: Obj | undefined,
  path: readonly string[],
  value: unknown,
): StudioChange | undefined {
  const at = (p: readonly string[]): EditPath => ['agents', agent, 'config', ...p];
  if (value !== undefined)
    return { op: 'set', path: at(path), value } as Extract<StudioChange, { op: 'set' }>;
  if (settingValue(config, path) === undefined) return undefined;
  let gone = path;
  while (gone.length > 1) {
    const parent = gone.slice(0, -1);
    const group = settingValue(config, parent);
    // The provider's own section stays, empty or not: it is what says which backend the agent runs on.
    if (parent.length === 1 && !SHARED.includes(parent[0]!)) break;
    if (!isObj(group) || Object.keys(group).length > 1) break;
    gone = parent;
  }
  return { op: 'remove', path: at(gone) };
}
