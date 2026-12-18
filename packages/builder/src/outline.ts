import type {
  BackendDescriptor,
  StudioInputField,
  StudioOutline,
  StudioOutlineAgent,
} from '@kramahq/contract';
import { readProcess } from './process.js';

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** What the Studio needs to know of a backend: where its model and its instructions sit in a config. */
export type BackendInfo = Pick<
  BackendDescriptor,
  'id' | 'label' | 'providerKey' | 'mapping' | 'models' | 'capabilities'
>;

/** Keys a provider section may hold its instructions under, when it is not the one its descriptor names. */
const PROMPT_KEYS = [
  'customSystemPrompt',
  'systemPromptAppend',
  'systemPrompt',
  'developerInstructions',
  'systemInstructions',
];

export const agentsOf = (manifest: unknown): Record<string, Obj> => {
  const agents = isObj(manifest) ? manifest['agents'] : undefined;
  if (!isObj(agents)) return {};
  return Object.fromEntries(Object.entries(agents).filter(([, a]) => isObj(a))) as Record<
    string,
    Obj
  >;
};

export const backendOf = (
  config: Obj | undefined,
  backends: readonly BackendInfo[],
): BackendInfo | undefined => {
  if (!config) return undefined;
  const matches = backends.filter((b) => b.providerKey in config);
  return matches.length === 1 ? matches[0] : undefined;
};

/** The key of a provider section that holds the instructions: the one in use, else the one the backend names. */
export function promptKey(section: Obj | undefined, backend: BackendInfo): string {
  const named = backend.mapping.systemPrompt;
  if (named && typeof section?.[named] === 'string') return named;
  const used = PROMPT_KEYS.find((k) => typeof section?.[k] === 'string');
  return used ?? named ?? 'systemPrompt';
}

const gitText = (git: unknown): string | undefined => {
  if (typeof git === 'string') return git;
  if (!isObj(git) || typeof git['url'] !== 'string') return undefined;
  return `${git['url']}${git['ref'] ? `@${String(git['ref'])}` : ''}${git['path'] ? `#${String(git['path'])}` : ''}`;
};

const basename = (p: string): string =>
  p
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() ?? p;

/** The fields of a run's start form the Studio has a control for. Anything else is kept and shown as it is. */
export function readInputs(schema: unknown): StudioOutline['inputs'] {
  if (!isObj(schema) || !isObj(schema['properties'])) return [];
  const required = Array.isArray(schema['required']) ? schema['required'] : [];
  return Object.entries(schema['properties']).map(([name, raw]) => {
    const s = isObj(raw) ? raw : {};
    const options = Array.isArray(s['enum'])
      ? s['enum'].filter((x): x is string => typeof x === 'string')
      : undefined;
    let type: StudioInputField['type'] = 'text';
    let known = true;
    if (options && options.length > 0) type = 'choice';
    else if (s['type'] === 'string' || s['type'] === undefined) type = 'text';
    else if (s['type'] === 'integer' || s['type'] === 'number') type = 'number';
    else if (s['type'] === 'boolean') type = 'yes_no';
    else known = false;
    return {
      name,
      type,
      known,
      ...(str(s['title']) ? { label: str(s['title'])! } : {}),
      ...(str(s['description']) ? { help: str(s['description'])! } : {}),
      ...(type === 'choice' ? { options: options! } : {}),
      required: required.includes(name),
    };
  });
}

/** One agent of a pack as a person reads it. `resolved` is the config of an agent whose source is elsewhere (git). */
export function outlineAgent(
  id: string,
  entry: Obj,
  backends: readonly BackendInfo[],
  resolved?: Obj,
): Omit<StudioOutlineAgent, 'lead' | 'calledBy' | 'depth'> {
  const config = isObj(entry['config']) ? entry['config'] : resolved;
  const external = isObj(entry['external']) ? entry['external'] : undefined;
  const kind: StudioOutlineAgent['kind'] = external
    ? 'external'
    : entry['git'] !== undefined
      ? 'git'
      : 'own';
  const backend = backendOf(config, backends);
  const section =
    backend && isObj(config?.[backend.providerKey])
      ? (config![backend.providerKey] as Obj)
      : undefined;
  const card = isObj(config?.['agentCard']) ? (config!['agentCard'] as Obj) : undefined;
  let model: unknown = section;
  for (const k of (backend?.mapping.model ?? 'model').split('.'))
    model = isObj(model) ? model[k] : undefined;
  const key = backend ? promptKey(section, backend) : undefined;
  const text = key ? str(section?.[key]) : undefined;
  const memory = isObj(config?.['memory']) ? (config!['memory'] as Obj) : undefined;
  const mcp = isObj(config?.['mcp']) ? (config!['mcp'] as Obj) : {};
  const subs = Array.isArray(entry['subAgents']) ? entry['subAgents'] : [];
  const auth = isObj(external?.['auth']) ? str((external!['auth'] as Obj)['mode']) : undefined;
  return {
    id,
    role: str(entry['role']) ?? id,
    description: str(entry['description']) ?? str(card?.['description']) ?? '',
    kind,
    ...(backend ? { backend: { id: backend.id, label: backend.label } } : {}),
    ...(typeof model === 'string' ? { model } : {}),
    ...(backend && key && text !== undefined
      ? { instructions: { key: `${backend.providerKey}.${key}`, text } }
      : {}),
    ...(str(memory?.['instructions']) ? { playbook: str(memory!['instructions'])! } : {}),
    tools: Object.entries(mcp).flatMap(([name, raw]) => {
      if (!isObj(raw)) return [];
      const url = str(raw['url']);
      const command = Array.isArray(raw['command'])
        ? raw['command'].join(' ')
        : [str(raw['command']), ...(Array.isArray(raw['args']) ? raw['args'] : [])]
            .filter(Boolean)
            .join(' ');
      return [
        {
          name,
          runs: url ? ('remote' as const) : ('local' as const),
          target: url ?? command,
        },
      ];
    }),
    skills: (Array.isArray(memory?.['skills']) ? memory!['skills'] : [])
      .filter((p): p is string => typeof p === 'string')
      .map((path) => ({ path, name: basename(path) })),
    secrets: Object.entries(isObj(entry['secrets']) ? entry['secrets'] : {}).map(
      ([variable, secret]) => ({ variable, secret: String(secret) }),
    ),
    ...(kind === 'git' && gitText(entry['git']) ? { source: gitText(entry['git'])! } : {}),
    ...(external
      ? {
          external: {
            name: str(external['name']) ?? id,
            agentCardUrl: str(external['agentCardUrl']) ?? '',
            ...(auth && auth !== 'none' ? { auth } : {}),
          },
        }
      : {}),
    calls: subs.flatMap((s) =>
      isObj(s) && typeof s['agent'] === 'string'
        ? [{ agent: s['agent'], ...(str(s['hint']) ? { hint: str(s['hint'])! } : {}) }]
        : [],
    ),
  };
}

/** Whether `from` can reach `to` by following who calls whom. */
export function reaches(agents: Record<string, Obj>, from: string, to: string): boolean {
  const seen = new Set<string>();
  const walk = (id: string): boolean => {
    if (id === to) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    const subs = agents[id]?.['subAgents'];
    return Array.isArray(subs) && subs.some((s) => isObj(s) && walk(String(s['agent'])));
  };
  return walk(from);
}

/**
 * A pack as a person understands it: the team, who calls whom at what distance from the lead, the order of work and the
 * places a person is asked. It reads any pack that parses as YAML, valid or not, so a pack with problems can still be
 * looked at while they are fixed.
 */
export function outlineOf(
  manifest: unknown,
  backends: readonly BackendInfo[],
  resolved: Record<string, Obj | undefined> = {},
): StudioOutline {
  const entries = agentsOf(manifest);
  const lead = isObj(manifest) ? str(manifest['orchestrator']) : undefined;
  const base = Object.entries(entries).map(([id, e]) =>
    outlineAgent(id, e, backends, resolved[id]),
  );
  const depth = new Map<string, number>();
  if (lead && lead in entries) {
    let frontier = [lead];
    depth.set(lead, 0);
    while (frontier.length) {
      const next: string[] = [];
      for (const id of frontier)
        for (const c of base.find((a) => a.id === id)?.calls ?? [])
          if (c.agent in entries && !depth.has(c.agent)) {
            depth.set(c.agent, depth.get(id)! + 1);
            next.push(c.agent);
          }
      frontier = next;
    }
  }
  const agents: StudioOutlineAgent[] = base.map((a) => ({
    ...a,
    lead: a.id === lead,
    calledBy: base.filter((b) => b.calls.some((c) => c.agent === a.id)).map((b) => b.id),
    depth: depth.get(a.id) ?? -1,
  }));
  const levels: string[][] = [];
  for (const a of agents.filter((x) => x.depth >= 0)) (levels[a.depth] ??= []).push(a.id);
  const loose = agents.filter((x) => x.depth < 0).map((x) => x.id);
  const compact = levels.filter(Boolean);
  if (loose.length) compact.push(loose);

  const text = agents.find((a) => a.lead)?.instructions?.text ?? '';
  const process = readProcess(text);
  const names = agents.filter((a) => !a.lead);
  const mentioned = (s: string): string[] =>
    names
      .filter((a) => [a.id, a.role].some((n) => n && new RegExp(`\\b${escape(n)}\\b`, 'i').test(s)))
      .map((a) => a.id);
  return {
    ...(lead ? { lead } : {}),
    agents,
    levels: compact,
    steps: process.steps.map((s) => ({ ...s, agents: mentioned(s.text) })),
    stops: process.stops,
    inputs: readInputs(isObj(manifest) ? manifest['inputsSchema'] : undefined),
  };
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
