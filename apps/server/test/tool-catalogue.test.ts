/**
 * The tool catalogue through the API, against the real composition (embedded database): what ships is listed and nothing
 * is allowed by being listed, only an administrator adds, allows, blocks, changes and removes, an update that asks for
 * more is not used until it is allowed again, every one of those is on the control chain, organisations never see each
 * other's tools, and no answer carries a secret's value. The Studio flow (choosing a tool for an agent on two backends,
 * where it is used, what the Studio says when it is blocked) runs real git and is in the slow set.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  ROUTES,
  type OrgId,
  type Principal,
  type RenderedTool,
  type StudioChangeResult,
  type StudioDocument,
  type Tool,
  type ToolDetail,
} from '@kramahq/contract';
import { Git } from '@kramahq/git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
/** Flows over real `git` processes take seconds each on Windows: they run with KRAMA_SLOW_TESTS=1, as CI and releases do. */
const slow = process.env['KRAMA_SLOW_TESTS'] === '1';
const TOKEN = 'test-token-0123456789abcdef';
const ORG_A = 'org_toolsAaa' as OrgId;
const ORG_B = 'org_toolsBbb' as OrgId;
const person = (id: string, org: OrgId, role: 'author' | 'admin' | 'viewer'): Principal => ({
  id,
  name: id,
  memberships: [{ orgId: org, roles: [role] }],
  permissions: [],
});
const people = {
  ann: person('u_ann', ORG_A, 'admin'),
  art: person('u_art', ORG_A, 'author'),
  vic: person('u_vic', ORG_A, 'viewer'),
  bea: person('u_bea', ORG_B, 'admin'),
};
type Who = keyof typeof people;

let home: string;
let krama: Krama;
const apps = {} as Record<Who, FastifyInstance>;
/** Everything an answer said, to check afterwards that nothing secret is in it. */
const said: string[] = [];

const call = async <T>(who: Who, method: string, path: string, body?: unknown) => {
  const res = await apps[who].inject({
    method: method as 'GET',
    url: `${API_BASE_PATH}${path}`,
    headers: { authorization: `Bearer ${TOKEN}` },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  said.push(res.body);
  return {
    status: res.statusCode,
    body: (res.body && res.headers['content-type']?.toString().includes('json')
      ? JSON.parse(res.body)
      : res.body) as T,
  };
};
const ok = async <T>(who: Who, method: string, path: string, body?: unknown): Promise<T> => {
  const r = await call<T>(who, method, path, body);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.body).slice(0, 400)}`).toBeLessThan(300);
  return r.body;
};

const internal = {
  id: 'ticket-desk',
  name: 'Ticket desk',
  purpose: 'Read and answer support tickets.',
  source: {
    kind: 'server',
    url: 'https://tickets.acme.example/mcp',
    version: '2026-12-01',
    tokenVariable: 'TICKETS_TOKEN',
  },
  risk: 'write',
  riskNote: 'Can answer and close tickets.',
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama tools '));
  krama = await createKrama({
    home,
    packs: [],
    definitions: [],
    backends: BackendRegistry.withBuiltins(),
    engineVersion: '0.3.0',
    ...(hasGit ? { sources: { git: new Git({ isolated: true }) } } : {}),
    tickMs: 3_600_000,
    inProcessOrgs: [ORG_A, ORG_B],
  });
  await krama.orgs.add({ id: ORG_A, name: 'A', createdAt: '2026-12-16T00:00:00.000Z' });
  await krama.orgs.add({ id: ORG_B, name: 'B', createdAt: '2026-12-16T00:00:01.000Z' });
  const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
  for (const [name, principal] of Object.entries(people)) {
    apps[name as Who] = await buildApi({
      krama,
      config,
      validateResponses: true,
      autoStartRuns: false,
      principal,
    });
    await apps[name as Who].ready();
  }
}, 120_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

describe('the tool catalogue', () => {
  it('lists what ships with Krama, and allows nothing by listing it', async () => {
    const { items } = await ok<{ items: Tool[] }>('vic', 'GET', '/tools');
    const byId = new Map(items.map((t) => [t.id, t]));
    // Krama's own tool is there like the others, and is the only one in use without anyone's decision.
    expect(byId.get('krama')).toMatchObject({
      origin: 'krama',
      required: true,
      status: 'allowed',
      runs: 'server',
    });
    const others = items.filter((t) => t.origin !== 'krama');
    expect(others.length).toBeGreaterThanOrEqual(3);
    expect(others.every((t) => t.origin === 'reviewed' && t.status === 'candidate')).toBe(true);
    // Every package is pinned to an exact version: nothing is `latest`.
    for (const t of others)
      if (t.server.kind === 'stdio') expect(t.server.args.join(' ')).toMatch(/@\d+\.\d+\.\d+/);
    // Approval comes from the declared risk.
    expect(byId.get('web-search')).toMatchObject({ risk: 'read', approval: 'unattended' });
    expect(byId.get('browser')).toMatchObject({ risk: 'send', approval: 'ask' });
  });

  it('is searched by what a tool is for, and says plainly when nothing fits', async () => {
    const found = await ok<{ items: Tool[] }>('vic', 'GET', '/tools?q=search%20the%20web');
    expect(found.items.map((t) => t.id)).toContain('web-search');
    const none = await ok<{ items: Tool[]; total: number }>('vic', 'GET', '/tools?q=spreadsheet');
    expect(none).toMatchObject({ items: [], total: 0 });
  });

  it('says where a tool can run and what is missing where it cannot', async () => {
    const t = await ok<ToolDetail>('vic', 'GET', '/tools/web-search');
    const here = t.places.find((p) => p.kind === 'server')!;
    expect(['yes', 'no']).toContain(here.verdict);
    expect(here.reasons.length).toBeGreaterThan(0);
    expect(t.needs.secrets.map((s) => s.variable)).toEqual(['BRAVE_API_KEY']);
    expect(t.needs.hosts).toContain('api.search.brave.com');
    expect(t.usedBy).toEqual([]);
  });

  it('writes nothing for a tool nobody allowed, and keeps allowing for an administrator', async () => {
    const refused = await call('art', 'POST', '/tools/web-search/render', {
      backend: 'a2a-claude',
    });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toMatch(/not allowed here yet/);
    for (const who of ['art', 'vic'] as const) {
      expect((await call(who, 'PATCH', '/tools/web-search', { status: 'allowed' })).status).toBe(
        403,
      );
      expect((await call(who, 'POST', '/tools', internal)).status).toBe(403);
      expect((await call(who, 'DELETE', '/tools/web-search')).status).toBe(403);
    }
    const allowed = await ok<Tool>('ann', 'PATCH', '/tools/web-search', { status: 'allowed' });
    expect(allowed).toMatchObject({ status: 'allowed', allowedBy: 'u_ann', version: '2.2.0' });
    // What was pinned is what ships: read back from the database, it is not mistaken for an update.
    expect(allowed.update).toBeUndefined();
    expect((await ok<Tool>('vic', 'GET', '/tools/web-search')).update).toBeUndefined();
  });

  it('gives the same choice to Claude and to OpenCode, each in its own shape, with no block written', async () => {
    const claude = await ok<RenderedTool>('art', 'POST', '/tools/web-search/render', {
      backend: 'a2a-claude',
    });
    expect(claude.entry).toMatchObject({ type: 'stdio', command: 'npx' });
    expect(claude.secrets).toEqual(['BRAVE_API_KEY']);
    expect(claude.approval).toBe('unattended');
    const opencode = await ok<RenderedTool>('art', 'POST', '/tools/web-search/render', {
      backend: 'a2a-opencode',
    });
    expect(opencode.entry['type']).toBe('local');
    expect((opencode.entry['command'] as string[])[0]).toBe('npx');
    expect(opencode.entry['environment']).toEqual({ BRAVE_API_KEY: '${BRAVE_API_KEY}' });
    // For an agent on a Windows machine, npx is started through cmd.
    const windows = await ok<RenderedTool>('art', 'POST', '/tools/web-search/render', {
      backend: 'a2a-claude',
      os: 'windows',
    });
    expect(windows.entry).toMatchObject({ command: 'cmd' });
    expect((windows.entry['args'] as string[]).slice(0, 2)).toEqual(['/c', 'npx']);
    // A viewer does not get entries written, and an unknown backend is refused in words.
    expect(
      (await call('vic', 'POST', '/tools/web-search/render', { backend: 'a2a-claude' })).status,
    ).toBe(403);
    expect(
      (await call('art', 'POST', '/tools/web-search/render', { backend: 'a2a-none' })).status,
    ).toBe(422);
  });

  it('never hands out Krama`s own tool by hand, and never lets it be blocked or removed', async () => {
    expect(
      (await call('art', 'POST', '/tools/krama/render', { backend: 'a2a-claude' })).status,
    ).toBe(409);
    expect((await call('ann', 'PATCH', '/tools/krama', { status: 'blocked' })).status).toBe(409);
    expect((await call('ann', 'DELETE', '/tools/krama')).status).toBe(409);
    // A reviewed tool is blocked, not removed.
    expect((await call('ann', 'DELETE', '/tools/browser')).status).toBe(409);
  });

  it('takes a tool from outside as a candidate, pins it when allowed, and asks again when an update wants more', async () => {
    const made = await call<Tool>('ann', 'POST', '/tools', internal);
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      id: 'ticket-desk',
      origin: 'org',
      status: 'candidate',
      runs: 'remote',
      approval: 'ask',
      addedBy: 'u_ann',
    });
    // The host is read from the address, and the token is a variable: never a value.
    expect(made.body.needs.hosts).toEqual(['tickets.acme.example']);
    expect(made.body.needs.secrets.map((s) => s.variable)).toEqual(['TICKETS_TOKEN']);
    expect((await call('ann', 'POST', '/tools', internal)).status).toBe(409);

    await ok('ann', 'PATCH', '/tools/ticket-desk', { status: 'allowed' });
    // A changing tool asks, whatever the organisation sets: the stricter wins.
    const loosened = await ok<Tool>('ann', 'PATCH', '/tools/ticket-desk', {
      approval: 'unattended',
    });
    expect(loosened.approval).toBe('ask');

    // A newer description that reaches one more host: still allowed at what was pinned, and the update is shown.
    const { id: _id, ...rest } = internal;
    void _id;
    const updated = await ok<Tool>('ann', 'PATCH', '/tools/ticket-desk', {
      definition: {
        ...rest,
        source: { ...internal.source, version: '2027-01-15' },
        needs: { hosts: ['uploads.acme.example'] },
      },
    });
    expect(updated).toMatchObject({ status: 'allowed', version: '2026-12-01' });
    expect(updated.update).toEqual({
      version: '2027-01-15',
      newHosts: ['uploads.acme.example'],
      newSecrets: [],
      riskRaised: false,
    });
    const before = await ok<RenderedTool>('art', 'POST', '/tools/ticket-desk/render', {
      backend: 'a2a-codex',
    });
    expect(before.from.version).toBe('2026-12-01');
    expect(before.entry).toMatchObject({
      type: 'http',
      url: 'https://tickets.acme.example/mcp',
      headers: { Authorization: 'Bearer ${TICKETS_TOKEN}' },
      defaultToolsApprovalMode: 'prompt',
    });
    // Allowing again is what takes the update.
    const again = await ok<Tool>('ann', 'PATCH', '/tools/ticket-desk', { status: 'allowed' });
    expect(again.version).toBe('2027-01-15');
    expect(again.update).toBeUndefined();
    expect(again.needs.hosts).toContain('uploads.acme.example');
  });

  it('allows a tool in the step that adds it when the administrator says so, and records both', async () => {
    const desk = { ...internal, id: 'desk-now', name: 'Desk now', allow: true };
    // It is no way round the role: whoever may not add a tool may not add an allowed one.
    for (const who of ['vic', 'art'])
      expect((await call(who, 'POST', '/tools', desk)).status).toBe(403);
    const made = await call<Tool>('ann', 'POST', '/tools', desk);
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ status: 'allowed', allowedBy: 'u_ann', addedBy: 'u_ann' });
    // It still asks a person before each use: allowing says it may be given to an agent, not that it may act alone.
    expect(made.body.approval).toBe('ask');
    expect(made.body).not.toHaveProperty('allow');
    await ok<RenderedTool>('art', 'POST', '/tools/desk-now/render', { backend: 'a2a-codex' });

    // What was allowed is pinned as for any other: a change waits, and cannot allow itself.
    const { id: _id, ...rest } = desk;
    void _id;
    const changed = await ok<Tool>('ann', 'PATCH', '/tools/desk-now', {
      definition: { ...rest, source: { ...internal.source, version: '2027-02-01' } },
    });
    expect(changed).toMatchObject({ version: '2026-12-01', update: { version: '2027-02-01' } });
    expect((await call('ann', 'DELETE', '/tools/desk-now')).status).toBe(204);
  });

  it('refuses a version that is not exact and an address that holds a credential', async () => {
    const loose = await call('ann', 'POST', '/tools', {
      id: 'loose',
      name: 'Loose',
      purpose: 'Unpinned.',
      source: { kind: 'package', package: '@acme/thing', version: 'latest' },
      risk: 'read',
    });
    expect(loose.status).toBe(422);
    const leaky = await call('ann', 'POST', '/tools', {
      ...internal,
      id: 'leaky',
      source: { kind: 'server', url: 'https://user:hunter2pass@x.example/mcp', version: '1' },
    });
    expect(leaky.status).toBe(422);
    expect((await ok<{ items: Tool[] }>('ann', 'GET', '/tools?q=leaky')).items).toEqual([]);
  });

  it('keeps each organisation`s tools and decisions to itself', async () => {
    const b = await ok<{ items: Tool[] }>('bea', 'GET', '/tools');
    expect(b.items.map((t) => t.id)).not.toContain('ticket-desk');
    // What ships is shared; what the other organisation decided about it is not.
    expect(b.items.find((t) => t.id === 'web-search')?.status).toBe('candidate');
    expect((await call('bea', 'GET', '/tools/ticket-desk')).status).toBe(404);
    expect((await call('bea', 'PATCH', '/tools/ticket-desk', { status: 'blocked' })).status).toBe(
      404,
    );
    expect((await call('bea', 'DELETE', '/tools/ticket-desk')).status).toBe(404);
    expect(
      (await call('bea', 'POST', '/tools/ticket-desk/render', { backend: 'a2a-claude' })).status,
    ).toBe(404);
    // The same id is free in the other organisation, and stays its own.
    await ok('bea', 'POST', '/tools', { ...internal, name: 'Their desk' });
    expect((await ok<Tool>('ann', 'GET', '/tools/ticket-desk')).name).toBe('Ticket desk');
  });

  it('blocks, removes, and has every decision on record against the person', async () => {
    const blocked = await ok<Tool>('ann', 'PATCH', '/tools/ticket-desk', { status: 'blocked' });
    expect(blocked.status).toBe('blocked');
    const refused = await call('art', 'POST', '/tools/ticket-desk/render', {
      backend: 'a2a-claude',
    });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toMatch(/blocked/);
    expect((await call('ann', 'DELETE', '/tools/ticket-desk')).status).toBe(204);
    expect((await call('ann', 'GET', '/tools/ticket-desk')).status).toBe(404);

    const audit = (
      await ok<{ items: { action: string; actor: { id: string }; subject?: { id: string } }[] }>(
        'ann',
        'GET',
        '/audit?action=tool&limit=200',
      )
    ).items;
    expect(audit.map((e) => e.action)).toEqual(
      expect.arrayContaining([
        'tool.added',
        'tool.allowed',
        'tool.updated',
        'tool.blocked',
        'tool.removed',
      ]),
    );
    expect(audit.every((e) => e.actor.id === 'u_ann')).toBe(true);
    // The other organisation's record has only its own.
    const theirs = (
      await ok<{ items: { actor: { id: string } }[] }>('bea', 'GET', '/audit?action=tool')
    ).items;
    expect(theirs.every((e) => e.actor.id === 'u_bea')).toBe(true);
  });

  it('has no route that calls a tool or passes its traffic: the catalogue is not a gateway', () => {
    const tools = ROUTES.filter((r) => r.path.startsWith('/tools'));
    expect(tools.map((r) => r.operationId).sort()).toEqual([
      'addTool',
      'getTool',
      'listTools',
      'removeTool',
      'renderTool',
      'updateTool',
    ]);
    // Nothing an agent could hold changes the catalogue: every change is an administrator's.
    for (const r of tools.filter((r) => r.method !== 'GET' && r.operationId !== 'renderTool'))
      expect(r.perm).toBe('admin');
  });

  it('never put a secret`s value in an answer', () => {
    const all = said.join('\n');
    expect(all).not.toContain('hunter2pass');
    expect(all).not.toContain(TOKEN);
  });
});

describe.skipIf(!hasGit)('a tool on an agent, in the Studio', () => {
  it.runIf(slow)(
    'is added by choosing it, on two backends, shows where it is used, and is said when blocked',
    async () => {
      await ok('ann', 'PATCH', '/tools/library-docs', { status: 'allowed' });
      await ok('art', 'POST', '/studio/packs', {
        name: 'research',
        description: 'Looks things up.',
      });
      const change = (changes: unknown[]) =>
        ok<StudioChangeResult>('art', 'POST', '/studio/packs/research/changes', { changes });
      await change([
        { op: 'addAgent', id: 'reader', agent: { kind: 'new' }, calledBy: [{ agent: 'lead' }] },
        { op: 'addAgent', id: 'checker', agent: { kind: 'new' }, calledBy: [{ agent: 'lead' }] },
        { op: 'setBackend', agent: 'checker', backend: 'a2a-opencode' },
      ]);
      // The same choice for three agents; nobody writes a block.
      const made = await change([
        { op: 'useTool', agent: 'lead', tool: 'library-docs' },
        { op: 'useTool', agent: 'reader', tool: 'library-docs' },
        { op: 'useTool', agent: 'checker', tool: 'library-docs' },
      ]);
      const agents = (
        made.document.manifest as {
          agents: Record<string, { config: { mcp: Record<string, Record<string, unknown>> } }>;
        }
      ).agents;
      const backendOf = (id: string) =>
        made.document.outline.agents.find((a) => a.id === id)?.backend?.id;
      for (const id of ['lead', 'reader', 'checker']) {
        const entry = agents[id]!.config.mcp['library-docs']!;
        if (backendOf(id) === 'a2a-opencode')
          expect(entry).toEqual({
            type: 'local',
            command: ['npx', '-y', '@upstash/context7-mcp@4.9.14'],
          });
        else
          expect(entry).toMatchObject({
            type: 'stdio',
            command: 'npx',
            args: ['-y', '@upstash/context7-mcp@4.9.14'],
          });
      }
      expect(backendOf('checker')).toBe('a2a-opencode');

      // A tool that is not allowed, or does not exist, is refused in words and nothing is saved.
      const notAllowed = await call('art', 'POST', '/studio/packs/research/changes', {
        changes: [{ op: 'useTool', agent: 'lead', tool: 'browser' }],
      });
      expect(notAllowed.status).toBe(422);
      expect(JSON.stringify(notAllowed.body)).toMatch(/not allowed here yet/);
      const missing = await call('art', 'POST', '/studio/packs/research/changes', {
        changes: [{ op: 'useTool', agent: 'lead', tool: 'spreadsheet-magic' }],
      });
      expect(missing.status).toBe(422);
      expect(JSON.stringify(missing.body)).toMatch(/no tool spreadsheet-magic/);

      // Where it is used: told from the agents' own entries.
      const used = (await ok<ToolDetail>('ann', 'GET', '/tools/library-docs')).usedBy;
      expect(used.map((u) => `${u.pack}/${u.agent}`).sort()).toEqual([
        'research/checker',
        'research/lead',
        'research/reader',
      ]);
      expect(used.every((u) => u.where === 'studio' && u.version === '4.9.14')).toBe(true);

      // Blocked: the pack keeps its copy, and the Studio says what is now wrong, on each agent.
      await ok('ann', 'PATCH', '/tools/library-docs', { status: 'blocked' });
      const doc = await ok<StudioDocument>('art', 'GET', '/studio/packs/research/document');
      const blocked = doc.issues.filter((i) => i.code === 'tool_blocked');
      expect(blocked.map((i) => i.target?.agent).sort()).toEqual(['checker', 'lead', 'reader']);
      expect(blocked[0]).toMatchObject({ severity: 'error', target: { part: 'tools' } });
    },
    180_000,
  );
});
