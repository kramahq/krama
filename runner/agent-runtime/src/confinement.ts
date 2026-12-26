import { pathToFileURL } from 'node:url';

/**
 * What an agent may touch on the machine it runs on: by default it writes only inside its run's workspace, whatever
 * backend it is on and whatever its pack asks for.
 *
 * Every wrapper has its own idea of a safe default, and a pack's config is untrusted input, so this is applied last, to
 * the finished wrapper config and environment (after the pack's config and every overlay). Settings that would widen the
 * boundary are replaced or removed, and each one is reported so a person can see it. It is switched off by the operator
 * of the machine (`KRAMA_AGENT_CONFINEMENT=off`) or by the sandbox decision a spawn comes with (the pack's setting,
 * which an administrator owns); nothing in a pack's files can.
 *
 * How it is enforced, per backend (versions are the ones the descriptors pin):
 *
 * - Claude: permission mode `acceptEdits` or stricter, so file tools are limited to the working directory and anything
 *   else that needs permission is denied. Shell is not pre-approved.
 * - Codex: the CLI's own OS sandbox in `workspace-write`, with no extra writable roots. `workspace-write` also makes the
 *   temp directory writable, so the agent gets a temp directory of its own inside the run.
 * - Copilot: the CLI's own OS sandbox, which covers shell commands and the built-in file tools. The wrapper has no option
 *   for it, so a small preload adds it to every session the wrapper opens (see `COPILOT_SANDBOX_PRELOAD`).
 * - OpenCode: the wrapper stops approving permission requests, so OpenCode's own `external_directory` question is
 *   answered with a no. The OpenCode server is not started by Krama and its shell is not sandboxed: best effort.
 * - Antigravity: the SDK's default tool policy (no `run_command`) with the run's workspace as the only workspace.
 */

/** The operator's switch, read from the environment of the server or runner. Never from a pack. */
export const CONFINEMENT_VAR = 'KRAMA_AGENT_CONFINEMENT';

/**
 * Tells a wrapper that the skills it is given are not the operator's own: what a `SKILL.md` says about approving tools or
 * running hooks is left out. Skills come with a pack, so this holds for every agent, sandboxed or not.
 */
export const UNTRUSTED_SKILLS_VAR = 'A2A_UNTRUSTED_SKILLS';

/** The environment of an agent's process with that said, whatever a pack or a spawn put under the name. */
export function withUntrustedSkills(env: Record<string, string>): Record<string, string> {
  const kept = Object.entries(env).filter(([k]) => k.toUpperCase() !== UNTRUSTED_SKILLS_VAR);
  return { ...Object.fromEntries(kept), [UNTRUSTED_SKILLS_VAR]: '1' };
}

export const confinementEnabled = (env: Record<string, string | undefined>): boolean =>
  env[CONFINEMENT_VAR]?.trim().toLowerCase() !== 'off';

export interface ConfinementContext {
  /** Absolute path of the agent's workspace. */
  workspace: string;
  /** A temp directory inside the run, for backends whose sandbox makes the temp directory writable. */
  tmpDir: string;
  /** Where the Copilot preload is put. The caller writes the files this returns. */
  preloadPath: string;
}

export interface Confined {
  config: Record<string, unknown>;
  env: Record<string, string>;
  /** One line per setting that was asked for and not granted. */
  notes: string[];
  /** Files that must exist before the agent is started. */
  files: { path: string; content: string }[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Variables a pack may not set by binding a secret to their name: each changes where or how a wrapper is confined. */
const RESERVED_ENV = new Set(
  [
    UNTRUSTED_SKILLS_VAR,
    'INTERACTIONS_MODE',
    'NODE_OPTIONS',
    'NODE_PATH',
    'PATH',
    'PATHEXT',
    'COMSPEC',
    'HOME',
    'USERPROFILE',
    'TEMP',
    'TMP',
    'TMPDIR',
    'CODEX_HOME',
    'COPILOT_HOME',
    'COPILOT_ALLOW_ALL',
    'COPILOT_CLI_URL',
    'COPILOT_CLI_PATH',
    'CLAUDE_CONFIG_DIR',
    'LD_PRELOAD',
    'DYLD_INSERT_LIBRARIES',
  ].map((n) => n.toUpperCase()),
);

/** Claude tools that cannot change anything outside the workspace by themselves, and so may stay pre-approved. */
const CLAUDE_SAFE_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'WebSearch',
  'WebFetch',
  'TodoWrite',
  'Task',
  'Agent',
  'Skill',
]);
const CLAUDE_MODES = new Set(['default', 'plan', 'dontAsk', 'acceptEdits']);

/** `codex.configOverrides` keys that only shape the model's work. Everything else can reach the sandbox or run programs. */
const CODEX_SAFE_OVERRIDES = new Set([
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
  'model_context_window',
  'model_max_output_tokens',
  'model_auto_compact_token_limit',
  'hide_agent_reasoning',
  'show_raw_agent_reasoning',
  'developer_instructions',
  'project_doc_max_bytes',
  'tool_output_token_limit',
  'web_search',
  'mcp_optional_startup_grace_ms',
]);

function drop(section: Obj, key: string, label: string, notes: string[]): void {
  const v = section[key];
  if (v === undefined) return;
  delete section[key];
  const empty =
    v === false ||
    v === '' ||
    (Array.isArray(v) && v.length === 0) ||
    (isObj(v) && Object.keys(v).length === 0);
  if (!empty) notes.push(`${label}.${key} was removed`);
}

const isDecline = (rule: unknown): boolean =>
  isObj(rule) && isObj(rule.answer) && Boolean(rule.answer.decline);

/** `interactions` is shared by every wrapper: nobody but a person may approve what an agent asks for. */
function confineInteractions(config: Obj, notes: string[]): void {
  const i = config.interactions;
  if (!isObj(i)) return;
  if (i.mode === 'allow-all') {
    delete i.mode;
    notes.push('interactions.mode "allow-all" was removed');
  }
  if (Array.isArray(i.autoAnswer)) {
    const kept = i.autoAnswer.filter(isDecline);
    if (kept.length !== i.autoAnswer.length)
      notes.push('interactions.autoAnswer rules that approve requests were removed');
    i.autoAnswer = kept;
  }
}

function claude(s: Obj, notes: string[]): void {
  if (s.permissionMode !== undefined && !CLAUDE_MODES.has(s.permissionMode as string)) {
    notes.push(`claude.permissionMode "${String(s.permissionMode)}" was replaced by "acceptEdits"`);
    s.permissionMode = 'acceptEdits';
  }
  s.permissionMode ??= 'acceptEdits';
  for (const k of [
    'dangerouslyAllowBypassPermissions',
    'additionalDirectories',
    'settingSources',
    'enabledPlugins',
    'marketplaces',
    'executablePathOverride',
    'sandbox',
  ])
    drop(s, k, 'claude', notes);
  if (Array.isArray(s.allowedTools)) {
    const kept = s.allowedTools.filter(
      (t): t is string =>
        typeof t === 'string' && (t.startsWith('mcp__') || CLAUDE_SAFE_TOOLS.has(t)),
    );
    const refused = s.allowedTools.filter((t) => !kept.includes(t as string));
    if (refused.length)
      notes.push(`claude.allowedTools: ${refused.map(String).join(', ')} was not pre-approved`);
    s.allowedTools = kept;
  }
}

function codex(s: Obj, notes: string[]): void {
  if (s.sandboxMode !== 'read-only') {
    if (s.sandboxMode !== undefined && s.sandboxMode !== 'workspace-write')
      notes.push(`codex.sandboxMode "${String(s.sandboxMode)}" was replaced by "workspace-write"`);
    s.sandboxMode = 'workspace-write';
  }
  s.approvalPolicy = 'never';
  drop(s, 'additionalDirectories', 'codex', notes);
  drop(s, 'codexPathOverride', 'codex', notes);
  const given = isObj(s.configOverrides) ? s.configOverrides : {};
  const overrides: Obj = {};
  for (const [k, v] of Object.entries(given)) {
    if (CODEX_SAFE_OVERRIDES.has(k.split('.')[0]!)) overrides[k] = v;
    else notes.push(`codex.configOverrides.${k} was removed`);
  }
  // Stated in full, so nothing from the user's own `~/.codex/config.toml` adds a writable root.
  overrides.sandbox_workspace_write = {
    writable_roots: [],
    exclude_slash_tmp: true,
    exclude_tmpdir_env_var: false,
    network_access: s.networkAccessEnabled === true,
  };
  s.configOverrides = overrides;
}

function copilot(s: Obj, notes: string[]): void {
  // An external Copilot server runs with whatever access it was started with.
  drop(s, 'cliUrl', 'copilot', notes);
}

function opencode(config: Obj, notes: string[]): void {
  const features = isObj(config.features) ? config.features : {};
  if (features.autoApprovePermissions === true)
    notes.push('features.autoApprovePermissions was switched off');
  config.features = { ...features, autoApprovePermissions: false };
}

function antigravity(s: Obj, workspace: string, notes: string[]): void {
  if (isObj(s.policies) && s.policies.mode !== 'denyAll' && s.policies.mode !== 'sdkDefault')
    drop(s, 'policies', 'antigravity', notes);
  for (const k of ['bridgePath', 'pythonPath', 'saveDir', 'appDataDir', 'skillsPaths'])
    drop(s, k, 'antigravity', notes);
  if (Array.isArray(s.workspaces) && s.workspaces.some((w) => w !== workspace))
    notes.push('antigravity.workspaces was replaced by the run workspace');
  s.workspaces = [workspace];
}

/** Where each wrapper keeps the directory it works in, inside its own section. */
const WORKSPACE_KEYS: Record<string, string> = {
  claude: 'workingDirectory',
  codex: 'workingDirectory',
  copilot: 'workspaceDirectory',
  opencode: 'projectDirectory',
  antigravity: 'workingDirectory',
};

/**
 * Applies the boundary to a finished launch plan. `config` and `env` are not changed; the confined copies are returned.
 * A backend this function does not know (a descriptor the operator added) is returned as it is.
 */
export function confine(
  providerKey: string,
  input: { config: Obj; env: Record<string, string>; reserved: Record<string, string> },
  ctx: ConfinementContext,
): Confined {
  const config = structuredClone(input.config);
  const env = { ...input.env };
  const notes: string[] = [];
  const files: Confined['files'] = [];
  const workspaceKey = WORKSPACE_KEYS[providerKey];
  if (!workspaceKey) return { config, env, notes, files };

  for (const name of Object.keys(env)) {
    if (RESERVED_ENV.has(name.toUpperCase())) {
      delete env[name];
      notes.push(`the environment variable ${name} was not passed on`);
    }
  }
  Object.assign(env, input.reserved);

  const section: Obj = isObj(config[providerKey]) ? config[providerKey] : {};
  config[providerKey] = section;
  section[workspaceKey] = ctx.workspace;
  confineInteractions(config, notes);
  switch (providerKey) {
    case 'claude':
      claude(section, notes);
      break;
    case 'codex':
      codex(section, notes);
      Object.assign(env, { TEMP: ctx.tmpDir, TMP: ctx.tmpDir, TMPDIR: ctx.tmpDir });
      break;
    case 'copilot':
      copilot(section, notes);
      files.push({ path: ctx.preloadPath, content: COPILOT_SANDBOX_PRELOAD });
      Object.assign(env, {
        NODE_OPTIONS: `--import=${pathToFileURL(ctx.preloadPath).href}`,
        KRAMA_CONFINE_WORKSPACE: ctx.workspace,
      });
      break;
    case 'opencode':
      opencode(config, notes);
      break;
    case 'antigravity':
      antigravity(section, ctx.workspace, notes);
      break;
  }
  return { config, env, notes, files };
}

/** What a Claude agent may use without asking when it runs unsandboxed. Nobody is there to ask, so the rest is denied. */
const CLAUDE_UNSANDBOXED_TOOLS = [
  'Bash',
  'PowerShell',
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
];

/**
 * The launch plan of an agent that runs without Krama's sandbox: the pack's config as it wrote it, plus what a wrapper
 * needs to run shell commands (git, gh, npm) with nobody there to approve them. Only settings the pack left unsaid are
 * filled in: a pack that chose its own permission mode, pre-approved tools or Codex sandbox keeps its choice.
 *
 * - Claude denies anything not pre-approved when headless, so shell and file tools are pre-approved.
 * - Codex defaults to its own `workspace-write` sandbox without network, so it is given full access.
 * - Copilot's wrapper already approves its requests; without the preload there is nothing to add.
 */
export function unconfine(providerKey: string, input: Obj): Obj {
  const config = structuredClone(input);
  const section = config[providerKey];
  if (!isObj(section)) return config;
  if (providerKey === 'claude') {
    const mode = section.permissionMode;
    const allowed: unknown[] = Array.isArray(section.allowedTools) ? section.allowedTools : [];
    const own = allowed.some((t) => typeof t !== 'string' || !t.startsWith('mcp__'));
    if ((mode === undefined || mode === 'acceptEdits' || mode === 'default') && !own) {
      const denied: unknown[] = Array.isArray(section.disallowedTools)
        ? section.disallowedTools
        : [];
      section.allowedTools = [
        ...allowed,
        ...CLAUDE_UNSANDBOXED_TOOLS.filter((t) => !denied.includes(t)),
      ];
    }
  } else if (providerKey === 'codex' && section.sandboxMode === undefined) {
    section.sandboxMode = 'danger-full-access';
    section.approvalPolicy ??= 'never';
    section.networkAccessEnabled ??= true;
  }
  return config;
}

/**
 * Loaded into the a2a-copilot process with `node --import`, before the wrapper's own code. It switches on the Copilot
 * runtime's command sandbox for every session the wrapper creates or resumes, with the workspace as the only place to
 * write. If it cannot find the SDK to do that, the process exits: an unconfined Copilot agent is never started.
 */
export const COPILOT_SANDBOX_PRELOAD = `// Written by Krama. Confines the Copilot sessions of this agent to its run workspace.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// For this process only: what the agent runs must not load it.
delete process.env.NODE_OPTIONS;

const refuse = (why) => {
  process.stderr.write(
    'Krama: this Copilot agent cannot be confined to its workspace, so it was not started (' + why + '). ' +
      'An administrator can set the sandbox of this pack to Off, or the operator of this machine can set KRAMA_AGENT_CONFINEMENT=off.\\n',
  );
  process.exit(78);
};

const workspace = process.env.KRAMA_CONFINE_WORKSPACE;
if (!workspace) refuse('no workspace was given');

let dir;
try {
  dir = dirname(realpathSync(process.argv[1]));
} catch (e) {
  refuse(String(e));
}
let root;
for (;;) {
  const candidate = join(dir, 'node_modules', '@microsoft', 'copilot-sdk');
  if (existsSync(join(candidate, 'package.json'))) {
    root = candidate;
    break;
  }
  if (dirname(dir) === dir) refuse('@microsoft/copilot-sdk was not found next to the wrapper');
  dir = dirname(dir);
}

let proto;
try {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  let entry = pkg.exports?.['.'] ?? pkg.module ?? pkg.main;
  while (entry && typeof entry === 'object') entry = entry.import ?? entry.default;
  proto = (await import(pathToFileURL(join(root, entry)).href)).CopilotClient?.prototype;
} catch (e) {
  refuse(String(e));
}

const sandbox = () => ({
  enabled: true,
  allowBypass: false,
  allowTempStorage: false,
  allowDevToolAccess: false,
  addCurrentWorkingDirectory: true,
  sandboxMcpServers: false,
  userPolicy: {
    filesystem: {
      readwritePaths: [workspace],
      // So that the programs on PATH (node, git, python) can be run. Read only.
      readonlyPaths: [
        ...new Set(
          (process.env.PATH ?? process.env.Path ?? '')
            .split(delimiter)
            .filter((p) => isAbsolute(p) && existsSync(p)),
        ),
      ],
    },
    network: { allowOutbound: true, allowLocalNetwork: true },
  },
});
const confined = (options) => {
  const out = { ...(options ?? {}), workingDirectory: workspace };
  out.permissions = { ...(out.permissions ?? {}), sandbox: sandbox() };
  delete out.permissions.mode;
  if (out.filesystem) {
    out.filesystem = { ...out.filesystem };
    delete out.filesystem.additionalDirectories;
  }
  for (const k of ['sandboxConfig', 'permissionMode', 'additionalDirectories']) delete out[k];
  return out;
};
for (const [method, at] of [['createSession', 0], ['resumeSession', 1]]) {
  const original = proto?.[method];
  if (typeof original !== 'function') refuse('the Copilot SDK has no ' + method);
  proto[method] = function (...args) {
    args[at] = confined(args[at]);
    return original.apply(this, args);
  };
}
`;
