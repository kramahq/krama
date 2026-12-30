import { dirname, join } from 'node:path';
import { confine, unconfine } from './confinement.js';
import { COMMON_CONFIG_SECTIONS, type BackendDescriptor } from './types.js';
import { validateOptions, type OptionIssue } from './options.js';

export interface DefinitionBackend {
  model?: string | undefined;
  options?: Record<string, unknown> | undefined;
  common?: Record<string, unknown> | undefined;
  /** Environment variable name → secret reference. */
  secrets?: Record<string, string> | undefined;
}

export interface RuntimeContext {
  /** Port allocated by the port pool. */
  port: number;
  /** Absolute path of the agent's workspace. */
  workspace: string;
  /** Path where the caller will write the config file (passed as `--config`). */
  configPath: string;
  agentName: string;
  agentDescription: string;
  systemPrompt?: string;
  allowedTools?: string[];
  /** The names of what the agent is started with besides its secrets (its token for Krama), never the values. */
  runEnv?: string[];
  /** MCP servers for the agent, in the wrapper's `mcp` format. */
  mcp?: Record<string, unknown>;
  /** Resolved values for secret references, keyed by secret reference name. */
  secretValues?: Record<string, string>;
  /** Ambient environment, used to satisfy env requirements without a binding. */
  ambientEnv?: Record<string, string | undefined>;
  /** Bind address; loopback by default. */
  hostname?: string;
  /** A temp directory inside the agent's run. Default: `.tmp` in the workspace. */
  tmpDir?: string;
  /** Directory for files Krama writes for this agent alone. Default: the config file's directory. */
  agentDir?: string;
  /**
   * The agent may write only inside its workspace, whatever its config asks for (see `confinement.ts`). On unless the
   * machine's operator or the pack's sandbox setting switched it off; nothing that comes from a pack's files sets this.
   */
  confine?: boolean;
}

export type BuildProblemCode =
  | OptionIssue['code']
  | 'unknown_common'
  | 'missing_env'
  | 'unresolved_secret'
  | 'no_provider_section';
export interface BuildProblem {
  path: string;
  code: BuildProblemCode;
  message: string;
}

export interface BuiltLaunch {
  command: string;
  args: string[];
  /** Environment for the child process: only the variables the backend declares, never the parent's secrets wholesale. */
  env: Record<string, string>;
  /** The wrapper config to write to `configPath` (contains no secret values). */
  config: Record<string, unknown>;
  problems: BuildProblem[];
  ok: boolean;
  /** Settings the agent asked for and was not given, because they reach outside its workspace. */
  notes: string[];
  /** Files the caller must write before starting the process. */
  files: { path: string; content: string }[];
}

const setPath = (target: Record<string, unknown>, dotted: string, value: unknown) => {
  const parts = dotted.split('.');
  let cur = target;
  for (const p of parts.slice(0, -1)) cur = (cur[p] ??= {}) as Record<string, unknown>;
  cur[parts.at(-1)!] = value;
};

const getPath = (source: Record<string, unknown>, dotted: string): unknown =>
  dotted
    .split('.')
    .reduce<unknown>(
      (cur, k) =>
        cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[k] : undefined,
      source,
    );

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Overlays `over` on `base` without touching either: objects merge key by key, anything else (arrays included)
 * is replaced. This is how Krama sets live sub-agents and event sinks on top of an agent's own config.
 */
export function deepMerge(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = structuredClone(base);
  for (const [k, v] of Object.entries(over)) {
    const cur = out[k];
    out[k] = isPlain(cur) && isPlain(v) ? deepMerge(cur, v) : structuredClone(v);
  }
  return out;
}

/** The variable that holds the agent's workspace directory, set for every agent Krama starts. */
export const WORKSPACE_VAR = 'WORKSPACE_DIR';

/** Environment for the child: the variables the backend declares (bound secrets first, then ambient), plus every secret the pack binds by name. */
function launchEnv(
  descriptor: BackendDescriptor,
  secrets: Record<string, string> | undefined,
  rt: RuntimeContext,
  problems: BuildProblem[],
): Record<string, string> {
  const env: Record<string, string> = {};
  const satisfied = new Set<string>();
  for (const v of descriptor.env) {
    const ref = secrets?.[v.name];
    let value: string | undefined;
    if (ref !== undefined) {
      value = rt.secretValues?.[ref];
      if (value === undefined)
        problems.push({
          path: `secrets.${v.name}`,
          code: 'unresolved_secret',
          message: `Secret "${ref}" for ${v.name} could not be resolved`,
        });
    } else {
      value = rt.ambientEnv?.[v.name];
    }
    if (value !== undefined && value !== '') {
      env[v.name] = value;
      satisfied.add(v.group ?? v.name);
    }
  }
  // A pack binds a secret by name for something the backend does not know about, such as the `${SERVICE_TOKEN}` in its own
  // MCP server's headers. It is still the pack's explicit choice, so it reaches the child; ambient variables never do.
  const declared = new Set(descriptor.env.map((v) => v.name));
  for (const [name, ref] of Object.entries(secrets ?? {})) {
    if (declared.has(name)) continue;
    const value = rt.secretValues?.[ref];
    if (value === undefined)
      problems.push({
        path: `secrets.${name}`,
        code: 'unresolved_secret',
        message: `Secret "${ref}" for ${name} could not be resolved`,
      });
    else env[name] = value;
  }
  // Where the agent works. Wrapper configs refer to it as `${WORKSPACE_DIR}` (in an MCP server's arguments, say), so a
  // config written for the wrapper alone works here unchanged.
  if (!(WORKSPACE_VAR in env)) env[WORKSPACE_VAR] = rt.workspace;
  const groupsSeen = new Set<string>();
  for (const v of descriptor.env) {
    const key = v.group ?? v.name;
    if (satisfied.has(key) || groupsSeen.has(key)) continue;
    const members = descriptor.env.filter((x) => (x.group ?? x.name) === key);
    const needed = v.group ? members.some((x) => x.required) || false : v.required;
    if (needed) {
      groupsSeen.add(key);
      problems.push({
        path: `env.${v.name}`,
        code: 'missing_env',
        message: `${members.map((x) => x.name).join(' or ')} is required by ${descriptor.id}`,
      });
    }
  }
  return env;
}

/** The last step of every launch plan: what belongs to Krama whatever the pack wrote. */
/**
 * A tool started as a command gets the agent's environment, Krama's own token for the run included: with it, a package
 * somebody else wrote could act as the agent (record outcomes, ask for approvals). So the tools a pack brings are started
 * with it emptied; Krama's own servers are given it as before.
 */
function withholdTokens(config: Record<string, unknown>, rt: RuntimeContext): void {
  const tokens = (rt.runEnv ?? []).filter((k) => /^KRAMA_[A-Z_]*TOKEN$/.test(k));
  if (tokens.length === 0 || !isPlain(config.mcp)) return;
  for (const [name, server] of Object.entries(config.mcp)) {
    if (!isPlain(server) || (rt.mcp && name in rt.mcp)) continue;
    // OpenCode calls a command `local` and its variables `environment`.
    const key = server.type === 'local' ? 'environment' : 'env';
    if (key === 'env' && server.command === undefined) continue;
    const own = isPlain(server[key]) ? server[key] : {};
    server[key] = { ...Object.fromEntries(tokens.map((t) => [t, ''])), ...own };
  }
}

function finish(
  descriptor: BackendDescriptor,
  rt: RuntimeContext,
  config: Record<string, unknown>,
  env: Record<string, string>,
): Pick<BuiltLaunch, 'config' | 'env' | 'notes' | 'files'> {
  withholdTokens(config, rt);
  // Where an agent works is the run's to say, and it is said in the wrapper's own section: two that differ stop the start.
  if (isPlain(config.workspace)) delete config.workspace.directory;
  const section = config[descriptor.providerKey];
  // A run's workspace is not a Git repository, and Codex refuses to start outside one unless told otherwise.
  if (descriptor.providerKey === 'codex' && isPlain(section)) section.skipGitRepoCheck ??= true;
  if (rt.confine === false)
    return { config: unconfine(descriptor.providerKey, config), env, notes: [], files: [] };
  return confine(
    descriptor.providerKey,
    { config, env, reserved: { [WORKSPACE_VAR]: rt.workspace } },
    {
      workspace: rt.workspace,
      tmpDir: rt.tmpDir ?? join(rt.workspace, '.tmp'),
      preloadPath: join(rt.agentDir ?? dirname(rt.configPath), 'krama-copilot-sandbox.mjs'),
    },
  );
}

function launchArgs(descriptor: BackendDescriptor, rt: RuntimeContext, host: string): string[] {
  return [
    '--config',
    rt.configPath,
    '--port',
    String(rt.port),
    '--hostname',
    host,
    '--advertise-host',
    host === '0.0.0.0' ? 'localhost' : host,
    ...descriptor.launch.extraArgs,
  ];
}

/**
 * Turns an agent definition plus runtime facts into a launch plan for one backend: the command and
 * arguments, the config file contents, and the environment. This is where Krama's common settings are
 * translated into each wrapper's own keys (system prompt, workspace, model, tool lists).
 */
export function buildLaunch(
  descriptor: BackendDescriptor,
  def: DefinitionBackend,
  rt: RuntimeContext,
  overrides?: Record<string, unknown>,
): BuiltLaunch {
  const problems: BuildProblem[] = validateOptions(descriptor, def.options, {
    workspaceProvided: true,
  }).map((i) => ({ path: i.path, code: i.code, message: i.message }));
  const host = rt.hostname ?? '127.0.0.1';

  const config: Record<string, unknown> = {
    agentCard: { name: rt.agentName, description: rt.agentDescription },
    server: {
      port: rt.port,
      hostname: host,
      advertiseHost: host === '0.0.0.0' ? 'localhost' : host,
    },
  };

  const common = def.common ?? {};
  for (const [k, v] of Object.entries(common)) {
    if (!(COMMON_CONFIG_SECTIONS as readonly string[]).includes(k)) {
      problems.push({
        path: `common.${k}`,
        code: 'unknown_common',
        message: `"${k}" is not a shared setting. Shared: ${COMMON_CONFIG_SECTIONS.join(', ')}. Put provider-specific settings in options.`,
      });
      continue;
    }
    config[k] = v;
  }
  if (rt.mcp && Object.keys(rt.mcp).length > 0)
    config.mcp = { ...((config.mcp as Record<string, unknown> | undefined) ?? {}), ...rt.mcp };

  const section: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(def.options ?? {})) section[k] = v;
  const m = descriptor.mapping;
  setPath(section, m.workspace, rt.workspace);
  if (def.model) setPath(section, m.model, def.model);
  if (rt.systemPrompt && m.systemPrompt) setPath(section, m.systemPrompt, rt.systemPrompt);
  if (rt.allowedTools?.length && m.allowedTools) setPath(section, m.allowedTools, rt.allowedTools);
  config[descriptor.providerKey] = section;

  const env = launchEnv(descriptor, def.secrets, rt, problems);
  const final = overrides ? deepMerge(config, overrides) : structuredClone(config);
  return {
    command: descriptor.package.bin,
    args: launchArgs(descriptor, rt, host),
    ...finish(descriptor, rt, final, env),
    problems,
    ok: problems.length === 0,
  };
}

/**
 * Launch plan for an agent that already has its own wrapper config (PACK-FORMAT section 3). The config is kept as it is;
 * Krama overlays only what belongs to this run: the port, the workspace, the prompt hints, its MCP servers and `overrides`
 * (live sub-agents, events). The provider key in the config decides which backend it is.
 */
export function deriveLaunch(
  descriptor: BackendDescriptor,
  base: Record<string, unknown>,
  def: { secrets?: Record<string, string> | undefined },
  rt: RuntimeContext,
  overrides?: Record<string, unknown>,
): BuiltLaunch {
  const problems: BuildProblem[] = [];
  const key = descriptor.providerKey;
  const own = base[key];
  if (!isPlain(own)) {
    problems.push({
      path: key,
      code: 'no_provider_section',
      message: `The config has no "${key}" section, which ${descriptor.id} needs`,
    });
  } else {
    problems.push(
      ...validateOptions(descriptor, own, { workspaceProvided: true }).map((i) => ({
        path: `${key}.${i.path}`,
        code: i.code,
        message: i.message,
      })),
    );
  }
  const host = rt.hostname ?? '127.0.0.1';
  let config = deepMerge(base, {
    server: {
      port: rt.port,
      hostname: host,
      advertiseHost: host === '0.0.0.0' ? 'localhost' : host,
    },
  });
  if (!isPlain(config.agentCard))
    config.agentCard = { name: rt.agentName, description: rt.agentDescription };
  if (rt.mcp && Object.keys(rt.mcp).length > 0) config = deepMerge(config, { mcp: rt.mcp });

  const section: Record<string, unknown> = isPlain(config[key]) ? config[key] : {};
  const m = descriptor.mapping;
  setPath(section, m.workspace, rt.workspace);
  if (rt.systemPrompt && m.systemPrompt) {
    const existing = getPath(section, m.systemPrompt);
    setPath(
      section,
      m.systemPrompt,
      typeof existing === 'string' && existing.trim() !== ''
        ? `${existing}\n\n${rt.systemPrompt}`
        : rt.systemPrompt,
    );
  }
  // Tools Krama itself gives the agent (its own MCP servers) are added to the pack's list, never in place of it.
  if (rt.allowedTools?.length && m.allowedTools) {
    const own = getPath(section, m.allowedTools);
    const mine = Array.isArray(own) ? own.filter((t): t is string => typeof t === 'string') : [];
    setPath(section, m.allowedTools, [...new Set([...mine, ...rt.allowedTools])]);
  }
  config[key] = section;
  if (overrides) config = deepMerge(config, overrides);

  const env = launchEnv(descriptor, def.secrets, rt, problems);
  return {
    command: descriptor.package.bin,
    args: launchArgs(descriptor, rt, host),
    ...finish(descriptor, rt, config, env),
    problems,
    ok: problems.length === 0,
  };
}
