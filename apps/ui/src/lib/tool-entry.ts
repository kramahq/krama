import type { StudioDocument, ToolKeyAs, ToolServer } from '@kramahq/contract';

/*
 * A tool an agent or the library has, read back into what its form asks, so it can be changed. Only what the form can hold
 * is read: anything else (two headers, a setting of the backend's own) gives nothing, and the pack file is the place to
 * change it. A form that opened with a part missing would lose that part when it is saved.
 */

/** What the forms ask about a tool at an address or a command. */
export interface ToolFields {
  at: 'url' | 'command';
  url: string;
  type: 'http' | 'sse';
  command: string;
  args: string[];
  /** The names of the keys it takes. */
  keys: string[];
  keyAs: ToolKeyAs;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');
const blank: ToolFields = {
  at: 'url',
  url: '',
  type: 'http',
  command: '',
  args: [],
  keys: [],
  keyAs: { in: 'bearer' },
};
const VAR = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/;

/** An address and its headers as the address, the name of the key and how the key is sent. */
export function readAddress(
  url: string,
  headers: Record<string, unknown> = {},
): Pick<ToolFields, 'url' | 'keys' | 'keyAs'> | undefined {
  const list = Object.entries(headers);
  const inUrl = VAR.exec(url);
  if (list.length + (inUrl ? 1 : 0) > 1) return undefined;
  if (inUrl) {
    const part = /([?&])([A-Za-z0-9_.~-]+)=\$\{([A-Za-z_][A-Za-z0-9_]*)\}(?=&|#|$)/.exec(url);
    if (!part) return undefined;
    // The part goes, with its `&`, and the `?` stays when something follows it.
    const rest = url.slice(part.index + part[0].length);
    const without =
      url.slice(0, part.index) +
      (part[1] === '?' && rest.startsWith('&') ? `?${rest.slice(1)}` : rest);
    return { url: without, keys: [part[3]!], keyAs: { in: 'query', name: part[2]! } };
  }
  const [name, value] = list[0] ?? [];
  if (name === undefined) return { url, keys: [], keyAs: { in: 'bearer' } };
  const m =
    typeof value === 'string' ? /^([^$]*)\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value) : null;
  if (!m) return undefined;
  const [, prefix = '', key = ''] = m;
  return {
    url,
    keys: [key],
    keyAs:
      name.toLowerCase() === 'authorization' && prefix === 'Bearer '
        ? { in: 'bearer' }
        : { in: 'header', name, ...(prefix ? { prefix } : {}) },
  };
}

/** The entry of an agent's `mcp` block, in any backend's shape, as the fields of the form. */
export function readEntry(entry: unknown): ToolFields | undefined {
  if (!isObject(entry)) return undefined;
  const { type, url, headers, command, args, env, environment, ...more } = entry;
  delete more['defaultToolsApprovalMode']; // written from the choice below, not from here
  if (Object.keys(more).length > 0) return undefined;
  if (typeof url === 'string') {
    if (![undefined, 'http', 'sse', 'remote'].includes(type as string | undefined))
      return undefined;
    if (headers !== undefined && !isObject(headers)) return undefined;
    const read = readAddress(url, headers);
    return read && { ...blank, ...read, type: type === 'sse' ? 'sse' : 'http' };
  }
  const vars = env ?? environment ?? {};
  // A variable given a value of its own, or another variable's, is more than a key's name.
  if (!isObject(vars) || Object.entries(vars).some(([k, v]) => v !== `\${${k}}`)) return undefined;
  const line = Array.isArray(command) ? command : [command, ...(strings(args) ? args : [])];
  if (!strings(line) || !line[0] || (args !== undefined && !strings(args))) return undefined;
  const [program, ...rest] = line;
  return { ...blank, at: 'command', command: program!, args: rest, keys: Object.keys(vars) };
}

/** An agent's config in the pack, as data. */
export const configOf = (
  document: Pick<StudioDocument, 'manifest'>,
  agent: string,
): Record<string, unknown> | undefined => {
  const agents = document.manifest?.['agents'];
  const entry = isObject(agents) ? agents[agent] : undefined;
  return isObject(entry) && isObject(entry['config']) ? entry['config'] : undefined;
};

/** Whether Claude asks a person before it uses a tool. Nothing when it is neither: then it refuses the tool. */
export function claudeApproval(
  config: Record<string, unknown> | undefined,
  tool: string,
): 'ask' | 'unattended' | undefined {
  const claude = config?.['claude'];
  const allowed = isObject(claude) ? claude['allowedTools'] : undefined;
  if (Array.isArray(allowed) && allowed.includes(`mcp__${tool}`)) return 'unattended';
  const interactions = config?.['interactions'];
  return isObject(interactions) && interactions['mode'] === 'ask' ? 'ask' : undefined;
}

/** A tool of the library as its form wrote it: a package at a version, or a server at an address. */
export function readServer(
  server: ToolServer,
):
  | { where: 'package'; pkg: string; version: string; args: string[] }
  | ({ where: 'server' } & Pick<ToolFields, 'url' | 'keys' | 'keyAs'>)
  | undefined {
  if (server.kind === 'http') {
    const read = readAddress(server.url, server.headers);
    return read && { where: 'server', ...read };
  }
  const [yes, spec, ...args] = server.args;
  const m = /^(.+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(spec ?? '');
  if (server.command !== 'npx' || yes !== '-y' || !m) return undefined;
  return { where: 'package', pkg: m[1]!, version: m[2]!, args };
}
