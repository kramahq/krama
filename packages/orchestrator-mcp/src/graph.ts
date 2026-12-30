import type {
  AgentDefinition,
  BackendAuthMode,
  DelegationMode,
  ExternalAgent,
  Pack,
  PackAgent,
  Run,
} from '@kramahq/contract';
import {
  DomainError,
  requireExternalHost,
  resolveAgentGraph,
  resolveRoster,
  type AgentGraph,
  type AgentGraphInput,
  type AgentRef,
  type ExternalHosts,
  type Ports,
  type ResolvedRole,
  type SpawnSpec,
} from '@kramahq/engine';
import type { EventClaims } from './collector.js';
import {
  ATTACHMENT_TOOL_NAMES,
  attachedFiles,
  attachedFilesBlock,
  type AttachmentSettings,
  type WorkerAccess,
} from './attachments.js';
import { kramaGuide, kramaToolNames, type GuideContext } from './guide.js';
import type { AgentLine } from './hints.js';
import type { OrchestratorMcp } from './server.js';
import {
  cardUrl,
  subAgentName,
  subAgentsConfig,
  type SubAgentEntry,
  type SubAgentsOptions,
} from './subagents.js';
import type { AgentDirectory } from './tools.js';
import { mcpEntryFor } from './tokens.js';

/** The id the orchestrator gets in a graph built from a roster. */
export const ORCHESTRATOR_ID = 'orchestrator';

/** An agent catalogue with an orchestrator: written in the pack, or derived from a roster for packs that predate the graph. */
export interface GraphPlan {
  orchestrator: string;
  agents: Record<string, PackAgent>;
  /** Per agent, a backend or model other than its definition's own (a roster that pins one). */
  overrides: Record<string, { backend?: string; model?: string }>;
}

/** The graph a pack declares, or undefined for a pack that only has a roster. */
export function planFromPack(pack: Pack): GraphPlan | undefined {
  if (!pack.agents) return undefined;
  if (!pack.orchestrator)
    throw new DomainError('invalid_graph', 'The agent graph is invalid: orchestrator: not set', {
      issues: [{ path: 'orchestrator', message: 'The pack has agents but names no orchestrator' }],
    });
  return { orchestrator: pack.orchestrator, agents: pack.agents, overrides: {} };
}

/**
 * The graph a roster implies: the orchestrator calls each rostered worker directly and the workers call nobody. Roles
 * become agent ids (and so sub-agent tool prefixes).
 */
export function planFromRoster(
  roster: readonly ResolvedRole[],
  orchestrator: { definitionId: string; backend: string; model?: string | undefined },
): GraphPlan {
  const agents: Record<string, PackAgent> = {};
  const overrides: GraphPlan['overrides'] = {
    [ORCHESTRATOR_ID]: {
      backend: orchestrator.backend,
      ...(orchestrator.model ? { model: orchestrator.model } : {}),
    },
  };
  for (const r of roster) {
    const id = subAgentName(r.role);
    if (id in agents || id === ORCHESTRATOR_ID)
      throw new DomainError(
        'invalid_graph',
        `The agent graph is invalid: role "${r.role}" maps to the id "${id}", which is already taken`,
        {
          issues: [{ path: `roster.${r.role}`, message: `"${id}" is already an agent id` }],
        },
      );
    agents[id] = {
      role: r.role,
      description: r.definition.description,
      definition: r.definition.id,
    };
    overrides[id] = { backend: r.backend };
  }
  agents[ORCHESTRATOR_ID] = {
    definition: orchestrator.definitionId,
    subAgents: Object.keys(agents).map((agent) => ({ agent })),
  };
  return { orchestrator: ORCHESTRATOR_ID, agents, overrides };
}

export const graphOf = (plan: GraphPlan): AgentGraph => {
  const input: AgentGraphInput = {
    orchestrator: plan.orchestrator,
    agents: Object.fromEntries(
      Object.entries(plan.agents).map(([id, a]) => [
        id,
        { external: a.external !== undefined, subAgents: a.subAgents },
      ]),
    ),
  };
  return resolveAgentGraph(input);
};

export interface ExternalAgentRules {
  /** The hosts they may be at (`externalHosts`). */
  hosts?: ExternalHosts;
  /** A check of the agent itself before a run is given its address, such as its card's signature. Throws to refuse it. */
  check?: ((agent: ExternalAgent) => Promise<void>) | undefined;
}

export interface GraphEnv {
  ports: Ports;
  directory: AgentDirectory;
  mcp: Pick<OrchestratorMcp, 'ensureInstance' | 'stopInstance'>;
  subAgents?: SubAgentsOptions | undefined;
  /**
   * The event sink for agents Krama does not call itself. Their own tool calls and usage reach Krama only this way, because
   * a caller sees just the result of a sub-agent. Agents Krama calls directly report on the A2A stream, so they get no sink
   * (usage reported on both would count twice).
   */
  events?: { url: string; issue(claims: EventClaims): string } | undefined;
  /** Gives a worker the tools that fetch the run's attached files (only when it has any). */
  workerAccess?: WorkerAccess | undefined;
  /** What the operator allows of agents Krama did not start. Absent: whatever the pack was allowed at its install. */
  external?: ExternalAgentRules | undefined;
  /** How attached files reach agents, to say where they are in a worker's prompt. */
  attachments?: AttachmentSettings | undefined;
  /**
   * The instance id of the agent this one takes the place of, when the run was hibernated (ADR-0035): an agent comes
   * back under the id it had, so its address and its own files are its own again. `undefined`: a new id.
   */
  carried?:
    | ((runId: string, definition: { id: string; role: string }) => Promise<string | undefined>)
    | undefined;
}

/** What one agent may call: the `subAgents` entries for its config, the lines for its prompt, and the secrets those entries need. */
export interface Children {
  entries: SubAgentEntry[];
  lines: AgentLine[];
  /** Environment variable -> secret reference, for `${VAR}` tokens of external agents the caller references. */
  secrets: Record<string, string>;
}

const asJson = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** A running agent's own description, from its agent card. */
const cardDescription = (env: GraphEnv, ref: AgentRef): string | undefined => {
  const d = asJson(env.ports.agents?.get(ref.id)?.card)?.description;
  return typeof d === 'string' ? d : undefined;
};

/** The agents `parent` may call, with the live endpoints of those Krama runs. Everything it references must be running or external. */
export function childrenOf(
  env: GraphEnv,
  plan: GraphPlan,
  graph: AgentGraph,
  parent: string,
  started: ReadonlyMap<string, AgentRef>,
): Children {
  const out: Children = { entries: [], lines: [], secrets: {} };
  for (const ref of graph.children[parent] ?? []) {
    const child = plan.agents[ref.agent]!;
    if (child.external) {
      requireExternalHost(child.external, env.external?.hosts);
      const { name, agentCardUrl, endpointUrlOverride, auth } = child.external;
      out.entries.push({
        name,
        agentCardUrl,
        ...(endpointUrlOverride ? { endpointUrlOverride } : {}),
        ...(auth ? { auth } : {}),
      });
      out.lines.push({ id: name, description: child.description ?? name, hint: ref.hint });
      Object.assign(out.secrets, child.secrets);
      continue;
    }
    const running = started.get(ref.agent);
    if (!running)
      throw new DomainError(
        'not_found',
        `${ref.agent} is not running, so ${parent} cannot be given its address`,
      );
    out.entries.push({ name: ref.agent, agentCardUrl: cardUrl(running), auth: { mode: 'none' } });
    out.lines.push({
      id: ref.agent,
      description:
        child.description ??
        definitionOf(env, plan, ref.agent)?.description ??
        cardDescription(env, running),
      hint: ref.hint,
    });
  }
  return out;
}

function definitionOf(env: GraphEnv, plan: GraphPlan, id: string): AgentDefinition | undefined {
  const name = plan.agents[id]?.definition;
  return name ? env.directory.definitions().find((d) => d.id === name) : undefined;
}

/** The backend whose provider key appears at the top of a wrapper config. Exactly one must. */
function detectBackend(
  env: Pick<GraphEnv, 'ports'>,
  id: string,
  config: Record<string, unknown>,
): string {
  const matches = (env.ports.backends?.list() ?? []).filter((b) => b.providerKey in config);
  if (matches.length === 1) return matches[0]!.id;
  const path = `agents.${id}.config`;
  throw new DomainError(
    'invalid_graph',
    `The agent graph is invalid: ${path}: ${
      matches.length === 0
        ? 'no registered backend has its provider key in this config'
        : `more than one backend matches (${matches.map((b) => b.id).join(', ')})`
    }`,
    { issues: [{ path, message: 'cannot tell which backend this config is for' }] },
  );
}

interface Managed {
  definition: AgentDefinition;
  baseConfig?: { json: Record<string, unknown>; root?: string };
}

/** The definition (a projection of the agent's own config, D17) and base config a managed agent starts from. */
function managed(
  env: Pick<GraphEnv, 'ports' | 'directory'>,
  pack: Pack,
  plan: GraphPlan,
  id: string,
): Managed {
  const spec = plan.agents[id]!;
  const over = plan.overrides[id] ?? {};
  // An installed pack knows its agents' files: the config of one taken from git, and the paths its files are at.
  const files = spec.git || spec.config ? env.directory.agentFiles?.(pack, id) : undefined;
  const config = files?.config ?? spec.config;
  if (config) {
    const backend = detectBackend(env, id, config);
    const card = asJson(config.agentCard);
    return {
      baseConfig: { json: config, ...(files?.root ? { root: files.root } : {}) },
      definition: {
        id,
        role: spec.role ?? id,
        variant: 'default',
        name: id,
        description:
          spec.description ?? (typeof card?.description === 'string' ? card.description : id),
        backend: {
          wrapper: backend,
          ...(spec.secrets ? { secrets: spec.secrets } : {}),
          ...(spec.authMode ? { authMode: spec.authMode } : {}),
        },
        skills: [],
        mcpServers: [],
        permissions: { tools: {} },
        memory: { enabled: false, scopes: [] },
        capabilities: [],
        source: { type: 'pack', packId: pack.id },
        links: {},
      },
    };
  }
  if (spec.definition) {
    const def = env.directory.definitions().find((d) => d.id === spec.definition);
    if (!def)
      throw new DomainError(
        'not_found',
        `Agent definition "${spec.definition}" (agents.${id}) not found`,
      );
    const definition: AgentDefinition = {
      ...def,
      backend: {
        ...def.backend,
        ...(over.backend ? { wrapper: over.backend } : {}),
        ...(over.model ? { model: over.model } : {}),
      },
    };
    const baseConfig = env.directory.definitionConfig?.(definition);
    return { definition, ...(baseConfig ? { baseConfig } : {}) };
  }

  const path = `agents.${id}`;
  throw new DomainError(
    'invalid_graph',
    `The agent graph is invalid: ${path}: ${spec.git ? 'git sources are loaded by the pack loader and cannot be started yet' : 'has no config, definition or external source'}`,
    { issues: [{ path, message: 'no source Krama can start' }] },
  );
}

/**
 * What a graph pack will really start, before any run exists: the backend and model of its orchestrator, and the backend of
 * every agent Krama starts for it (external agents are not started, so they are not counted). `undefined` for a pack with
 * only a roster. Throws `invalid_graph` for a graph that cannot be resolved, exactly as starting it would.
 */
export function resolveGraphBackends(
  env: Pick<GraphEnv, 'ports' | 'directory'>,
  pack: Pack,
): { root: { backend: string; model?: string }; backends: string[] } | undefined {
  const plan = planFromPack(pack);
  if (!plan) return undefined;
  const graph = graphOf(plan);
  const backends = new Set<string>();
  let root: { backend: string; model?: string } | undefined;
  for (const id of graph.order) {
    if (plan.agents[id]!.external) continue;
    const { definition, baseConfig } = managed(env, pack, plan, id);
    const backend = definition.backend.wrapper;
    backends.add(backend);
    if (id !== graph.orchestrator) continue;
    // An embedded config carries its model in the backend's own section; a definition carries it directly.
    const descriptor = env.ports.backends?.get(backend);
    const section =
      baseConfig && descriptor ? asJson(baseConfig.json[descriptor.providerKey]) : undefined;
    const field = descriptor?.mapping.model;
    const fromConfig = section && field ? section[field] : undefined;
    const model = typeof fromConfig === 'string' ? fromConfig : definition.backend.model;
    root = { backend, ...(model ? { model } : {}) };
  }
  if (!root)
    throw new DomainError(
      'invalid_graph',
      'The agent graph is invalid: the orchestrator is external',
      {
        issues: [
          {
            path: 'orchestrator',
            message: 'Krama starts the orchestrator, so it cannot be external',
          },
        ],
      },
    );
  return { root, backends: [...backends] };
}

/** One agent Krama will start for a run, as placement needs to know it. */
export interface PlacementSubject {
  /** The id its placement is recorded under: the graph's agent id, `orchestrator` for a roster run, a worker's role name. */
  id: string;
  backend: string;
  /** The sign-in mode its definition or pack states. */
  mode?: BackendAuthMode;
  /** It brings a key or a token of its own (a bound secret, a provider option), so a machine's login is not needed. */
  ownCredential?: boolean;
  /** It has instruction or skill files, which travel with it to another machine. */
  files?: boolean;
  isOrchestrator: boolean;
  /** The agents it calls from its own process (`native` delegation); relayed calls through Krama are not listed. */
  calls: string[];
}

/** Whether an agent's definition or config names a credential one of its backend's sign-in modes takes. */
function bringsCredential(
  env: Pick<GraphEnv, 'ports' | 'directory'>,
  definition: AgentDefinition,
  config = env.directory.definitionConfig?.(definition)?.json,
): boolean {
  const descriptor = env.ports.backends?.get(definition.backend.wrapper);
  const modes = descriptor?.auth?.modes ?? [];
  const secrets = definition.backend.secrets ?? {};
  if (modes.some((m) => m.env.some((name) => name in secrets))) return true;
  const section = {
    ...(descriptor && config ? asJson(config[descriptor.providerKey]) : undefined),
    ...(definition.backend.options ?? {}),
  };
  return modes.some((m) => m.options.some((key) => section[key.split('.')[0]!] !== undefined));
}

/** Whether a config names an instructions file or skills, which an agent on another machine has to be sent. */
function bringsFiles(config: Record<string, unknown> | undefined): boolean {
  const memory = asJson(config?.memory);
  return (
    Boolean(memory?.instructions) || (Array.isArray(memory?.skills) && memory.skills.length > 0)
  );
}

/**
 * The agents a run will start, before any run exists: for a graph pack the agents reachable from its orchestrator (only the
 * orchestrator's direct agents when Krama relays the calls, since the others are never started), for a roster the
 * orchestrator and each rostered worker. Throws `invalid_graph` exactly as starting would.
 */
export function placementSubjects(
  env: Pick<GraphEnv, 'ports' | 'directory'>,
  pack: Pack,
  orchestrator: Run['orchestrator'],
): PlacementSubject[] {
  const native = (orchestrator.delegation ?? 'krama') === 'native';
  const plan = planFromPack(pack);
  if (plan) {
    const graph = graphOf(plan);
    const direct = new Set((graph.children[graph.orchestrator] ?? []).map((r) => r.agent));
    const out: PlacementSubject[] = [];
    for (const id of graph.order) {
      if (plan.agents[id]!.external) continue;
      if (!native && id !== graph.orchestrator && !direct.has(id)) continue;
      const { definition, baseConfig } = managed(env, pack, plan, id);
      out.push({
        id,
        backend: definition.backend.wrapper,
        ...(bringsCredential(env, definition, baseConfig?.json) ? { ownCredential: true } : {}),
        ...(bringsFiles(baseConfig?.json) ? { files: true } : {}),
        ...(definition.backend.authMode ? { mode: definition.backend.authMode } : {}),
        isOrchestrator: id === graph.orchestrator,
        calls: native
          ? (graph.children[id] ?? []).map((r) => r.agent).filter((a) => !plan.agents[a]!.external)
          : [],
      });
    }
    return out;
  }
  const defs = env.directory.definitions();
  // A roster that cannot be filled is the orchestrator's to report when it starts, as before: here only what resolves is placed.
  const roster = (() => {
    try {
      return resolveRoster(pack.roster ?? [], defs, {
        backendUsable: (b) => env.directory.backendUsable(b),
      }).resolved;
    } catch (e) {
      if (e instanceof DomainError && e.code === 'roster_unsatisfied') return [];
      throw e;
    }
  })();
  const head = defs.find((d) => d.id === orchestrator.definitionId);
  const workers = roster.map((r) => ({
    id: subAgentName(r.role),
    backend: r.backend,
    ...(r.definition.backend.authMode ? { mode: r.definition.backend.authMode } : {}),
    ...(bringsCredential(env, r.definition) ? { ownCredential: true } : {}),
    ...(bringsFiles(env.directory.definitionConfig?.(r.definition)?.json) ? { files: true } : {}),
    isOrchestrator: false,
    calls: [] as string[],
  }));
  return [
    {
      id: ORCHESTRATOR_ID,
      backend: orchestrator.backend,
      ...(head?.backend.authMode ? { mode: head.backend.authMode } : {}),
      ...(head && bringsCredential(env, head) ? { ownCredential: true } : {}),
      ...(head && bringsFiles(env.directory.definitionConfig?.(head)?.json) ? { files: true } : {}),
      isOrchestrator: true,
      calls: native ? workers.map((w) => w.id) : [],
    },
    ...workers,
  ];
}

/** A role the relay can delegate to, backed by one agent of a graph pack: how to start it comes with it. */
export interface GraphRole extends ResolvedRole {
  /** The spawn spec for this agent in a run: its own config and persona, and no sub-agents (the relay is one level). */
  spawn(run: Run): Promise<SpawnSpec>;
}

const NO_CHILDREN: Children = { entries: [], lines: [], secrets: {} };

/**
 * What the relay (`krama` delegation) can call in a graph pack: the orchestrator's direct agents, one role each, named by
 * agent id. Krama starts them on first use and they call nobody, so deeper wiring and external agents need `native`
 * delegation. `undefined` for a pack with only a roster.
 */
export function graphRoles(
  env: Pick<
    GraphEnv,
    'ports' | 'directory' | 'events' | 'subAgents' | 'workerAccess' | 'attachments'
  >,
  pack: Pack,
): GraphRole[] | undefined {
  const plan = planFromPack(pack);
  if (!plan) return undefined;
  const graph = graphOf(plan);
  const roles: GraphRole[] = [];
  for (const ref of graph.children[graph.orchestrator] ?? []) {
    if (plan.agents[ref.agent]!.external) continue;
    const { definition } = managed(env, pack, plan, ref.agent);
    roles.push({
      role: ref.agent,
      definition: {
        ...definition,
        description: plan.agents[ref.agent]!.description ?? definition.description,
      },
      backend: definition.backend.wrapper,
      count: 1,
      alternatives: [],
      spawn: (run) => specFor(env, run, pack, plan, ref.agent, NO_CHILDREN),
    });
  }
  return roles;
}

/** The name the wrappers give the MCP server that bridges to an agent's sub-agents. */
export const SUBAGENTS_MCP_SERVER = 'a2a-subagents';

/** The environment variable a2a-mcp-skillmap reads for `propagation.parentAgentId`. */
export const PARENT_AGENT_ENV = 'A2A_MCP_PARENT_AGENT_ID';

export interface SpecExtras {
  /** Run-specific text placed after the Krama guide: for the orchestrator, the run's request, methodology and roster. */
  prompt?: string | undefined;
  /** Put the callees' hints in the guide. The orchestrator's run text already lists its agents. Default true. */
  hints?: boolean;
  /** How the orchestrator reaches its agents; decides which Krama tools it has. Default: the run's own setting, else `krama`. */
  delegation?: DelegationMode | undefined;
  mcp?: Record<string, unknown> | undefined;
  env?: Record<string, string> | undefined;
  /** Give the agent Krama's own MCP server, in the shape its backend reads (see `mcpEntryFor`). */
  governance?: { baseUrl: string; token: string } | undefined;
}

/** What the guide needs to know about one agent of a run. All agents share the run's workspace and ask their caller or a person. */
export function guideContextFor(
  run: Run,
  isOrchestrator: boolean,
  delegation: DelegationMode,
  tools: readonly string[],
  lines: readonly AgentLine[],
  attachments = false,
): GuideContext {
  return {
    role: isOrchestrator ? 'orchestrator' : 'worker',
    delegation,
    tools,
    callees: lines.map((l) => ({
      id: l.id,
      role: l.description ?? '',
      ...(l.hint ? { hint: l.hint } : {}),
    })),
    canSleep: tools.includes('sleep_until'),
    canSchedule: tools.includes('schedule_create'),
    mode: run.mode,
    sharedWorkspace: true,
    asksPeople: true,
    ...(attachments ? { attachments } : {}),
  };
}

/** Everything needed to start one agent of the graph, given what it may call. */
export async function specFor(
  env: Pick<
    GraphEnv,
    'ports' | 'directory' | 'events' | 'subAgents' | 'workerAccess' | 'attachments' | 'carried'
  >,
  run: Run,
  pack: Pack,
  plan: GraphPlan,
  id: string,
  children: Children,
  extra: SpecExtras = {},
): Promise<SpawnSpec> {
  const managedAgent = managed(env, pack, plan, id);
  const { baseConfig } = managedAgent;
  // Secrets that external sub-agents' `${VAR}` tokens need: the caller's wrapper resolves them at its own start-up. They
  // are bound by reference in the definition, so the runner resolves them and no value travels in the spawn (ADR-0035);
  // one that has no value is left out, as before.
  const childSecrets: Record<string, string> = {};
  for (const [name, ref] of Object.entries(children.secrets))
    if ((await env.ports.secrets.resolve(ref)) !== undefined) childSecrets[name] = ref;
  const definition = Object.keys(childSecrets).length
    ? {
        ...managedAgent.definition,
        backend: {
          ...managedAgent.definition.backend,
          secrets: { ...(managedAgent.definition.backend.secrets ?? {}), ...childSecrets },
        },
      }
    : managedAgent.definition;
  const ext = env.directory.extras?.(definition, run.id);
  // Only an agent given Krama's MCP server has Krama tools; a worker normally has none.
  const delegation = extra.delegation ?? run.orchestrator.delegation ?? 'krama';
  const isOrchestrator = id === plan.orchestrator;
  // A run with attached files gives every agent the tools to fetch them: the orchestrator through its own entry, a
  // worker through one that opens only those tools.
  const files = await attachedFiles(env.ports, run, env.attachments?.delivery ?? 'workspace');
  const worker =
    !isOrchestrator && !extra.governance && files.length > 0
      ? env.workerAccess?.(run, definition.backend.wrapper)
      : undefined;
  const tools = extra.governance
    ? kramaToolNames(delegation, { attachments: files.length > 0 })
    : worker
      ? ATTACHMENT_TOOL_NAMES
      : [];
  const guide = kramaGuide(
    guideContextFor(
      run,
      isOrchestrator,
      delegation,
      tools,
      extra.hints === false ? [] : children.lines,
      files.length > 0,
    ),
  );
  // A config with its own prompt gets ours appended; a definition's persona text comes first.
  const persona = baseConfig ? '' : env.directory.systemPrompt(definition.id);
  // The orchestrator's run text already carries the block; a worker is told here, since it is only sent what it is asked.
  const systemPrompt = [
    persona,
    guide,
    isOrchestrator ? '' : attachedFilesBlock(files),
    extra.prompt,
  ]
    .filter(Boolean)
    .join('\n\n');
  const hasOwnSubAgents = baseConfig !== undefined && 'subAgents' in baseConfig.json;
  const instanceId =
    env.events && id !== plan.orchestrator
      ? ((await env.carried?.(run.id, definition)) ?? env.ports.ids.next('agt'))
      : undefined;
  const callers = instanceId ? (graphOf(plan).parents[id] ?? []) : [];
  if (env.events && instanceId)
    env.ports.transcript?.expectSink(run.id, { id: instanceId, role: definition.role });
  const sink =
    env.events && instanceId
      ? {
          enabled: true,
          transport: 'http',
          httpUrl: `${env.events.url.replace(/\/$/, '')}/agent-events`,
          // The wrapper does not substitute variables in header values, so the token is written into the owner-only derived config.
          httpHeaders: {
            Authorization: `Bearer ${env.events.issue({
              orgId: env.ports.orgId,
              runId: run.id,
              instanceId,
              agent: id,
              role: definition.role,
              backend: definition.backend.wrapper,
              ...(callers.length > 0 ? { parents: callers } : {}),
            })}`,
          },
          httpTimeout: 5000,
        }
      : undefined;
  const overrides = {
    // The graph decides who an agent can call: its generated list replaces any `subAgents` in its own config.
    ...(children.entries.length > 0 || hasOwnSubAgents
      ? { subAgents: subAgentsConfig(children.entries, env.subAgents) }
      : {}),
    ...(sink ? { events: sink } : {}),
  };
  const gov = extra.governance
    ? mcpEntryFor(
        extra.governance.baseUrl,
        extra.governance.token,
        undefined,
        definition.backend.wrapper,
      )
    : undefined;
  const mcp = {
    ...(ext?.mcp ?? {}),
    ...(gov?.mcp ?? {}),
    ...(worker?.mcp ?? {}),
    ...(extra.mcp ?? {}),
  };
  // A backend that asks before each tool call (Claude) denies a call nobody can approve. The servers Krama itself gives
  // the agent, and the bridge to the agents it may call, are allowed up front: seen on a real run 2026-12-15, where the
  // orchestrator's every `get_run` and `set_plan` was denied and the run blocked. Backends without such a list ignore it.
  const allowedTools = [
    ...Object.keys(mcp),
    ...(overrides.subAgents ? [SUBAGENTS_MCP_SERVER] : []),
  ].map((server) => `mcp__${server}`);
  // The sub-agent bridge reads its caller's name from this variable and stamps it on the calls it makes. The wrapper
  // writes the bridge config itself and has no field for it; whether the variable reaches the bridge depends on the backend.
  const callerEnv: Record<string, string> = overrides.subAgents ? { [PARENT_AGENT_ENV]: id } : {};
  const spawnEnv = {
    ...(ext?.env ?? {}),
    ...callerEnv,
    ...(gov?.env ?? {}),
    ...(worker?.env ?? {}),
    ...(extra.env ?? {}),
  };
  return {
    definition,
    workspace: { mode: 'shared', key: run.id },
    assignment: { runId: run.id },
    placementKey: id,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(baseConfig ? { baseConfig } : {}),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
    ...(Object.keys(mcp).length > 0 ? { mcp } : {}),
    ...(allowedTools.length > 0 ? { allowedTools } : {}),
    ...(Object.keys(spawnEnv).length > 0 ? { env: spawnEnv } : {}),
  };
}

export interface Started {
  agents: Map<string, AgentRef>;
  /** Agents that were running with an address that is no longer current, so their callers need restarting. Includes the orchestrator. */
  stale: Set<string>;
}

/**
 * Starts every agent the orchestrator can reach, leaves first, and waits for each to answer before its parents start, so
 * each parent is configured with its children's live addresses. An agent with several parents is one shared instance.
 * External agents are never started. The orchestrator is not started here.
 *
 * Calling it again is the health check: agents still running are returned as they are, one that died is brought back where
 * it was, and if an agent could not keep its address, every agent that was given that address is stopped and started
 * again with the new one (and its own callers likewise), which is reported in `stale`.
 */
export async function startWorkers(
  env: GraphEnv,
  run: Run,
  pack: Pack,
  plan: GraphPlan,
  graph: AgentGraph,
): Promise<Started> {
  const agents = new Map<string, AgentRef>();
  const stale = new Set<string>();
  // Before anything starts: an agent the operator does not allow stops the run, rather than half a team working on.
  for (const id of graph.order) {
    const external = plan.agents[id]!.external;
    if (!external) continue;
    requireExternalHost(external, env.external?.hosts);
    await env.external?.check?.(external);
  }
  for (const id of graph.order) {
    if (id === graph.orchestrator || plan.agents[id]!.external) continue;
    const children = childrenOf(env, plan, graph, id, agents);
    // It holds an address that moved: stop it so it starts again with the current ones.
    if (stale.has(id)) await env.mcp.stopInstance(env.ports.orgId, run, id);
    const { ref, moved } = await env.mcp.ensureInstance(env.ports.orgId, run, id, () =>
      specFor(env, run, pack, plan, id, children),
    );
    agents.set(id, ref);
    // Whoever was given the old address is out of date now.
    if (moved) for (const parent of graph.parents[id] ?? []) stale.add(parent);
  }
  return { agents, stale };
}
