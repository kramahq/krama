import type { RenderedTool, Tool, ToolDetail } from '@kramahq/contract';
import type { Handler } from './handlers.js';
import { ProblemError, notFound } from './problems.js';

/**
 * The tool catalogue with sample data, so the Tools pages work under `pnpm dev:ui`: Krama's own tool, two reviewed ones
 * (one allowed, one waiting), and whatever is added while the mock runs. Nothing is started, fetched or checked against a
 * package; "can it run here" is a fixed answer for this machine.
 */
const SEED: Tool[] = [
  {
    id: 'krama',
    name: 'Krama',
    purpose: 'Asks people, reads and writes the run’s files, and reports progress',
    description: 'Krama’s own tools. Every agent Krama starts has them.',
    purposes: ['krama', 'ask', 'files'],
    version: '1',
    runs: 'server',
    server: {
      kind: 'http',
      url: '${KRAMA_MCP_URL}/mcp',
      headers: { Authorization: 'Bearer ${KRAMA_MCP_TOKEN}' },
    },
    needs: { secrets: [], hosts: [], anyHost: false, runtime: {} },
    risk: 'write',
    origin: 'krama',
    status: 'allowed',
    approval: 'unattended',
    required: true,
  } as Tool,
  {
    id: 'web-search',
    name: 'Web search',
    purpose: 'Searches the web and reads the pages it finds',
    description: 'Looks up pages on the public web through a search service.',
    purposes: ['search', 'web'],
    version: '2.2.0',
    runs: 'agent',
    server: {
      kind: 'stdio',
      command: 'npx',
      args: ['-y', '@brave/brave-search-mcp-server@2.2.0', '--transport', 'stdio'],
      env: { BRAVE_API_KEY: '${BRAVE_API_KEY}' },
    },
    needs: {
      secrets: [
        { variable: 'BRAVE_API_KEY', description: 'A Brave Search API key', required: true },
      ],
      hosts: ['api.search.brave.com', 'registry.npmjs.org'],
      anyHost: false,
      runtime: { node: 20, binaries: ['npx'] },
    },
    risk: 'read',
    origin: 'reviewed',
    status: 'candidate',
    approval: 'unattended',
    required: false,
  } as Tool,
  {
    id: 'fetch',
    name: 'Fetch a page',
    purpose: 'Reads one web page the agent names and gives it back as text',
    description: 'Fetches an address and turns the page into text.',
    purposes: ['web', 'read'],
    version: '0.6.2',
    runs: 'agent',
    server: { kind: 'stdio', command: 'npx', args: ['-y', '@acme/fetch-mcp@0.6.2'] },
    needs: {
      secrets: [],
      hosts: ['registry.npmjs.org'],
      anyHost: true,
      runtime: { node: 20, binaries: ['npx'] },
    },
    risk: 'read',
    origin: 'reviewed',
    status: 'allowed',
    approval: 'unattended',
    required: false,
    allowedBy: 'u_priya',
    allowedAt: '2026-12-01T09:00:00.000Z',
  } as Tool,
];

const SHIMS = new Set(['npx', 'npm', 'pnpm', 'yarn', 'pnpx', 'bunx']);

/** The same shapes the server writes (`renderServer`), for the backends the web app offers. */
function render(t: Tool, backend: string, os?: string): RenderedTool {
  const s = t.server;
  let entry: Record<string, unknown>;
  if (s.kind === 'stdio') {
    const cmd =
      os === 'windows' && SHIMS.has(s.command)
        ? ['cmd', '/c', s.command, ...s.args]
        : [s.command, ...s.args];
    entry =
      backend === 'a2a-opencode'
        ? { type: 'local', command: cmd, ...(s.env ? { environment: s.env } : {}) }
        : {
            type: 'stdio',
            command: cmd[0],
            ...(cmd.length > 1 ? { args: cmd.slice(1) } : {}),
            ...(s.env ? { env: s.env } : {}),
          };
  } else
    entry = {
      type: backend === 'a2a-opencode' ? 'remote' : 'http',
      url: s.url,
      ...(s.headers ? { headers: s.headers } : {}),
    };
  if (backend === 'a2a-codex')
    entry['defaultToolsApprovalMode'] = t.approval === 'unattended' ? 'approve' : 'prompt';
  const vars = [...JSON.stringify(entry).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(
    (m) => m[1]!,
  );
  const krama = ['KRAMA_MCP_URL', 'KRAMA_MCP_TOKEN'];
  return {
    name: t.id,
    backend,
    entry,
    approval: t.approval,
    secrets: [...new Set(vars.filter((v) => !krama.includes(v)))],
    filledByKrama: [...new Set(vars.filter((v) => krama.includes(v)))],
    notes:
      t.approval === 'ask' && backend !== 'a2a-codex'
        ? [
            'This backend has no approval setting for one tool, so Krama cannot make it ask before each call.',
          ]
        : [],
    from: { tool: t.id, version: t.version },
  };
}

export function mockTools(): Record<string, Handler> {
  const tools: Tool[] = structuredClone(SEED);
  const find = (id: string): Tool => {
    const t = tools.find((x) => x.id === id);
    if (!t) throw notFound('tool', id);
    return t;
  };
  const detail = (t: Tool): ToolDetail => ({
    ...t,
    places: [
      {
        kind: 'server',
        label: 'This machine',
        verdict: t.runs === 'server' ? 'yes' : 'unknown',
        reasons:
          t.runs === 'server'
            ? []
            : ['The mock does not look at this machine. Check Node and npx.'],
      },
    ],
    usedBy: [],
  });
  return {
    listTools: (req) => {
      const q = String(req.query['q'] ?? '')
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const items = tools.filter(
        (t) =>
          (!req.query['status'] || t.status === req.query['status']) &&
          (!req.query['origin'] || t.origin === req.query['origin']) &&
          q.every((w) =>
            [t.name, t.purpose, ...t.purposes].some((x) => x.toLowerCase().includes(w)),
          ),
      );
      return { items, total: items.length };
    },
    getTool: (req) => detail(find(req.params['id']!)),
    addTool: (req, reply) => {
      const b = req.body as {
        id: string;
        name: string;
        purpose: string;
        description?: string;
        purposes?: string[];
        source:
          | { kind: 'package'; package: string; version: string; args?: string[] }
          | { kind: 'server'; url: string; version: string; transport?: 'http' | 'sse' };
        risk: Tool['risk'];
        allow?: boolean;
      };
      if (tools.some((t) => t.id === b.id))
        throw new ProblemError('conflict', 'Taken', `There is a tool ${b.id} already.`);
      const pkg = b.source.kind === 'package' ? b.source : undefined;
      const t = {
        id: b.id,
        name: b.name,
        purpose: b.purpose,
        description: b.description ?? '',
        purposes: b.purposes ?? [],
        version: b.source.version,
        runs: pkg ? 'agent' : 'remote',
        server: pkg
          ? {
              kind: 'stdio',
              command: 'npx',
              args: ['-y', `${pkg.package}@${pkg.version}`, ...(pkg.args ?? [])],
            }
          : {
              kind: 'http',
              url: (b.source as { url: string }).url,
              ...(b.source.kind === 'server' && b.source.transport
                ? { transport: b.source.transport }
                : {}),
            },
        needs: { secrets: [], hosts: [], anyHost: false, runtime: {} },
        risk: b.risk,
        origin: 'org',
        status: b.allow ? 'allowed' : 'candidate',
        approval: b.risk === 'read' ? 'unattended' : 'ask',
        required: false,
        addedBy: 'u_priya',
        ...(b.allow ? { allowedBy: 'u_priya', allowedAt: new Date().toISOString() } : {}),
        updatedAt: new Date().toISOString(),
      } as Tool;
      tools.push(t);
      reply.code(201);
      return t;
    },
    updateTool: (req) => {
      const t = find(req.params['id']!);
      const b = req.body as { status?: Tool['status']; approval?: Tool['approval'] };
      if (t.required && b.status && b.status !== 'allowed')
        throw new ProblemError('conflict', 'Required', `${t.name} is one of Krama's own tools.`);
      if (b.status) {
        t.status = b.status;
        if (b.status === 'allowed') {
          t.allowedBy = 'u_priya';
          t.allowedAt = new Date().toISOString();
        }
      }
      if (b.approval) t.approval = t.risk === 'read' ? b.approval : 'ask';
      t.updatedAt = new Date().toISOString();
      return t;
    },
    removeTool: (req, reply) => {
      const t = find(req.params['id']!);
      if (t.origin !== 'org')
        throw new ProblemError('conflict', 'Not yours', 'Only a tool this organisation added.');
      tools.splice(tools.indexOf(t), 1);
      reply.code(204);
      return undefined;
    },
    renderTool: (req) => {
      const t = find(req.params['id']!);
      const b = req.body as { backend: string; os?: string };
      if (t.required)
        throw new ProblemError('conflict', 'Required', `${t.name} is given by Krama itself.`);
      if (t.status !== 'allowed')
        throw new ProblemError('conflict', 'Not allowed', `${t.name} is not allowed here yet.`);
      return render(t, b.backend, b.os);
    },
  };
}
