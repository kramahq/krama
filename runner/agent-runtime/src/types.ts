import type { AgentFile } from '@kramahq/runner-protocol';
import { z } from 'zod';

/**
 * The agent runtime's own types. The runtime is used by every runner (in the server process, on a user's machine and
 * in a hosted sandbox) and imports nothing of the control plane (ADR-0037). Where a shape is shared with the control
 * plane's API (the backend descriptor, an agent's record) it is copied here; a server test checks the copies match, and
 * the server adapts the runtime to the engine's ports.
 */

// ---- Backend descriptors ---------------------------------------------------

/**
 * A backend is one A2A wrapper (`a2a-claude`, `a2a-codex`, …). Every wrapper shares one core
 * (agent card, server, session, timeouts, logging, MCP, memory, sub-agents) and adds its own
 * provider section, auth, workspace key and prerequisites. A descriptor is the declarative record of
 * both halves, so adding a provider means adding a file, never changing the engine.
 */

export const backendOptionType = z.enum([
  'string',
  'number',
  'boolean',
  'enum',
  'string[]',
  'object',
  'any',
]);

export const backendOption = z.object({
  /** Dotted path inside the provider section, e.g. `sandboxMode` or `provider.type`. */
  key: z.string().min(1),
  type: backendOptionType,
  /** Allowed values when `type` is `enum`. */
  values: z.array(z.string()).optional(),
  description: z.string(),
  default: z.unknown().optional(),
  required: z.boolean().optional(),
  /** The wrapper also reads this environment variable as a fallback. */
  env: z.string().optional(),
  /** Turning this on widens what the agent may do; the consent screen flags it. */
  risk: z.enum(['low', 'medium', 'high']).optional(),
  /** The value is a secret: pass it as a secret reference, never in the config file. */
  secret: z.boolean().optional(),
  /** Taken out of the config while the agent is confined to its run's workspace, because it reaches outside it. */
  confined: z.boolean().optional(),
});
export type BackendOption = z.infer<typeof backendOption>;

export const backendEnvVar = z.object({
  name: z.string().min(1),
  description: z.string(),
  required: z.boolean().default(false),
  secret: z.boolean().default(false),
  /** Variables sharing a group are alternatives (any one satisfies the group). */
  group: z.string().optional(),
});

export const osHints = z.object({
  any: z.string().optional(),
  macos: z.string().optional(),
  linux: z.string().optional(),
  windows: z.string().optional(),
});

export const backendPrerequisite = z.object({
  id: z.string(),
  description: z.string(),
  kind: z.enum(['binary', 'service', 'runtime', 'account']),
  /** How it is checked. A command is run without a shell; a URL is probed with GET. */
  check: z.union([
    z.object({ command: z.array(z.string()).min(1), expect: z.string().optional() }),
    z.object({ url: z.string() }),
    z.object({ manual: z.literal(true) }),
  ]),
  /** Optional prerequisites degrade gracefully instead of failing the check. */
  optional: z.boolean().optional(),
  install: osHints.optional(),
});
export type BackendPrerequisite = z.infer<typeof backendPrerequisite>;

/** Where Krama's common settings land inside the provider section (they differ per wrapper). */
export const backendMapping = z.object({
  /** Workspace directory the agent operates in. */
  workspace: z.string(),
  model: z.string().default('model'),
  /** Persona or system prompt text. */
  systemPrompt: z.string().optional(),
  /** Where the provider's tool allow/deny lists live, if it has them. */
  allowedTools: z.string().optional(),
});

export const backendCapabilities = z.object({
  /** May act as the run's orchestrator (needs MCP tool calling). */
  canOrchestrate: z.boolean(),
  /** Whether the wrapper reports cost: `unknown` until verified for that wrapper (wrapper task W2). */
  cost: z.enum(['reported', 'partial', 'not_reported', 'unknown']),
  /** Streams thought/trace/tool-call events (the sideband). */
  sideband: z.boolean(),
  /** Conversations can be resumed by `contextId`. */
  resumableSessions: z.boolean(),
});

/**
 * How a backend authenticates to its model provider (ADR-0035 and OD9 of the hosted-runners spec). Hosted agents only
 * use a credential the organisation gave: an API key or a cloud/enterprise credential, never a consumer subscription.
 * `subscriptionLogin` is the user's own CLI login on their own machine; it is never placed on a hosted runner.
 */
export const backendAuthMode = z.enum(['apiKey', 'cloudCredential', 'subscriptionLogin']);
export type BackendAuthMode = z.infer<typeof backendAuthMode>;

export const backendAuthEntry = z.object({
  mode: backendAuthMode,
  /** For a person: what this mode is and where it comes from. */
  description: z.string(),
  /** Environment variables this mode needs. A pack binds each by name under `secrets`; the runner resolves it where it runs. */
  env: z.array(z.string()).default([]),
  /** Provider options (dotted keys) this mode needs, if it is set in the config rather than the environment. */
  options: z.array(z.string()).default([]),
  /** Checked against the wrapper's own options. `false`: believed from its documentation, not yet confirmed. */
  confirmed: z.boolean().default(false),
});
export type BackendAuthEntry = z.infer<typeof backendAuthEntry>;

export const backendAuth = z
  .object({
    /** What the wrapper uses when nothing is configured, on a machine where its CLI is signed in. */
    default: backendAuthMode,
    modes: z.array(backendAuthEntry).min(1),
  })
  .refine((a) => a.modes.some((m) => m.mode === a.default), {
    message: 'The default mode must be one of the modes the backend lists',
    path: ['default'],
  });
export type BackendAuth = z.infer<typeof backendAuth>;

/**
 * A backend's session files. `paths` are folders or files, each starting with `{home}` (the home directory of the
 * account the wrapper runs as), `{agentDir}` (the wrapper's own directory for one agent) or `{workspace}`; nothing else
 * is accepted, so a descriptor cannot name an arbitrary place. They are read and written by the runner only.
 */
export const backendSessionState = z.object({
  paths: z
    .array(
      z
        .string()
        .regex(/^\{(home|agentDir|workspace)\}(\/[A-Za-z0-9._-]+)+$/)
        .refine((p) => !p.split('/').includes('..'), { message: 'no ".." segments' }),
    )
    .max(16)
    .default([]),
  /**
   * A new wrapper process that finds these files continues a conversation when it is sent the same `contextId`. `false`
   * (the default): not shown to be so; the backend is then treated as one that cannot resume after a restore.
   */
  restorable: z.boolean().default(false),
});
export type BackendSessionState = z.infer<typeof backendSessionState>;

export const backendDescriptor = z.object({
  $schema: z.string().optional(),
  /** Wrapper id; this is `AgentDefinition.backend.wrapper`. */
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  label: z.string(),
  description: z.string().optional(),
  /** The npm package that ships the wrapper and its executable. */
  package: z.object({
    name: z.string(),
    bin: z.string(),
    install: z.string(),
    docs: z.string().optional(),
    /** The one version of the package a runner installs (exact, no range). Default: `minVersion`. */
    version: z.string().optional(),
    /** The npm integrity (`sha512-...`) of that version's tarball, checked after install when given. */
    integrity: z.string().optional(),
    minVersion: z.string().optional(),
    /**
     * Packages that version brings and that people ask about by name, each at its exact version (`{ "@a2a-wrapper/core":
     * "3.7.0" }`). Shown on the About page; nothing is installed from it.
     */
    includes: z.record(z.string(), z.string()).optional(),
    /**
     * Arguments the wrapper's own command is run with once, after it was installed, when it has more to fetch
     * (`["setup"]`: the Python environment of a2a-antigravity).
     */
    setup: z
      .array(z.string().regex(/^[A-Za-z0-9._=-]{1,64}$/))
      .max(8)
      .optional(),
  }),
  /**
   * The provider's own command line tool, which stays the user's (Codex, Claude Code): the runner reports its version and the
   * web app warns when it is older than `minVersion`. A pack's backend may raise the minimum.
   */
  providerCli: z
    .object({
      name: z.string(),
      bin: z.string(),
      /** Default `--version`. */
      versionArgs: z.array(z.string()).optional(),
      minVersion: z.string().optional(),
      /**
       * Where the copy that comes with the wrapper is, under the wrapper's `node_modules` (the first that exists is
       * used). `{platform}`, `{arch}` and `{exe}` are filled in with Node's names. The wrapper runs this copy, so the
       * user needs no installation of their own.
       */
      shipped: z
        .array(
          z
            .string()
            .regex(/^[A-Za-z0-9@{}._/-]{1,200}$/)
            .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), {
              message: 'a path under node_modules',
            }),
        )
        .max(8)
        .optional(),
    })
    .optional(),
  /**
   * How a machine's sign-in to the provider is found out, without spending anything, and how a person signs in. Absent: it
   * cannot be told, and Krama says so.
   */
  signIn: z
    .object({
      check: z
        .union([
          /** The provider's own tool is asked; its words are matched, `signedOut` first. */
          z.object({
            args: z.array(z.string().regex(/^[A-Za-z0-9._=-]{1,32}$/)).max(8),
            signedIn: z.string().max(200),
            signedOut: z.string().max(200),
          }),
          /** A check built into the runner, for a provider whose tool has no such command. */
          z.object({ probe: z.enum(['copilot-sdk']) }),
        ])
        .optional(),
      /** Arguments the provider's own tool signs in with (`["login"]`). */
      login: z
        .array(z.string().regex(/^[A-Za-z0-9._=-]{1,32}$/))
        .max(8)
        .optional(),
      /** What a person does to sign in, in a sentence. */
      help: z.string().max(400),
    })
    .optional(),
  launch: z.object({
    defaultPort: z.number().int().positive(),
    /** GET path that answers once the wrapper is ready. */
    readyPath: z.string().default('/.well-known/agent-card.json'),
    startupTimeoutMs: z.number().int().positive().default(60_000),
    /** Extra CLI args always passed (rare). */
    extraArgs: z.array(z.string()).default([]),
  }),
  /** Key of the provider section in the wrapper config (`claude`, `codex`, …). */
  providerKey: z.string(),
  mapping: backendMapping,
  options: z.array(backendOption),
  env: z.array(backendEnvVar),
  prerequisites: z.array(backendPrerequisite),
  capabilities: backendCapabilities,
  /** The ways this backend can authenticate. Absent: not declared, so a hosted placement is refused. */
  auth: backendAuth.optional(),
  /**
   * Where the backend keeps a conversation on disk, so a run can be hibernated and restored in another sandbox
   * (ADR-0035). Absent: nothing is saved for it, and its agents start afresh after a restore.
   */
  sessionState: backendSessionState.optional(),
  /**
   * Suggested models for pickers, until the provider was asked for its list. The first is what a new agent gets. Any model
   * string the wrapper accepts still works.
   */
  models: z.array(z.string()).default([]),
  /**
   * The wrapper lists the provider's models with `models --json`, since this version of it. Absent: it has no such command,
   * and only `models` is offered.
   */
  listsModels: z
    .object({
      since: z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/),
    })
    .optional(),
  /** Where this descriptor came from. Set by the loader, not by authors. */
  origin: z.enum(['builtin', 'user', 'pack']).optional(),
});
export type BackendDescriptor = z.infer<typeof backendDescriptor>;
export type BackendDescriptorInput = z.input<typeof backendDescriptor>;

/** Settings every wrapper shares (the wrapper's core). Authors may set these per agent alongside provider options. */
export const COMMON_CONFIG_SECTIONS = [
  'session',
  'features',
  'timeouts',
  'logging',
  'mcp',
  'workspace',
  'memory',
  'subAgents',
  'events',
  'interactions',
] as const;

/** Read access to the registered backends. */
export interface BackendLookup {
  list(): BackendDescriptor[];
  get(id: string): BackendDescriptor | undefined;
}

// ---- Agents ----------------------------------------------------------------

export type AgentStatus = 'starting' | 'idle' | 'busy' | 'unhealthy' | 'stopped';

/** Who an agent is working for. The runtime only keeps it and filters by run. */
export interface AgentAssignment {
  runId: string;
  phaseId?: string;
  stepId?: string;
}

/** An agent process as the runtime reports it. */
export interface RuntimeAgent {
  id: string;
  definitionId: string;
  role: string;
  variant?: string;
  backend: string;
  model?: string;
  status: AgentStatus;
  /** Loopback address of the wrapper. */
  url: string;
  port?: number;
  pid?: number;
  startedAt: string;
  lastHealthAt?: string;
  assignment?: AgentAssignment;
  workspace?: { mode: 'isolated' | 'shared'; path: string };
  session?: { contextId?: string; resumable: boolean };
  /** The wrapper's agent card, as it served it once ready. */
  card?: Record<string, unknown>;
  /** Whether it was started inside Krama's sandbox, and why. */
  sandbox?: SandboxDecision;
}

/** Whether an agent is confined to its run workspace (see `confinement.ts`), with a sentence that says why. */
export interface SandboxDecision {
  enabled: boolean;
  reason: string;
}

/** The address of a running agent. */
export interface RuntimeAgentRef {
  id: string;
  url: string;
  role: string;
  backend: string;
}

export type RuntimeAgentFilter = { status?: AgentStatus[]; role?: string; runId?: string };

/** What the runtime needs of an agent definition. */
export interface RuntimeDefinition {
  id: string;
  role: string;
  variant?: string;
  name: string;
  description: string;
  backend: {
    /** Backend id from the registry, e.g. `a2a-codex`. */
    wrapper: string;
    model?: string | undefined;
    /** Provider-specific options, validated against that backend's descriptor. */
    options?: Record<string, unknown> | undefined;
    /** Settings every wrapper shares (session, timeouts, logging, …). */
    common?: Record<string, unknown> | undefined;
    /** Environment variable name → secret reference. Values are never stored here. */
    secrets?: Record<string, string> | undefined;
    /** How this agent authenticates to its model provider. Absent: what the backend's own local login provides. */
    authMode?: BackendAuthMode | undefined;
  };
}

/** What to start. */
export interface RuntimeSpawnSpec {
  definition: RuntimeDefinition;
  /** Reuse an id (restart); generated when omitted. */
  instanceId?: string;
  /** Start on this port when it is free: the address agents that call this one were configured with. */
  preferredPort?: number;
  assignment?: AgentAssignment;
  /** `isolated`: a private directory for this agent. `shared`: one directory shared by `key` (usually a run id). */
  workspace: { mode: 'isolated' | 'shared'; key: string };
  /**
   * Persona text, placed in the provider's own system-prompt key. When `baseConfig` is set the agent already has a
   * prompt of its own, so this text is appended to it instead.
   */
  systemPrompt?: string;
  /**
   * Start from the agent's own wrapper config, kept verbatim, instead of building one from the definition. `json` is an
   * embedded config; `dir` is a directory holding `config.json`, and the derived file is written next to it so relative
   * paths keep working. The provider key in the config decides the backend. `files` are the instruction and skill files
   * `json` names, for an agent whose source is on another machine: they are written next to its config at every start.
   */
  baseConfig?: { json: Record<string, unknown>; files?: AgentFile[] } | { dir: string };
  /** Deep-merged over the config just before launch: live sub-agents, events, anything set for this run. */
  overrides?: Record<string, unknown>;
  allowedTools?: string[];
  /** MCP servers for this agent, in the wrapper's `mcp` config format. */
  mcp?: Record<string, unknown>;
  /** Extra environment for this process (e.g. a scoped MCP token). Never logged. */
  env?: Record<string, string>;
  /**
   * What the caller decided about Krama's sandbox for this agent. It comes from the control plane (and, on a person's
   * machine, that machine's policy), never from a pack. Absent: sandboxed. `KRAMA_AGENT_CONFINEMENT=off` still wins.
   */
  sandbox?: SandboxDecision;
}

// ---- What the runtime is given ---------------------------------------------

export interface RuntimeClock {
  now(): Date;
}

/** Prefixed, sortable ids such as `agt_01J…`. */
export interface RuntimeIds {
  next<P extends string>(prefix: P): `${P}_${string}`;
}

/** Resolves a secret reference to its value. Values must never be logged or put in events. */
export interface SecretSource {
  resolve(ref: string): Promise<string | undefined>;
}

/** Something that happened to an agent: `agent.spawned`, `agent.idle`, `agent.busy`, `agent.unhealthy`, … */
export interface RuntimeEvent {
  type: string;
  subject: { type: 'agent'; id: string };
  data: { agentId: string; status: AgentStatus; role: string; backend: string } & Record<
    string,
    unknown
  >;
}

/** Where the runtime reports what happened to its agents. A failure to record is ignored. */
export interface RuntimeEventSink {
  append(event: RuntimeEvent): Promise<unknown>;
}
