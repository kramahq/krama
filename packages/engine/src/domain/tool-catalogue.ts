import type {
  RenderedTool,
  ToolApproval,
  ToolDefinition,
  ToolKeyAs,
  ToolOrigin,
  ToolPlace,
  ToolRisk,
  ToolServer,
} from '@kramahq/contract';

// ---- The tool catalogue: the rules that need no storage ---------------------------------------------------------------
//
// One description of a tool, and from it: the entry each backend reads, the approval an agent gets, whether it can run
// in a place, and which catalogue tool an entry in an agent's config is. Nothing here reads a secret or calls a tool.

/** The backends an entry can be written for: the wrapper each agent runs on. */
export const TOOL_BACKENDS = [
  'a2a-claude',
  'a2a-codex',
  'a2a-copilot',
  'a2a-opencode',
  'a2a-antigravity',
] as const;
export type ToolBackend = (typeof TOOL_BACKENDS)[number];

/** Variables Krama fills in itself when it starts an agent. They are never a person's secret to bind. */
export const KRAMA_TOOL_VARIABLES: readonly string[] = ['KRAMA_MCP_URL', 'KRAMA_MCP_TOKEN'];

/** A tool that cannot be described as asked. */
export class ToolRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolRenderError';
  }
}

const RANK: Record<ToolRisk, number> = { read: 0, write: 1, send: 2 };
export const riskRank = (r: ToolRisk): number => RANK[r];

/**
 * What an agent gets for a tool. A tool that only reads may be called with nobody watching; one that changes things or
 * sends data out asks a person. The organisation can make a reading tool ask too; it cannot make a changing one run
 * unattended: where the declared risk and the setting disagree, the stricter wins. Krama's own tools are served by Krama,
 * which checks every call itself (ADR-0039), so the agent's backend is not asked to gate them a second time.
 */
export function approvalOf(
  risk: ToolRisk,
  origin: ToolOrigin,
  setting?: ToolApproval | undefined,
): ToolApproval {
  if (origin === 'krama') return 'unattended';
  if (risk !== 'read') return 'ask';
  return setting === 'ask' ? 'ask' : 'unattended';
}

/** The address and the headers of a tool that takes the key in `variable` the way `as` says. Never the key itself. */
export function withKey(
  url: string,
  variable: string,
  as: ToolKeyAs = { in: 'bearer' },
): { url: string; headers?: Record<string, string> } {
  const key = `\${${variable}}`;
  switch (as.in) {
    case 'bearer':
      return { url, headers: { Authorization: `Bearer ${key}` } };
    case 'header':
      return { url, headers: { [as.name]: `${as.prefix ?? ''}${key}` } };
    case 'query': {
      const [address, fragment] = url.split('#', 2);
      const join = !address!.includes('?') ? '?' : /[?&]$/.test(address!) ? '' : '&';
      return { url: `${address}${join}${as.name}=${key}${fragment ? `#${fragment}` : ''}` };
    }
  }
}

const VAR = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
/** Every `${NAME}` a server's description refers to. */
export function variablesOf(server: ToolServer): string[] {
  const texts =
    server.kind === 'stdio'
      ? [server.command, ...server.args, ...Object.values(server.env ?? {})]
      : [server.url, ...Object.values(server.headers ?? {})];
  const out = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(VAR)) out.add(m[1]!);
  return [...out];
}

/** The operating system of the machine an agent runs on, when the caller knows it. */
export type ToolOs = 'linux' | 'macos' | 'windows';

/** Commands that are `.cmd` shims on Windows: started through `cmd /c` there. */
const WINDOWS_SHIMS = new Set(['npx', 'npm', 'pnpm', 'yarn', 'pnpx', 'bunx']);

const nonEmpty = <T extends Record<string, string>>(r: T | undefined): r is T =>
  !!r && Object.keys(r).length > 0;

/**
 * The entry one backend reads for a server, with its approval. The shapes are the wrappers' own (their published
 * `agent-config.schema.json`, which allows no other keys):
 *
 * - Claude, Codex, Copilot and Antigravity: `stdio` (`command`, `args`, `env`) and `http` (`url`, `headers`).
 * - Copilot also has `sse`.
 * - OpenCode: `local` (`command` as one list, `environment`) and `remote`.
 * - Only Codex has an approval setting per server (`defaultToolsApprovalMode`). Headless Codex fails a call that is not
 *   pre-approved, so `approve` is written only for a tool that may run unattended and `prompt` for one that asks.
 * - On Windows a command shim (`npx`, `npm`, `pnpm`, `yarn`) is a `.cmd` file a program cannot start directly, so with
 *   `os: 'windows'` it is written as `cmd /c npx ...`. Without an `os` the entry is the same everywhere.
 */
export function renderServer(
  server: ToolServer,
  backend: string | undefined,
  approval: ToolApproval,
  os?: ToolOs,
): { entry: Record<string, unknown>; notes: string[] } {
  const notes: string[] = [];
  let entry: Record<string, unknown>;
  if (server.kind === 'stdio') {
    const [command, ...args] =
      os === 'windows' && WINDOWS_SHIMS.has(server.command.toLowerCase())
        ? ['cmd', '/c', server.command, ...server.args]
        : [server.command, ...server.args];
    entry =
      backend === 'a2a-opencode'
        ? {
            type: 'local',
            command: [command!, ...args],
            ...(nonEmpty(server.env) ? { environment: { ...server.env } } : {}),
          }
        : {
            type: 'stdio',
            command: command!,
            ...(args.length ? { args } : {}),
            ...(nonEmpty(server.env) ? { env: { ...server.env } } : {}),
          };
  } else {
    const headers = nonEmpty(server.headers) ? { headers: { ...server.headers } } : {};
    if (backend === 'a2a-opencode') entry = { type: 'remote', url: server.url, ...headers };
    else if (server.transport === 'sse' && backend === 'a2a-copilot')
      entry = { type: 'sse', url: server.url, ...headers };
    else {
      entry = { type: 'http', url: server.url, ...headers };
      if (server.transport === 'sse')
        notes.push(
          'This backend reads streamable HTTP only, and the tool is described as SSE. It may not connect.',
        );
    }
  }
  if (backend === 'a2a-codex')
    entry['defaultToolsApprovalMode'] = approval === 'unattended' ? 'approve' : 'prompt';
  else if (approval === 'ask')
    notes.push(
      'This backend has no approval setting for one tool, so Krama cannot make it ask before each call. Whether it asks follows the agent’s own permission settings.',
    );
  return { entry, notes };
}

/** What to put on an agent for a tool: the entry for its backend and what still has to be bound. */
export function renderTool(
  def: ToolDefinition,
  backend: string,
  approval: ToolApproval,
  name: string = def.id,
  os?: ToolOs,
): RenderedTool {
  if (!(TOOL_BACKENDS as readonly string[]).includes(backend))
    throw new ToolRenderError(
      `Krama does not know how ${backend} wants a tool written. It writes them for: ${TOOL_BACKENDS.join(', ')}.`,
    );
  const { entry, notes } = renderServer(def.server, backend, approval, os);
  const vars = variablesOf(def.server);
  return {
    name,
    backend,
    entry,
    approval,
    secrets: vars.filter((v) => !KRAMA_TOOL_VARIABLES.includes(v)),
    filledByKrama: vars.filter((v) => KRAMA_TOOL_VARIABLES.includes(v)),
    notes,
    from: { tool: def.id, version: def.version },
  };
}

// ---- Can it run here -------------------------------------------------------------------------------------------------

/** What is known about a place agents run. Only what is cheap to know; the rest is said to be unknown. */
export type ToolPlaceFacts =
  | {
      kind: 'server';
      label: string;
      /** The Node major version of this machine. */
      node: number;
      os: 'linux' | 'macos' | 'windows' | undefined;
      /** Whether a program is on the path. */
      has: (binary: string) => boolean;
    }
  | {
      kind: 'runner';
      id: string;
      label: string;
      /** As the runner reported it. A runner does not say which programs it has. */
      os: string | undefined;
    }
  | { kind: 'sandbox'; label: string };

/**
 * Whether a tool can run in a place, said before a run and not found out in it. `no` always carries what is missing.
 * `unknown` is an honest answer: a runner does not report its programs, so Krama names what to look at there.
 */
export function canRun(def: ToolDefinition, place: ToolPlaceFacts): ToolPlace {
  const base = {
    kind: place.kind,
    label: place.label,
    ...(place.kind === 'runner' ? { id: place.id } : {}),
  };
  const done = (verdict: ToolPlace['verdict'], reasons: string[]): ToolPlace => ({
    ...base,
    verdict,
    reasons,
  });
  if (def.runs === 'server') return done('yes', ['Krama serves this tool itself.']);

  const hosts = [...def.needs.hosts, ...(def.needs.anyHost ? ['any website it is sent to'] : [])];
  if (place.kind === 'sandbox') {
    if (def.runs === 'remote')
      return done('unknown', [
        hosts.length
          ? `The sandbox must be let out to ${hosts.join(', ')}. Its outbound access is locked down unless that is allowed.`
          : 'The sandbox must be let out to the address of this tool.',
      ]);
    if (def.needs.prebaked) return done('yes', ['It is already inside the sandbox image.']);
    return done('no', [
      'It is not prepared inside the hosted sandbox, and a sandbox does not download a package while it runs.',
    ]);
  }

  if (def.runs === 'remote')
    return done('yes', [
      hosts.length
        ? `Needs this machine to reach ${hosts.join(', ')}.`
        : 'Reached over the network.',
    ]);

  const os = def.needs.os;
  const node = def.needs.runtime.node;
  const binaries = def.needs.runtime.binaries ?? [];
  const missing: string[] = [];
  const unsure: string[] = [];
  if (os && place.os && !(os as string[]).includes(place.os))
    missing.push(`It runs on ${os.join(', ')}, and this machine is ${place.os}.`);
  if (os && !place.os) unsure.push(`It runs on ${os.join(', ')} only.`);
  if (place.kind === 'server') {
    if (node !== undefined && place.node < node)
      missing.push(`It needs Node ${node} or newer, and this machine has Node ${place.node}.`);
    for (const b of binaries)
      if (!place.has(b)) missing.push(`It needs ${b}, which is not on this machine's path.`);
  } else {
    if (node !== undefined) unsure.push(`It needs Node ${node} or newer on that machine.`);
    if (binaries.length) unsure.push(`It needs ${binaries.join(', ')} on that machine.`);
  }
  if (missing.length) return done('no', missing);
  if (unsure.length) return done('unknown', unsure);
  return done(
    'yes',
    hosts.length ? [`Needs this machine to reach ${hosts.join(', ')}.`] : ['Nothing is missing.'],
  );
}

// ---- Which tool an agent's entry is ------------------------------------------------------------------------------------

/** What identifies a tool in an agent's entry: its package (without the version) or its address. */
function fingerprint(def: ToolDefinition): { find: string; version?: RegExp } | undefined {
  if (def.server.kind === 'http') return { find: def.server.url };
  for (const arg of def.server.args) {
    const m = /^((?:@[^/@\s]+\/)?[^/@\s-][^/@\s]*)@([^\s@]+)$/.exec(arg);
    if (m)
      return {
        find: m[1]!,
        version: new RegExp(`(?:^|\\s)${m[1]!.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}@(\\S+)`),
      };
  }
  return undefined;
}

/**
 * The catalogue tool an entry of an agent's config is, told from the entry itself: an agent's config carries no link
 * to the catalogue and needs none to run. `target` is the entry's command line or address.
 */
export function matchTool(
  defs: readonly ToolDefinition[],
  entry: { name: string; target: string },
): { tool: ToolDefinition; version?: string } | undefined {
  for (const def of defs) {
    const f = fingerprint(def);
    if (!f) continue;
    if (def.server.kind === 'http') {
      if (entry.target === f.find) return { tool: def };
      continue;
    }
    const m = f.version?.exec(entry.target);
    if (m) return { tool: def, version: m[1]! };
    if (entry.target.split(/\s+/).includes(f.find)) return { tool: def };
  }
  // Krama's own tools are told by the name Krama keeps for each.
  const own = defs.find((d) => d.runs === 'server' && d.id === entry.name);
  return own ? { tool: own } : undefined;
}

/** What a newer description asks for that the allowed one did not have. */
export function newAccess(
  allowed: ToolDefinition,
  latest: ToolDefinition,
): { newHosts: string[]; newSecrets: string[]; riskRaised: boolean } {
  const hosts = new Set(allowed.needs.hosts);
  const secrets = new Set(allowed.needs.secrets.map((s) => s.variable));
  return {
    newHosts: [
      ...latest.needs.hosts.filter((h) => !hosts.has(h)),
      ...(latest.needs.anyHost && !allowed.needs.anyHost ? ['any host'] : []),
    ],
    newSecrets: latest.needs.secrets.map((s) => s.variable).filter((s) => !secrets.has(s)),
    riskRaised: riskRank(latest.risk) > riskRank(allowed.risk),
  };
}

/** Whether a tool is one a search for these words would want. Every word must be found somewhere a person reads. */
export function toolMatches(def: ToolDefinition, q: string | undefined): boolean {
  const words = (q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = [def.id, def.name, def.purpose, def.description, ...def.purposes]
    .join(' ')
    .toLowerCase();
  return words.every((w) => text.includes(w));
}
