import { error, warning, type PackIssue } from './issues.js';

const VAR = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** A key whose value is a credential by its name. */
const SECRET_KEY =
  /(^|[_-])(token|secret|password|passwd|api[_-]?key|apikey|authorization|credential)s?$/i;

/** Strings that are credentials by their shape, wherever they sit. */
const SECRET_SHAPES: { re: RegExp; what: string }[] = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, what: 'a private key' },
  { re: /\bsk-[A-Za-z0-9_-]{20,}/, what: 'an API key' },
  { re: /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/, what: 'a GitHub token' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, what: 'an AWS access key' },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/, what: 'a Slack token' },
  { re: /\bBearer\s+(?!\$\{)[A-Za-z0-9._~+/=-]{20,}/, what: 'a bearer token' },
];

type Json = unknown;
const isObject = (v: Json): v is Record<string, Json> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Every string in a config with its path; `events.httpHeaders` is skipped because the wrapper does not substitute there. */
export function* strings(value: Json, path: string): Generator<[string, string]> {
  if (typeof value === 'string') yield [path, value];
  else if (Array.isArray(value))
    for (let i = 0; i < value.length; i++) yield* strings(value[i], `${path}[${i}]`);
  else if (isObject(value))
    for (const [k, v] of Object.entries(value)) {
      if (path === 'config.events' && k === 'httpHeaders') continue;
      yield* strings(v, path ? `${path}.${k}` : k);
    }
}

/** The environment variables a config refers to with `${VAR}`. */
export function referencedVars(config: Json, base = 'config'): { name: string; path: string }[] {
  const out: { name: string; path: string }[] = [];
  for (const [path, s] of strings(config, base))
    for (const m of s.matchAll(VAR)) out.push({ name: m[1]!, path });
  return out;
}

const hasRef = (s: string): boolean => new RegExp(VAR.source).test(s);

/**
 * Credentials written into a config. A value is fine when it is (or contains) a `${VAR}` reference; a literal under a
 * key named like a credential, or anything shaped like one, is not. Values are never echoed back in the message.
 */
export function secretValues(config: Json, base: string): PackIssue[] {
  const issues: PackIssue[] = [];
  const seen = new Set<string>();
  const add = (path: string, why: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    issues.push(
      error(
        'secret_in_config',
        path,
        `${why}. Write a \${VAR} reference and bind the variable under \`secrets\`; a secret never goes in a pack.`,
      ),
    );
  };
  const walk = (v: Json, path: string, key?: string): void => {
    if (typeof v === 'string') {
      if (!v || hasRef(v)) return;
      if (key && SECRET_KEY.test(key)) return add(path, `"${key}" holds a literal value`);
      for (const s of SECRET_SHAPES)
        if (s.re.test(v)) return add(path, `This value looks like ${s.what}`);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, key));
    else if (isObject(v)) for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, k);
  };
  walk(config, base);
  return issues;
}

/** A part of an address whose value is a credential by its name: `?tavilyApiKey=…`, `&access_token=…`. */
const KEY_PARAM = /([?&][A-Za-z0-9_.-]*(?:key|token|secret|password)=)([^&#\s]{12,})/gi;

/** An address or a command as it may be shown: a key written in an address is left out. */
export const withoutKeys = (text: string): string =>
  text.replace(KEY_PARAM, (all, name: string, value: string) =>
    hasRef(value) ? all : `${name}[REDACTED]`,
  );

/**
 * Keys in the address of an MCP server. Written out, one is a secret in the pack. As a `${VAR}` it is filled in only by a
 * backend that does so in an address (`fillsAddresses`); the others send the text as it stands, and the tool refuses it in
 * the middle of a run. Said before that, with the way that works everywhere. Warnings, because a pack that is installed
 * with one goes on loading.
 */
export function addressIssues(
  config: Record<string, Json>,
  base: string,
  fillsAddresses: boolean,
): PackIssue[] {
  const mcp = config['mcp'];
  if (!isObject(mcp)) return [];
  const issues: PackIssue[] = [];
  for (const [name, server] of Object.entries(mcp)) {
    const url = isObject(server) ? server['url'] : undefined;
    if (typeof url !== 'string') continue;
    const path = `${base}.mcp.${name}.url`;
    const written = [...url.matchAll(KEY_PARAM)].find((m) => !hasRef(m[2]!));
    if (written)
      issues.push(
        warning(
          'secret_in_config',
          path,
          `The address has a key written in it ("${written[1]!.slice(1, -1)}"). Take it out and send the key as a header, \`Authorization: Bearer \${VAR}\`, with the variable bound under \`secrets\`; a secret never goes in a pack.`,
        ),
      );
    if (!fillsAddresses && hasRef(url))
      issues.push(
        warning(
          'variable_in_address',
          path,
          'What this agent runs on does not fill in a ${VAR} inside an address, so the tool would get the text and not the value. Send it as a header instead: `Authorization: Bearer ${VAR}`.',
        ),
      );
  }
  return issues;
}

/**
 * What happens when an agent calls a tool of one of its MCP servers: a person is asked, it is used without asking, or the
 * backend refuses it because nobody can be asked. Claude and Codex were tried with real agents (December 2026); the others
 * are as their wrappers document it.
 */
export function toolUse(
  config: Record<string, Json>,
  backend: { id: string; providerKey: string } | undefined,
  server: string,
): 'asks' | 'unasked' | 'refused' {
  const interactions = isObject(config['interactions']) ? config['interactions'] : {};
  const mode = interactions['mode'];
  if (mode === 'allow-all') return 'unasked';
  const section = backend ? config[backend.providerKey] : undefined;
  const own = isObject(section) ? section : {};
  if (backend?.id === 'a2a-claude') {
    const allowed = Array.isArray(own['allowedTools']) ? own['allowedTools'] : [];
    if (own['permissionMode'] === 'bypassPermissions') return 'unasked';
    if (
      allowed.some(
        (t) =>
          t === `mcp__${server}` || (typeof t === 'string' && t.startsWith(`mcp__${server}__`)),
      )
    )
      return 'unasked';
    const answers = interactions['autoAnswer'];
    return mode === 'ask' || (Array.isArray(answers) && answers.length > 0) ? 'asks' : 'refused';
  }
  if (backend?.id === 'a2a-codex') {
    // Codex runs with nobody to ask, so a tool that has to ask is refused.
    const mcp = config['mcp'];
    const entry = isObject(mcp) ? mcp[server] : undefined;
    const approve = isObject(entry) && entry['defaultToolsApprovalMode'] === 'approve';
    return approve ? 'unasked' : 'refused';
  }
  return mode === 'ask' ? 'asks' : 'unasked';
}

/** Tools an agent has and can never use. A warning: the rest of the pack works, and an installed one goes on loading. */
export function refusedTools(
  config: Record<string, Json>,
  base: string,
  backend: { id: string; providerKey: string; label: string } | undefined,
): PackIssue[] {
  const mcp = config['mcp'];
  if (!isObject(mcp) || !backend) return [];
  return Object.keys(mcp)
    .filter((name) => toolUse(config, backend, name) === 'refused')
    .map((name) =>
      warning(
        'tool_refused',
        `${base}.mcp.${name}`,
        backend.id === 'a2a-codex'
          ? `${backend.label} refuses every call to the tool ${name}: it would have to ask a person, and it cannot`
          : `${backend.label} refuses every call to the tool ${name}: it is not allowed beforehand, and the agent does not ask a person`,
      ),
    );
}

export interface SkillLike {
  id?: unknown;
  name?: unknown;
  description?: unknown;
}

/** The skills an agent card advertises that a caller could be given as tools. */
export function cardSkills(config: Record<string, Json>): SkillLike[] {
  const card = config['agentCard'];
  const skills = isObject(card) ? card['skills'] : undefined;
  return Array.isArray(skills) ? skills.filter(isObject) : [];
}

/** Rules about a config's own sections that do not depend on the backend. */
export function sectionIssues(config: Record<string, Json>, base: string): PackIssue[] {
  const issues: PackIssue[] = [];
  const card = config['agentCard'];
  if (!isObject(card))
    issues.push(
      error(
        'missing_agent_card',
        `${base}.agentCard`,
        'The config needs an agentCard with a name and a description',
      ),
    );
  else
    for (const f of ['name', 'description'])
      if (typeof card[f] !== 'string' || !String(card[f]).trim())
        issues.push(
          error('missing_agent_card', `${base}.agentCard.${f}`, `The agent card needs a ${f}`),
        );
  const mcp = config['mcp'];
  if (isObject(mcp) && 'a2a-subagents' in mcp)
    issues.push(
      error(
        'reserved_mcp_key',
        `${base}.mcp.a2a-subagents`,
        'This key is reserved for the sub-agent bridge; the wrapper rejects it. Krama writes the bridge itself.',
      ),
    );
  const events = config['events'];
  if (isObject(events) && Object.keys(events).length > 0)
    issues.push(
      warning(
        'events_overridden',
        `${base}.events`,
        "Krama sets this agent's event reporting itself; this section is ignored.",
      ),
    );
  if ('subAgents' in config)
    issues.push(
      warning(
        'sub_agents_replaced',
        `${base}.subAgents`,
        "The pack's own `subAgents` list decides who this agent can call; the ones written in its config are replaced.",
      ),
    );
  return issues;
}
