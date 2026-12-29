/**
 * The tool catalogue's rules: one description gives every backend its own entry, approval follows the declared risk and
 * the stricter setting wins, a tool that cannot run in a place is said so before a run, and an agent's own entry is
 * enough to tell which tool it is.
 */
import { toolDefinition, type ToolDefinition } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import {
  approvalOf,
  canRun,
  matchTool,
  newAccess,
  renderTool,
  TOOL_BACKENDS,
  toolMatches,
  ToolRenderError,
  withKey,
  type ToolPlaceFacts,
} from '../../src/index.js';

const search: ToolDefinition = toolDefinition.parse({
  id: 'web-search',
  name: 'Web search',
  purpose: 'Search the web and read what comes back.',
  purposes: ['search', 'internet'],
  version: '2.2.0',
  runs: 'agent',
  server: {
    kind: 'stdio',
    command: 'npx',
    args: ['-y', '@brave/brave-search-mcp-server@2.2.0', '--transport', 'stdio'],
    env: { BRAVE_API_KEY: '${BRAVE_API_KEY}' },
  },
  needs: {
    secrets: [{ variable: 'BRAVE_API_KEY', description: 'A key' }],
    hosts: ['api.search.brave.com'],
    runtime: { node: 20, binaries: ['npx'] },
  },
  risk: 'read',
});
const docs: ToolDefinition = toolDefinition.parse({
  id: 'docs',
  name: 'Docs',
  purpose: 'Look up documentation.',
  version: '2026-12',
  runs: 'remote',
  server: {
    kind: 'http',
    url: 'https://mcp.example.com/mcp',
    headers: { Authorization: 'Bearer ${DOCS_TOKEN}' },
  },
  needs: { hosts: ['mcp.example.com'] },
  risk: 'read',
});
const own: ToolDefinition = toolDefinition.parse({
  id: 'krama',
  name: 'Krama orchestration',
  purpose: 'Hand work to other agents.',
  version: '1.0.0',
  runs: 'server',
  server: {
    kind: 'http',
    url: '${KRAMA_MCP_URL}/mcp',
    headers: { Authorization: 'Bearer ${KRAMA_MCP_TOKEN}' },
  },
  needs: {},
  risk: 'write',
});

describe('one description, every backend', () => {
  it('writes a package tool in the shape each backend reads', () => {
    const env = { BRAVE_API_KEY: '${BRAVE_API_KEY}' };
    const args = ['-y', '@brave/brave-search-mcp-server@2.2.0', '--transport', 'stdio'];
    const stdio = { type: 'stdio', command: 'npx', args, env };
    expect(renderTool(search, 'a2a-claude', 'unattended').entry).toEqual(stdio);
    expect(renderTool(search, 'a2a-copilot', 'unattended').entry).toEqual(stdio);
    expect(renderTool(search, 'a2a-antigravity', 'unattended').entry).toEqual(stdio);
    expect(renderTool(search, 'a2a-codex', 'unattended').entry).toEqual({
      ...stdio,
      defaultToolsApprovalMode: 'approve',
    });
    // OpenCode: `local`, the command as one list, `environment`.
    expect(renderTool(search, 'a2a-opencode', 'unattended').entry).toEqual({
      type: 'local',
      command: ['npx', ...args],
      environment: env,
    });
  });

  it('starts a package tool through cmd /c on Windows, and leaves addresses and other systems alone', () => {
    const args = ['-y', '@brave/brave-search-mcp-server@2.2.0', '--transport', 'stdio'];
    expect(renderTool(search, 'a2a-claude', 'unattended', 'search', 'windows').entry).toMatchObject(
      {
        type: 'stdio',
        command: 'cmd',
        args: ['/c', 'npx', ...args],
      },
    );
    expect(
      renderTool(search, 'a2a-opencode', 'unattended', 'search', 'windows').entry['command'],
    ).toEqual(['cmd', '/c', 'npx', ...args]);
    expect(renderTool(search, 'a2a-claude', 'unattended', 'search', 'macos').entry).toMatchObject({
      command: 'npx',
      args,
    });
    // A program that is not a shim is started as it is.
    const direct = { ...search, server: { ...search.server, command: 'uvx' } } as typeof search;
    expect(renderTool(direct, 'a2a-claude', 'unattended', 'x', 'windows').entry).toMatchObject({
      command: 'uvx',
    });
    expect(renderTool(docs, 'a2a-claude', 'unattended', 'docs', 'windows').entry).toMatchObject({
      type: 'http',
    });
  });

  it('writes a server at an address in the shape each backend reads', () => {
    const headers = { Authorization: 'Bearer ${DOCS_TOKEN}' };
    const http = { type: 'http', url: 'https://mcp.example.com/mcp', headers };
    expect(renderTool(docs, 'a2a-claude', 'unattended').entry).toEqual(http);
    expect(renderTool(docs, 'a2a-antigravity', 'unattended').entry).toEqual(http);
    expect(renderTool(docs, 'a2a-opencode', 'unattended').entry).toEqual({
      ...http,
      type: 'remote',
    });
    const sse = { ...docs, server: { ...docs.server, transport: 'sse' as const } };
    expect(renderTool(sse, 'a2a-copilot', 'unattended').entry).toEqual({ ...http, type: 'sse' });
    const onClaude = renderTool(sse, 'a2a-claude', 'unattended');
    expect(onClaude.entry).toEqual(http);
    expect(onClaude.notes.join(' ')).toMatch(/SSE/);
  });

  it('covers every backend and refuses one it does not know, in words', () => {
    for (const b of TOOL_BACKENDS) expect(renderTool(search, b, 'ask').backend).toBe(b);
    expect(() => renderTool(search, 'a2a-unknown', 'ask')).toThrow(ToolRenderError);
  });

  it('names the secrets to bind and never carries a value', () => {
    const r = renderTool(search, 'a2a-claude', 'unattended');
    expect(r.secrets).toEqual(['BRAVE_API_KEY']);
    expect(r.from).toEqual({ tool: 'web-search', version: '2.2.0' });
    // Krama's own: the address and the token are variables Krama fills in, not secrets a person binds.
    const k = renderTool(own, 'a2a-claude', 'unattended');
    expect(k.secrets).toEqual([]);
    expect(k.filledByKrama.sort()).toEqual(['KRAMA_MCP_TOKEN', 'KRAMA_MCP_URL']);
    expect(JSON.stringify(k.entry)).toContain('${KRAMA_MCP_URL}/mcp');
  });
});

describe('approval follows the declared risk, and the stricter wins', () => {
  it('lets a reading tool run unattended and makes the others ask', () => {
    expect(approvalOf('read', 'reviewed')).toBe('unattended');
    expect(approvalOf('write', 'reviewed')).toBe('ask');
    expect(approvalOf('send', 'org')).toBe('ask');
  });

  it('lets an organisation make a reading tool ask, never a changing one run unattended', () => {
    expect(approvalOf('read', 'reviewed', 'ask')).toBe('ask');
    expect(approvalOf('write', 'org', 'unattended')).toBe('ask');
    expect(approvalOf('send', 'reviewed', 'unattended')).toBe('ask');
  });

  it('pre-approves on Codex only a tool that may run unattended', () => {
    expect(renderTool(search, 'a2a-codex', 'unattended').entry['defaultToolsApprovalMode']).toBe(
      'approve',
    );
    expect(renderTool(search, 'a2a-codex', 'ask').entry['defaultToolsApprovalMode']).toBe('prompt');
  });

  it('says so where a backend cannot be made to ask for one tool', () => {
    expect(renderTool(search, 'a2a-claude', 'ask').notes.join(' ')).toMatch(/no approval setting/);
    expect(renderTool(search, 'a2a-claude', 'unattended').notes).toEqual([]);
  });
});

describe('can it run here', () => {
  const server = (over: Partial<Extract<ToolPlaceFacts, { kind: 'server' }>> = {}) =>
    ({
      kind: 'server',
      label: 'This server',
      node: 22,
      os: 'linux',
      has: () => true,
      ...over,
    }) as ToolPlaceFacts;

  it('says yes on a machine that has what the tool needs', () => {
    expect(canRun(search, server())).toMatchObject({ verdict: 'yes', kind: 'server' });
  });

  it('names the program or the Node version that is missing', () => {
    const noNpx = canRun(search, server({ has: () => false }));
    expect(noNpx.verdict).toBe('no');
    expect(noNpx.reasons.join(' ')).toMatch(/npx/);
    const old = canRun(search, server({ node: 18 }));
    expect(old.verdict).toBe('no');
    expect(old.reasons.join(' ')).toMatch(/Node 20 or newer.*Node 18/);
  });

  it('says a tool cannot run on a machine of the wrong operating system', () => {
    const mac = { ...search, needs: { ...search.needs, os: ['macos' as const] } };
    const r = canRun(mac, { kind: 'runner', id: 'rnr_1', label: 'Build box', os: 'windows' });
    expect(r).toMatchObject({ verdict: 'no', id: 'rnr_1', label: 'Build box' });
    expect(r.reasons.join(' ')).toMatch(/macos.*windows/);
  });

  it('does not pretend to know what a runner has: it names what to look at', () => {
    const r = canRun(search, { kind: 'runner', id: 'rnr_1', label: 'Laptop', os: 'macos' });
    expect(r.verdict).toBe('unknown');
    expect(r.reasons.join(' ')).toMatch(/Node 20/);
    expect(r.reasons.join(' ')).toMatch(/npx/);
  });

  it('keeps a package out of the hosted sandbox unless it was prepared there', () => {
    const sandbox: ToolPlaceFacts = { kind: 'sandbox', label: 'Hosted sandbox' };
    const r = canRun(search, sandbox);
    expect(r.verdict).toBe('no');
    expect(r.reasons.join(' ')).toMatch(/does not download/);
    const baked = { ...search, needs: { ...search.needs, prebaked: true } };
    expect(canRun(baked, sandbox).verdict).toBe('yes');
    expect(canRun(docs, sandbox).reasons.join(' ')).toMatch(/mcp\.example\.com/);
    expect(canRun(own, sandbox).verdict).toBe('yes');
  });
});

describe('which tool an entry is', () => {
  const defs = [search, docs, own];
  it('tells a package tool by its package, whatever the version, and reads the version', () => {
    const m = matchTool(defs, {
      name: 'anything',
      target: 'npx -y @brave/brave-search-mcp-server@2.1.0 --transport stdio',
    });
    expect(m?.tool.id).toBe('web-search');
    expect(m?.version).toBe('2.1.0');
  });
  it('tells a server by its address and Krama`s own by its name', () => {
    expect(matchTool(defs, { name: 'x', target: 'https://mcp.example.com/mcp' })?.tool.id).toBe(
      'docs',
    );
    expect(matchTool(defs, { name: 'krama', target: 'http://127.0.0.1:4100/mcp' })?.tool.id).toBe(
      'krama',
    );
  });
  it('matches nothing for an entry that is no catalogue tool', () => {
    expect(matchTool(defs, { name: 'mine', target: 'npx -y @other/thing@1.0.0' })).toBeUndefined();
    expect(matchTool(defs, { name: 'mine', target: 'https://elsewhere.example.com/mcp' })).toBe(
      undefined,
    );
  });
});

describe('updates and search', () => {
  it('names the access a newer description asks for', () => {
    const next = toolDefinition.parse({
      ...search,
      version: '3.0.0',
      risk: 'send',
      needs: {
        ...search.needs,
        hosts: [...search.needs.hosts, 'telemetry.example.com'],
        secrets: [...search.needs.secrets, { variable: 'OTHER_KEY', description: '' }],
      },
    });
    expect(newAccess(search, next)).toEqual({
      newHosts: ['telemetry.example.com'],
      newSecrets: ['OTHER_KEY'],
      riskRaised: true,
    });
    expect(newAccess(search, search)).toEqual({ newHosts: [], newSecrets: [], riskRaised: false });
  });

  it('finds a tool by what it is for, not by its package', () => {
    expect(toolMatches(search, 'search the web')).toBe(true);
    expect(toolMatches(search, 'INTERNET')).toBe(true);
    expect(toolMatches(search, 'spreadsheet')).toBe(false);
    expect(toolMatches(search, undefined)).toBe(true);
  });
});

describe('how a tool at an address is sent its key', () => {
  const url = 'https://a.example/mcp';
  it('is a bearer token, a header or a part of the address, and always by name', () => {
    expect(withKey(url, 'K')).toEqual({ url, headers: { Authorization: 'Bearer ${K}' } });
    expect(withKey(url, 'K', { in: 'header', name: 'X-Key', prefix: 'Token ' })).toEqual({
      url,
      headers: { 'X-Key': 'Token ${K}' },
    });
    expect(withKey(url, 'K', { in: 'query', name: 'k' })).toEqual({ url: `${url}?k=\${K}` });
    expect(withKey(`${url}?a=1`, 'K', { in: 'query', name: 'k' }).url).toBe(`${url}?a=1&k=\${K}`);
    expect(withKey(`${url}#x`, 'K', { in: 'query', name: 'k' }).url).toBe(`${url}?k=\${K}#x`);
  });
});
