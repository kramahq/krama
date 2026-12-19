/**
 * The agent catalogue: the agent pool found by purpose. Against the real composition (embedded database) through the API:
 * what ships is listed and nothing is allowed by being listed, a question in plain words finds an agent and is told plainly
 * when nothing fits, only an administrator allows and blocks, every decision is on the control chain, and organisations
 * never see each other's decisions. Without the API: each reviewed agent, written into a pack for each backend, passes the
 * pack validator; an installed agent is written as a git source pinned to its commit; and an agent that is not listed or
 * not allowed is refused in words. Choosing an agent in the Studio over the API runs real git and is in the slow set.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry, validateOptions } from '@kramahq/agent-runtime';
import { applyChanges, blankPack, type BackendInfo } from '@kramahq/builder';
import {
  API_BASE_PATH,
  ROUTES,
  type AgentDefinition,
  type CatalogueAgent,
  type CatalogueAgentDetail,
  type OrgId,
  type Principal,
  type StudioChangeResult,
  type Tool,
} from '@kramahq/contract';
import { Git } from '@kramahq/git';
import { renderTool } from '@kramahq/engine';
import { loadPackText } from '@kramahq/pack';
import type { FastifyInstance } from 'fastify';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentCatalogueService,
  FileAgentCatalogueState,
  MemoryAgentCatalogueState,
  type HomeAgent,
  type PackAgentEntry,
} from '../src/agents/catalogue.js';
import { reviewedAgents } from '../src/agents/shipped.js';
import { DEFAULT_OFFICIAL_SOURCE, discoverPacks } from '../src/official-source.js';

const REVIEWED_AGENTS_REPO = DEFAULT_OFFICIAL_SOURCE.url;
const REVIEWED_AGENTS_SHA = DEFAULT_OFFICIAL_SOURCE.sha;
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
const ORG_A = 'org_agentsAaa' as OrgId;
const ORG_B = 'org_agentsBbb' as OrgId;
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
type Page = { items: CatalogueAgent[]; total?: number; note?: string };

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama agents '));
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

describe('the agent catalogue', () => {
  it('lists the reviewed agents, and allows nothing by listing it', async () => {
    const { items } = await ok<Page>('vic', 'GET', '/agent-catalogue');
    expect(items.map((a) => a.id).sort()).toEqual([
      'docs-researcher',
      'reviewer',
      'web-researcher',
      'writer',
    ]);
    expect(items.every((a) => a.origin === 'reviewed' && a.status === 'candidate')).toBe(true);
    // Each says what it is for, what it costs and what it can change, and what choosing it writes.
    for (const a of items) {
      expect(a.purpose.length).toBeGreaterThan(20);
      expect(a.riskNote.length).toBeGreaterThan(20);
      expect(a.cost.level).not.toBe('unknown');
      // What a pack is given is the pinned directory for its backend, and that is what is shown.
      expect(a.source).toEqual({
        kind: 'git',
        git: `${REVIEWED_AGENTS_REPO}@${REVIEWED_AGENTS_SHA}#agents/${a.id}`,
        perBackend: true,
      });
      expect(a.kind).toBe('independent');
      expect(a.backends).toContain('a2a-claude');
    }
  });

  it('finds an agent by the work described in plain words, best first', async () => {
    const found = await ok<Page>(
      'vic',
      'GET',
      `/agent-catalogue?q=${encodeURIComponent('something that reviews contracts')}`,
    );
    expect(found.items[0]!.id).toBe('reviewer');
    expect(found.items[0]!.match!.reasons.length).toBeGreaterThan(0);
    expect(found.note).toBeUndefined();
    const web = await ok<Page>(
      'vic',
      'GET',
      '/agent-catalogue?q=look%20things%20up%20on%20the%20web',
    );
    expect(web.items[0]!.id).toBe('web-researcher');
  });

  it('says plainly when nothing fits', async () => {
    const none = await ok<Page>('vic', 'GET', '/agent-catalogue?q=spreadsheet%20pivot%20tables');
    expect(none.items).toEqual([]);
    expect(none.note).toMatch(/No agent in the catalogue fits "spreadsheet pivot tables"/);
  });

  it('says what an agent needs and whether it can run here', async () => {
    const a = await ok<CatalogueAgentDetail>('vic', 'GET', '/agent-catalogue/web-researcher');
    // The tool it carries is the tool catalogue's, with that tool's own state: it is not allowed by the agent being listed.
    expect(a.tools).toEqual([
      {
        name: 'web-search',
        tool: 'web-search',
        label: 'Web search',
        risk: 'read',
        status: 'candidate',
      },
    ]);
    expect(a.secrets.map((s) => s.variable)).toEqual(['BRAVE_API_KEY']);
    expect(a.risk).toBe('read');
    const here = a.places.find((p) => p.kind === 'server')!;
    expect(['yes', 'no']).toContain(here.verdict);
    expect(here.reasons.length).toBeGreaterThan(0);
    expect(a.instructions).toMatch(/research questions on the web/);
    expect(a.usesTracked).toBe(false);
    // An agent with no tools needs only a backend, which this instance has.
    const plain = await ok<CatalogueAgentDetail>('vic', 'GET', '/agent-catalogue/reviewer');
    expect(plain.places.find((p) => p.kind === 'server')).toMatchObject({ verdict: 'yes' });
    expect((await call('vic', 'GET', '/agent-catalogue/no-such-agent')).status).toBe(404);
    expect((await call('vic', 'GET', '/agent-catalogue/review%2Fstrict')).status).toBe(404);
  });

  it('keeps allowing and blocking for an administrator, and pins what was allowed', async () => {
    for (const who of ['art', 'vic'] as const)
      expect(
        (await call(who, 'PATCH', '/agent-catalogue/reviewer', { status: 'allowed' })).status,
      ).toBe(403);
    const allowed = await ok<CatalogueAgent>('ann', 'PATCH', '/agent-catalogue/reviewer', {
      status: 'allowed',
    });
    expect(allowed).toMatchObject({ status: 'allowed', allowedBy: 'u_ann', version: '1.0.0' });
    const listed = await ok<Page>('vic', 'GET', '/agent-catalogue?status=allowed');
    expect(listed.items.map((a) => a.id)).toEqual(['reviewer']);
    const blocked = await ok<CatalogueAgent>('ann', 'PATCH', '/agent-catalogue/writer', {
      status: 'blocked',
    });
    expect(blocked.status).toBe('blocked');
  });

  it('keeps each organisation`s decisions to itself, and every decision on record', async () => {
    const theirs = await ok<Page>('bea', 'GET', '/agent-catalogue');
    expect(theirs.items.every((a) => a.status === 'candidate')).toBe(true);
    const audit = (
      await ok<{ items: { action: string; actor: { id: string }; subject?: { id: string } }[] }>(
        'ann',
        'GET',
        '/audit?action=agent&limit=200',
      )
    ).items.filter((e) => e.action.startsWith('agent.'));
    expect(audit.map((e) => `${e.action} ${e.subject?.id}`)).toEqual(
      expect.arrayContaining(['agent.allowed reviewer', 'agent.blocked writer']),
    );
    expect(audit.every((e) => e.actor.id === 'u_ann')).toBe(true);
    const other = (
      await ok<{ items: { action: string }[] }>('bea', 'GET', '/audit?action=agent')
    ).items.filter((e) => e.action.startsWith('agent.'));
    expect(other).toEqual([]);
  });

  it('has no route that calls an agent or passes its traffic: the catalogue is not a gateway', () => {
    const mine = ROUTES.filter((r) => r.path.startsWith('/agent-catalogue'));
    expect(mine.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /agent-catalogue',
      'GET /agent-catalogue/{id}',
      'PATCH /agent-catalogue/{id}',
    ]);
    // Only people allow: the one route that changes anything is an administrator's.
    expect(mine.filter((r) => r.method !== 'GET').every((r) => r.perm === 'admin')).toBe(true);
  });

  it('keeps the older capability match as it was', async () => {
    const r = await ok<{ candidates: unknown[] }>('vic', 'POST', '/agents/match', {
      capabilities: ['review'],
    });
    expect(Array.isArray(r.candidates)).toBe(true);
  });
});

// ---- Without the API: what choosing an agent writes ---------------------------------------------------------------------

const registry = BackendRegistry.withBuiltins();
const infos = registry.list() as unknown as BackendInfo[];
const env = {
  backends: registry,
  checkProviderConfig: (
    d: Parameters<typeof validateOptions>[0],
    section: Record<string, unknown>,
  ) => validateOptions(d, section).map((i) => ({ path: i.path, message: i.message })),
  // Bound by a person on the agent, by name; the validator is told they will be.
  providedVars: ['BRAVE_API_KEY'],
};
const actor = { type: 'user' as const, id: 'u_ann', name: 'Ann', role: 'admin' };

/** The reviewed agents as if they were not kept in git, so choosing one writes the whole agent. */
const unpinned = (): ReturnType<typeof reviewedAgents> =>
  reviewedAgents().map((a) => {
    const { pin: _pin, ...rest } = a;
    void _pin;
    return rest;
  });

const installed: AgentDefinition = {
  id: 'review/strict',
  role: 'review',
  variant: 'strict',
  name: 'Strict reviewer',
  description: 'Reviews legal contracts clause by clause. Flags what a lawyer must read.',
  backend: { wrapper: 'a2a-claude', model: 'claude-x', secrets: { DMS_TOKEN: 'dms-token' } },
  skills: [],
  mcpServers: ['docs', 'dms'],
  permissions: { tools: {} },
  memory: { enabled: false, scopes: [] },
  capabilities: ['contract-review', 'legal'],
  source: {
    type: 'git',
    url: 'https://github.com/acme/agents.git',
    ref: 'v1.2.0',
    path: 'workers/reviewer',
    sha: '0123456789abcdef0123456789abcdef01234567',
    digest: 'd1',
  },
  links: {},
};

function service(
  o: {
    shipped?: ReturnType<typeof reviewedAgents>;
    tools?: Tool[];
    agentTools?: { name: string; target: string }[];
    state?: MemoryAgentCatalogueState | FileAgentCatalogueState;
    audited?: { kind: string; detail: Record<string, unknown> }[];
    uses?: PackAgentEntry[];
    home?: HomeAgent[];
  } = {},
) {
  return new AgentCatalogueService({
    shipped: o.shipped ?? reviewedAgents(),
    state: o.state ?? new MemoryAgentCatalogueState(),
    installed: async () => [{ definition: installed, tools: o.agentTools ?? [] }],
    tools: async () => o.tools ?? [],
    backends: () => infos.map((b) => ({ id: b.id, label: b.label, allowed: true })),
    ...(o.home ? { home: async () => o.home! } : {}),
    uses: async () => [
      ...(o.uses ?? []),
      {
        where: 'studio',
        pack: 'contracts',
        agent: 'checker',
        source: 'github.com/acme/agents@0123456789abcdef0123456789abcdef01234567#workers/reviewer',
      },
      { where: 'studio', pack: 'contracts', agent: 'other', source: 'github.com/acme/agents@v1#x' },
      { where: 'installed', pack: 'notes', agent: 'lead' },
    ],
    audit: async (_org, kind, _actor, _subject, detail) => {
      o.audited?.push({ kind, detail });
    },
  });
}

describe('what choosing an agent writes into a pack', () => {
  it('writes each reviewed agent as a whole agent that the pack validator accepts, on every backend', async () => {
    const allowedTools = async (): Promise<Tool[]> =>
      (await krama.tools.list(ORG_A, {})).map((t) => ({ ...t, status: 'allowed' as const }));
    const tools = await allowedTools();
    const state = new MemoryAgentCatalogueState();
    const svc = service({
      tools,
      state,
      shipped: unpinned(),
    });
    for (const a of reviewedAgents()) await svc.update(ORG_A, a.id, actor, { status: 'allowed' });
    const catalogueAgent = await svc.writer(ORG_A);
    const lead = infos.find((b) => b.capabilities.canOrchestrate)!;
    let checked = 0;
    for (const b of infos) {
      for (const a of await svc.list(ORG_A)) {
        if (a.origin !== 'reviewed' || !a.backends.includes(b.id)) continue;
        const made = applyChanges(
          blankPack('team', 'A team.', lead),
          [
            {
              op: 'addAgent',
              id: 'helper',
              agent: { kind: 'catalogue', agent: a.id, backend: b.id },
              calledBy: [{ agent: 'lead' }],
            },
          ],
          {
            backends: infos,
            catalogueAgent,
            // The tool catalogue's own writer, as the Studio uses it.
            tool: (id, backend, name) =>
              renderTool(
                tools.find((x) => x.id === id)!,
                backend,
                'unattended',
                name,
              ),
          },
        );
        const loaded = await loadPackText(made.text, undefined, env);
        const errors = loaded.issues.filter((i) => i.severity === 'error');
        expect(errors, `${a.id} on ${b.id}: ${JSON.stringify(errors)}`).toEqual([]);
        expect(loaded.agents['helper']?.backend).toBe(b.id);
        const entry = (parse(made.text) as { agents: Record<string, { config: object }> }).agents[
          'helper'
        ]!;
        // The pack holds the whole agent: nothing in it points back at the catalogue.
        expect(JSON.stringify(entry)).not.toMatch(/catalogue/i);
        expect(Object.keys(entry.config)).toContain(b.providerKey);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(reviewedAgents().length * 3);
  });

  it('shows an installed agent from its card and its config, and writes it pinned to its commit', async () => {
    const tools = (await krama.tools.list(ORG_A, {})).filter((t) => t.id === 'library-docs');
    const svc = service({
      tools,
      agentTools: [{ name: 'docs', target: 'npx -y @upstash/context7-mcp@4.9.14' }],
    });
    const [found] = await svc.list(ORG_A, { q: 'review a legal contract' });
    expect(found).toMatchObject({
      id: 'review/strict',
      origin: 'installed',
      // The administrator who installed it reviewed and consented to it.
      status: 'allowed',
      purpose: 'Reviews legal contracts clause by clause.',
      backends: ['a2a-claude'],
      risk: 'read',
      source: {
        kind: 'git',
        git: 'https://github.com/acme/agents.git@0123456789abcdef0123456789abcdef01234567#workers/reviewer',
      },
    });
    expect(found!.tools).toEqual([
      {
        name: 'docs',
        tool: 'library-docs',
        label: 'Library documentation',
        risk: 'read',
        status: 'candidate',
      },
    ]);
    // A secret is a name, never a value or the reference it is bound to.
    expect(found!.secrets).toEqual([{ variable: 'DMS_TOKEN' }]);
    expect(JSON.stringify(found)).not.toContain('dms-token');
    expect((await svc.writer(ORG_A))('review/strict')).toEqual({
      kind: 'git',
      source:
        'https://github.com/acme/agents.git@0123456789abcdef0123456789abcdef01234567#workers/reviewer',
    });
    // Who uses it is told from each team's own git reference, whatever it is pinned to.
    const detail = await svc.get(ORG_A, 'review/strict', []);
    expect(detail.usesTracked).toBe(true);
    expect(detail.usedBy.map((u) => `${u.pack}/${u.agent}`)).toEqual(['contracts/checker']);
  });

  it('says it cannot tell what an agent can change when it carries a tool nobody described', async () => {
    const svc = service({ agentTools: [{ name: 'dms', target: 'https://dms.acme.example/mcp' }] });
    const a = await svc.get(ORG_A, 'review/strict', [
      { kind: 'server', label: 'This server', node: 24, os: 'linux', has: () => true },
    ]);
    expect(a.risk).toBe('unknown');
    expect(a.places[0]).toMatchObject({ verdict: 'unknown' });
    expect(a.places[0]!.reasons.join(' ')).toMatch(/dms/);
  });

  it('refuses an agent that is not listed, not allowed or blocked, in words a person can act on', async () => {
    const audited: { kind: string; detail: Record<string, unknown> }[] = [];
    const svc = service({ audited });
    const write = async (id: string) => (await svc.writer(ORG_A))(id);
    await expect(write('contract-wizard')).rejects.toThrow(
      /no agent contract-wizard in the catalogue/,
    );
    await expect(write('reviewer')).rejects.toThrow(/not allowed here yet/);
    await svc.update(ORG_A, 'review/strict', actor, { status: 'blocked' });
    await expect(write('review/strict')).rejects.toThrow(/Strict reviewer is blocked/);
    expect(audited).toEqual([
      {
        kind: 'agent.blocked',
        detail: expect.objectContaining({ origin: 'installed', secrets: ['DMS_TOKEN'] }),
      },
    ]);
  });

  it('keeps an organisation`s decisions in its own file beside its pool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'krama agent state '));
    try {
      const state = new FileAgentCatalogueState((org) => join(dir, org));
      const svc = service({ state });
      await svc.update(ORG_A, 'reviewer', actor, { status: 'allowed' });
      const again = service({ state: new FileAgentCatalogueState((org) => join(dir, org)) });
      const status = async (org: OrgId) =>
        (await again.list(org)).find((a) => a.id === 'reviewer')!.status;
      expect(await status(ORG_A)).toBe('allowed');
      expect(await status(ORG_B)).toBe('candidate');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('never put a secret`s value in an answer', () => {
    expect(said.join('\n')).not.toMatch(/"(token|password|secret|value)":\s*"[^"$]/i);
  });
});

describe.skipIf(!hasGit)('an agent on a team, in the Studio', () => {
  it.runIf(slow)(
    'is added by choosing it, whole, and one that is not listed or not allowed is refused',
    async () => {
      await ok('ann', 'PATCH', '/agent-catalogue/reviewer', { status: 'allowed' });
      await ok('art', 'POST', '/studio/packs', {
        name: 'contracts',
        description: 'Checks contracts.',
      });
      const made = await ok<StudioChangeResult>('art', 'POST', '/studio/packs/contracts/changes', {
        changes: [
          {
            op: 'addAgent',
            id: 'checker',
            agent: { kind: 'catalogue', agent: 'reviewer' },
            calledBy: [{ agent: 'lead' }],
          },
        ],
      });
      const agent = made.document.outline.agents.find((a) => a.id === 'checker')!;
      // Kept in git, so the team refers to a commit and not to a copy.
      expect(agent.kind).toBe('git');
      expect(JSON.stringify(agent)).toMatch(/krama-packs.*agents\/reviewer\/a2a-claude/);
      expect(made.document.issues.filter((i) => i.severity === 'error')).toEqual([]);

      for (const [id, words] of [
        ['web-researcher', /not allowed here yet/],
        ['contract-wizard', /no agent contract-wizard in the catalogue/],
      ] as const) {
        const refused = await call('art', 'POST', '/studio/packs/contracts/changes', {
          changes: [{ op: 'addAgent', id: 'extra', agent: { kind: 'catalogue', agent: id } }],
        });
        expect(refused.status).toBe(422);
        expect(JSON.stringify(refused.body)).toMatch(words);
      }
    },
    180_000,
  );
});

// ---- The reviewed agents as files in git --------------------------------------------------------------------------------

// ---- The two kinds: an agent with a place of its own, and an agent that is part of a pack --------------------------------

const HOME_URL = 'https://git.acme.example/acme/krama-home.git';
const HOME_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const homeAgent: HomeAgent = {
  repository: 'main',
  url: HOME_URL,
  dir: 'agents/fact-checker/a2a-claude',
  sha: HOME_SHA,
  name: 'Fact checker',
  backend: 'a2a-claude',
  description:
    'Checks every claim in a draft against its source. Says which ones it could not check.',
  purposes: ['fact check', 'verify'],
  model: 'claude-x',
  tools: [],
  secrets: [],
};
const inPacks: PackAgentEntry[] = [
  // Written inside a pack's own file.
  {
    where: 'studio',
    pack: 'newsroom',
    agent: 'editor',
    kind: 'own',
    role: 'Editor',
    description: 'Edits a draft for length and tone.',
    backend: 'a2a-claude',
    tools: [{ name: 'docs', target: 'npx -y @upstash/context7-mcp@4.9.14' }],
    secrets: ['STYLE_TOKEN'],
  },
  {
    where: 'installed',
    pack: 'legal',
    agent: 'lead',
    kind: 'own',
    role: 'Lead',
    description: 'Plans the review.',
    backend: 'a2a-codex',
  },
  // The same directory of a repository nobody installed, pinned by two packs at different commits.
  {
    where: 'studio',
    pack: 'newsroom',
    agent: 'translator',
    kind: 'git',
    source: 'github.com/other/agents@1111111111111111111111111111111111111111#workers/translator',
    role: 'Translator',
    description: 'Translates a text and keeps its layout.',
    backend: 'a2a-claude',
  },
  {
    where: 'installed',
    pack: 'legal',
    agent: 'translate',
    kind: 'git',
    source: 'https://github.com/Other/agents.git@v2#workers/translator',
  },
  // The agent kept in the git home, pinned by a pack at an older commit.
  {
    where: 'studio',
    pack: 'newsroom',
    agent: 'checker',
    kind: 'git',
    source: `${HOME_URL}@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb#agents/fact-checker/a2a-claude`,
  },
  // A reviewed agent by its pinned directory.
  {
    where: 'studio',
    pack: 'newsroom',
    agent: 'writer',
    kind: 'git',
    source: `${REVIEWED_AGENTS_REPO}@${REVIEWED_AGENTS_SHA}#agents/writer/a2a-claude`,
  },
  {
    where: 'installed',
    pack: 'legal',
    agent: 'counsel',
    kind: 'external',
    description: 'Outside counsel, asked for a second opinion.',
    secrets: ['COUNSEL_TOKEN'],
    external: {
      agentCardUrl: 'https://counsel.example/.well-known/agent-card.json',
      auth: 'bearer',
      tokenSecret: 'counsel-token',
    },
  },
];

describe('the two kinds of agent', () => {
  const both = () => service({ uses: inPacks, home: [homeAgent] });
  const byName = async (name: string) => (await both().list(ORG_A)).find((a) => a.name === name)!;

  it('lists every agent once, with its kind and where it comes from', async () => {
    const all = await both().list(ORG_A);
    expect(new Set(all.map((a) => a.id)).size).toBe(all.length);
    // The reviewed set, the installed agent, the one in the git home, and what only the packs know: two written inside
    // a pack, two directories in git (one named by two packs), one address.
    expect(all.map((a) => a.origin).sort()).toEqual(
      [
        ...reviewedAgents().map(() => 'reviewed'),
        'installed',
        'home',
        'pack',
        'pack',
        'pack',
        'pack',
        'pack',
      ].sort(),
    );
    const part = all.filter((a) => a.kind === 'part_of_pack');
    expect(part.map((a) => a.partOf)).toEqual([
      { where: 'studio', pack: 'newsroom', agent: 'editor' },
      { where: 'installed', pack: 'legal', agent: 'lead' },
    ]);
    for (const a of part) expect(a.source).toEqual({ kind: 'config' });
    expect(await both().list(ORG_A, { kind: 'part_of_pack' })).toHaveLength(2);
    expect((await both().list(ORG_A, { origin: 'home' })).map((a) => a.name)).toEqual([
      'Fact checker',
    ]);
    // Every id is one the API's routes accept.
    for (const a of all) expect(a.id).toMatch(/^[a-z][a-z0-9-]{0,62}(\/[a-z][a-z0-9-]{0,62})?$/);
  });

  it('describes an agent that is part of a pack from what its pack says, to be read', async () => {
    const editor = await byName('Editor');
    expect(editor).toMatchObject({
      kind: 'part_of_pack',
      origin: 'pack',
      purpose: 'Edits a draft for length and tone.',
      backends: ['a2a-claude'],
      secrets: [{ variable: 'STYLE_TOKEN' }],
    });
    expect(editor.tools.map((t) => t.name)).toEqual(['docs']);
    const detail = await both().get(ORG_A, editor.id, []);
    expect(detail.usedBy).toEqual([{ where: 'studio', pack: 'newsroom', agent: 'editor' }]);
  });

  it('never offers an agent that is part of a pack to another pack, and has nothing to allow for it', async () => {
    const svc = both();
    const editor = (await svc.list(ORG_A)).find((a) => a.name === 'Editor')!;
    const write = await svc.writer(ORG_A);
    expect(() => write(editor.id)).toThrow(
      /Editor is part of the pack newsroom and belongs to it only\. Make it independent/,
    );
    await expect(svc.update(ORG_A, editor.id, actor, { status: 'allowed' })).rejects.toThrow(
      /part of the pack newsroom/,
    );
    // Still refused: the refusal is about what it is, not about a decision.
    expect(() => write(editor.id)).toThrow(/belongs to it only/);
  });

  it('shows one agent for a directory in git that several packs name, with each pack and its pin', async () => {
    const translator = await byName('Translator');
    expect(translator).toMatchObject({
      kind: 'independent',
      origin: 'pack',
      // Nobody here looked at it yet.
      status: 'candidate',
      source: {
        kind: 'git',
        git: 'github.com/other/agents@1111111111111111111111111111111111111111#workers/translator',
      },
    });
    expect(translator.foundIn).toEqual([
      {
        where: 'studio',
        pack: 'newsroom',
        agent: 'translator',
        ref: '1111111111111111111111111111111111111111',
      },
      { where: 'installed', pack: 'legal', agent: 'translate', ref: 'v2' },
    ]);
    const svc = both();
    const write = async () => (await svc.writer(ORG_A))(translator.id);
    await expect(write()).rejects.toThrow(/not allowed here yet/);
    await svc.update(ORG_A, translator.id, actor, { status: 'allowed' });
    // By reference: the same commit the other pack names.
    expect(await write()).toEqual({
      kind: 'git',
      source: 'github.com/other/agents@1111111111111111111111111111111111111111#workers/translator',
    });
  });

  it('lists an agent of the git home as the organisation`s own, written by its newest commit', async () => {
    const svc = both();
    const checker = (await svc.list(ORG_A, { q: 'check the facts in a draft' }))[0]!;
    expect(checker).toMatchObject({
      name: 'Fact checker',
      origin: 'home',
      kind: 'independent',
      status: 'allowed',
      version: HOME_SHA,
      source: { kind: 'git', git: `${HOME_URL}@${HOME_SHA}#agents/fact-checker/a2a-claude` },
    });
    expect((await svc.writer(ORG_A))(checker.id)).toEqual({
      kind: 'git',
      source: `${HOME_URL}@${HOME_SHA}#agents/fact-checker/a2a-claude`,
    });
    // The pack that pins an older commit is told apart by its ref, and nothing changed it.
    expect((await svc.get(ORG_A, checker.id, [])).usedBy).toEqual([
      {
        where: 'studio',
        pack: 'newsroom',
        agent: 'checker',
        ref: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      },
    ]);
    await svc.update(ORG_A, checker.id, actor, { status: 'blocked' });
    await expect((async () => (await svc.writer(ORG_A))(checker.id))()).rejects.toThrow(
      /Fact checker is blocked/,
    );
  });

  it('says which teams name a reviewed agent`s pinned directory, and that the list may be incomplete', async () => {
    const detail = await both().get(ORG_A, 'writer', []);
    expect(detail.usedBy).toEqual([
      { where: 'studio', pack: 'newsroom', agent: 'writer', ref: REVIEWED_AGENTS_SHA },
    ]);
    expect(detail.usesTracked).toBe(false);
  });

  it('writes an agent someone else runs as its address and the name of its secret, never a token', async () => {
    const svc = both();
    const counsel = (await svc.list(ORG_A)).find((a) => a.source.kind === 'external')!;
    expect(counsel).toMatchObject({
      kind: 'independent',
      risk: 'unknown',
      source: {
        kind: 'external',
        agentCardUrl: 'https://counsel.example/.well-known/agent-card.json',
      },
    });
    expect((await svc.get(ORG_A, counsel.id, [])).places).toEqual([]);
    await svc.update(ORG_A, counsel.id, actor, { status: 'allowed' });
    const lead = infos.find((b) => b.capabilities.canOrchestrate)!;
    const made = applyChanges(
      blankPack('team', 'A team.', lead),
      [{ op: 'addAgent', id: 'counsel', agent: { kind: 'catalogue', agent: counsel.id } }],
      { backends: infos, catalogueAgent: await svc.writer(ORG_A) },
    );
    const entry = (parse(made.text) as { agents: Record<string, Record<string, unknown>> }).agents[
      'counsel'
    ]!;
    expect(entry['external']).toMatchObject({
      agentCardUrl: 'https://counsel.example/.well-known/agent-card.json',
      auth: { mode: 'bearer', token: '${COUNSEL_TOKEN}' },
    });
    expect(entry['secrets']).toEqual({ COUNSEL_TOKEN: 'counsel-token' });
    expect(entry['config']).toBeUndefined();
  });
});

/**
 * Each reviewed agent is kept in git, one directory for each backend, and a pack refers to it pinned to a commit. The files
 * are made from the definitions in code, so they cannot be edited by hand and drift: this renders them, and when
 * KRAMA_AGENTS_DIR names a checkout of the repository that holds them it checks they are what is rendered (or, with
 * KRAMA_AGENTS_WRITE=1, writes them there).
 */
describe('the reviewed agents kept in git', () => {
  it('are pinned to one commit, and a pack names that commit and the directory for its backend', async () => {
    const tools = (await krama.tools.list(ORG_A, {})).map((t) => ({
      ...t,
      status: 'allowed' as const,
    }));
    const svc = service({ tools });
    for (const a of reviewedAgents()) await svc.update(ORG_A, a.id, actor, { status: 'allowed' });
    const lead = infos.find((b) => b.capabilities.canOrchestrate)!;
    for (const a of reviewedAgents()) {
      expect(a.pin?.sha, `${a.id} is pinned to a commit`).toMatch(/^[0-9a-f]{40}$/);
      const made = applyChanges(
        blankPack('team', 'A team.', lead),
        [
          {
            op: 'addAgent',
            id: 'helper',
            agent: { kind: 'catalogue', agent: a.id, backend: 'a2a-codex' },
            calledBy: [{ agent: 'lead' }],
          },
        ],
        { backends: infos, catalogueAgent: await svc.writer(ORG_A) },
      );
      const entry = (parse(made.text) as { agents: Record<string, { git?: string }> }).agents[
        'helper'
      ]!;
      expect(entry.git).toBe(`${a.pin!.url}@${a.pin!.sha}#agents/${a.id}/a2a-codex`);
    }
  });

  const render = async (): Promise<Map<string, string>> => {
    const tools = (await krama.tools.list(ORG_A, {})).map((t) => ({
      ...t,
      status: 'allowed' as const,
    }));
    // Written whole, not as a reference to the files this makes.
    const svc = service({ tools, shipped: unpinned() });
    for (const a of reviewedAgents()) await svc.update(ORG_A, a.id, actor, { status: 'allowed' });
    const catalogueAgent = await svc.writer(ORG_A);
    const lead = infos.find((b) => b.capabilities.canOrchestrate)!;
    const out = new Map<string, string>();
    for (const b of infos) {
      for (const a of reviewedAgents()) {
        const made = applyChanges(
          blankPack('team', 'A team.', lead),
          [
            {
              op: 'addAgent',
              id: a.id,
              agent: { kind: 'catalogue', agent: a.id, backend: b.id },
              calledBy: [{ agent: 'lead' }],
            },
          ],
          {
            backends: infos,
            catalogueAgent,
            tool: (id, backend, name) =>
              renderTool(
                tools.find((x) => x.id === id)!,
                backend,
                'unattended',
                name,
              ),
          },
        );
        const entry = (parse(made.text) as { agents: Record<string, { config: object }> }).agents[
          a.id
        ]!;
        out.set(`${a.id}/${b.id}/config.json`, JSON.stringify(entry.config, null, 2) + '\n');
      }
    }
    return out;
  };

  it('are pinned to the official source, and follow it when a fork is the official source', () => {
    const fork = { url: 'https://git.acme.example/acme/krama-packs.git', sha: 'a'.repeat(40) };
    for (const a of reviewedAgents()) expect(a.pin?.url).toBe(DEFAULT_OFFICIAL_SOURCE.url);
    for (const a of reviewedAgents(fork))
      expect(a.pin).toEqual({ url: fork.url, sha: fork.sha, dir: `agents/${a.id}` });
  });

  // The drift check for CI: with KRAMA_AGENTS_DIR naming a checkout of the official source, the pinned commit is in it
  // and the packs found there are the ones the catalogue will list.
  it.skipIf(!process.env['KRAMA_AGENTS_DIR'] || !hasGit)(
    'names a commit the checkout has, holding the packs it lists',
    async () => {
      const dir = process.env['KRAMA_AGENTS_DIR']!;
      expect(
        () =>
          execFileSync('git', ['cat-file', '-e', `${REVIEWED_AGENTS_SHA}^{commit}`], {
            cwd: dir,
            stdio: 'ignore',
          }),
        `${REVIEWED_AGENTS_SHA} is not in ${dir}: fetch it, or move the pin to a commit that is`,
      ).not.toThrow();
      const packs = await discoverPacks(dir);
      expect(packs.length, `no krama-pack.yaml in a top-level directory of ${dir}`).toBeGreaterThan(
        0,
      );
      expect(packs).not.toContain('agents');
    },
  );

  it('renders every agent for every backend', async () => {
    const files = await render();
    expect(files.size).toBeGreaterThanOrEqual(reviewedAgents().length * 3);
    const dir = process.env['KRAMA_AGENTS_DIR'];
    if (!dir) return;
    for (const [path, text] of files) {
      const file = join(dir, 'agents', path);
      if (process.env['KRAMA_AGENTS_WRITE'] === '1') {
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, text);
      } else {
        expect(existsSync(file), `${path} is not in ${dir}`).toBe(true);
        expect(readFileSync(file, 'utf8'), path).toBe(text);
      }
    }
  });
});
