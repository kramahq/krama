/**
 * Making an agent independent, and keeping what is made in the git home, through the API against the real composition
 * and real git (the slow set; the remote is a bare repository on this machine). An agent written in a pack is given a
 * directory of its own in the organisation's shared repository and the pack then names that commit; a second pack uses
 * the same agent by naming the same commit, and nothing is copied; a pack made here is kept there too; the push is a
 * step with a state, and when it fails the commit is kept, everything still works from it, and the push can be tried
 * again. What cannot be done is refused in words, without git: with no git home, and as a preview.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  type CatalogueAgent,
  type CatalogueAgentDetail,
  type GitHome,
  type GitHomeRepository,
  type OrgId,
  type Principal,
  type StudioChange,
  type StudioChangeResult,
  type StudioDocument,
  type StudioPack,
  type StudioPublishResult,
} from '@kramahq/contract';
import { Git } from '@kramahq/git';
import type { FastifyInstance } from 'fastify';
import { parse } from 'yaml';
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
const ORG_A = 'org_keepAaaa' as OrgId;
const ORG_B = 'org_keepBbbb' as OrgId;
const person = (
  id: string,
  org: OrgId,
  role: 'author' | 'operator' | 'admin' | 'viewer',
): Principal => ({
  id,
  name: id,
  memberships: [{ orgId: org, roles: [role] }],
  permissions: [],
});
const people = {
  ann: person('u_ann', ORG_A, 'admin'),
  art: person('u_art', ORG_A, 'author'),
  bea: person('u_bea', ORG_B, 'admin'),
};
type Who = keyof typeof people;

const git = new Git({ isolated: true });
let home: string;
let remotePath: string;
let remoteUrl: string;
let krama: Krama;
const apps = {} as Record<Who, FastifyInstance>;

const call = async <T>(who: Who, method: string, path: string, body?: unknown) => {
  const res = await apps[who].inject({
    method: method as 'GET',
    url: `${API_BASE_PATH}${path}`,
    headers: { authorization: `Bearer ${TOKEN}` },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  return {
    status: res.statusCode,
    body: (res.body && res.headers['content-type']?.toString().includes('json')
      ? JSON.parse(res.body)
      : res.body) as T,
  };
};
const ok = async <T>(who: Who, method: string, path: string, body?: unknown): Promise<T> => {
  const r = await call<T>(who, method, path, body);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.body).slice(0, 600)}`).toBeLessThan(300);
  return r.body;
};
const change = (who: Who, name: string, changes: StudioChange[], extra: object = {}) =>
  ok<StudioChangeResult>(who, 'POST', `/studio/packs/${name}/changes`, { changes, ...extra });
const entries = (doc: StudioDocument) =>
  (parse(doc.text) as { agents: Record<string, Record<string, unknown>> }).agents;
const errors = (doc: StudioDocument) => doc.issues.filter((i) => i.severity === 'error');
const remoteFiles = async (): Promise<string[]> =>
  (await git.text(['ls-tree', '-r', '--name-only', 'main'], { cwd: remotePath }).catch(() => ''))
    .split('\n')
    .filter(Boolean);
const remoteHas = (sha: string): Promise<boolean> =>
  git.ok(['merge-base', '--is-ancestor', sha, 'main'], { cwd: remotePath }).catch(() => false);

beforeAll(async () => {
  if (!hasGit) return;
  home = mkdtempSync(join(tmpdir(), 'krama keep '));
  remotePath = join(home, 'remote.git');
  mkdirSync(remotePath, { recursive: true });
  await git.run(['init', '-q', '--bare', '-b', 'main', remotePath]);
  remoteUrl = pathToFileURL(remotePath).href;
  krama = await createKrama({
    home,
    packs: [],
    definitions: [],
    backends: BackendRegistry.withBuiltins(),
    engineVersion: '0.3.0',
    sources: { git, allowLocalHome: true },
    tickMs: 3_600_000,
    inProcessOrgs: [ORG_A, ORG_B],
  });
  await krama.orgs.add({ id: ORG_A, name: 'A', createdAt: '2026-12-18T00:00:00.000Z' });
  await krama.orgs.add({ id: ORG_B, name: 'B', createdAt: '2026-12-18T00:00:01.000Z' });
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

describe.skipIf(!hasGit || !slow)('making an agent independent', () => {
  it('is refused in words where there is no git home, and as a preview', async () => {
    await ok('bea', 'POST', '/studio/packs', { name: 'alone', description: 'No home.' });
    const none = await call<{ detail?: string }>('bea', 'POST', '/studio/packs/alone/changes', {
      changes: [{ op: 'makeIndependent', agent: 'lead' }],
    });
    expect(none.status).toBe(409);
    expect(JSON.stringify(none.body)).toMatch(/no git home.*An administrator names a repository/);
    // A pack made where there is no git home is kept where it always was, and says nothing of one.
    expect((await ok<StudioPack>('bea', 'GET', '/studio/packs/alone')).home).toBeUndefined();
    expect(
      (
        await call('bea', 'POST', '/studio/packs', {
          name: 'wants-home',
          description: 'x',
          repository: 'main',
        })
      ).status,
    ).toBe(409);
  }, 120_000);

  it('keeps a pack made here in the git home, and gives an agent a directory of its own there', async () => {
    await ok('ann', 'PUT', '/git-home/repositories/main', { url: remoteUrl });
    // A new pack is kept in the default repository: a commit by the person, then the push, both said.
    const made = await ok<StudioPack>('art', 'POST', '/studio/packs', {
      name: 'newsroom',
      description: 'Writes the news.',
    });
    expect(made.home).toMatchObject({
      repository: 'main',
      dir: 'packs/newsroom',
      push: { state: 'pushed', ahead: 0 },
    });
    expect(await remoteFiles()).toEqual(['packs/newsroom/krama-pack.yaml']);

    const preview = await call('art', 'POST', '/studio/packs/newsroom/changes', {
      changes: [{ op: 'makeIndependent', agent: 'lead' }],
      preview: true,
    });
    expect(preview.status).toBe(422);
    expect(JSON.stringify(preview.body)).toMatch(/cannot be previewed/);

    // A new agent, with a skill of its own, made independent in the same step ("creating a new agent offers the same").
    const result = await change('art', 'newsroom', [
      {
        op: 'addAgent',
        id: 'checker',
        agent: { kind: 'new', role: 'Fact checker', description: 'Checks every claim.' },
        calledBy: [{ agent: 'lead' }],
      },
      {
        op: 'addSkill',
        agent: 'checker',
        name: 'sources',
        description: 'How to cite a source.',
        body: 'Always give the address of the page.',
      },
      { op: 'makeIndependent', agent: 'checker', name: 'fact-checker' },
    ]);
    expect(result.home).toHaveLength(1);
    const kept = result.home![0]!;
    expect(kept).toMatchObject({
      repository: 'main',
      url: remoteUrl,
      committed: true,
      push: { state: 'pushed', ahead: 0 },
    });
    expect(kept.dir).toMatch(/^agents\/fact-checker\/a2a-[a-z]+$/);
    expect(await remoteHas(kept.sha)).toBe(true);
    // The directory is whole: the config and the skill it reads, and nothing of the pack's other agents.
    expect((await remoteFiles()).filter((f) => f.startsWith('agents/'))).toEqual([
      `${kept.dir}/config.json`,
      `${kept.dir}/skills/sources/SKILL.md`,
    ]);
    // The pack names the commit. What is the pack's own about the agent stays in the pack.
    const entry = entries(result.document)['checker']!;
    expect(entry['git']).toBe(`${remoteUrl}@${kept.sha}#${kept.dir}`);
    expect(entry['config']).toBeUndefined();
    expect(entry['role']).toBe('Fact checker');
    expect(errors(result.document)).toEqual([]);
    const outline = result.document.outline.agents.find((a) => a.id === 'checker')!;
    expect(outline.kind).toBe('git');
    // Read back from the commit: the skill is found where the config now says it is.
    expect(outline.skills).toEqual([{ path: './skills/sources', name: 'sources' }]);
    // Twice is refused in words: it already has a place of its own.
    const twice = await call('art', 'POST', '/studio/packs/newsroom/changes', {
      changes: [{ op: 'makeIndependent', agent: 'checker' }],
    });
    expect(twice.status).toBe(422);
    expect(JSON.stringify(twice.body)).toMatch(/already independent/);
  }, 240_000);

  it('lists both kinds in the catalogue, and lets another pack use the independent one by the same commit', async () => {
    const all = (await ok<{ items: CatalogueAgent[] }>('art', 'GET', '/agent-catalogue?limit=200'))
      .items;
    const checker = all.find((a) => a.origin === 'home')!;
    expect(checker).toMatchObject({
      kind: 'independent',
      status: 'allowed',
      name: 'checker',
      source: { kind: 'git' },
    });
    const lead = all.find((a) => a.partOf?.pack === 'newsroom' && a.partOf.agent === 'lead')!;
    expect(lead).toMatchObject({
      kind: 'part_of_pack',
      origin: 'pack',
      source: { kind: 'config' },
    });
    // The checker is one agent: the reference in the pack is not listed a second time.
    expect(all.filter((a) => a.name === 'checker' || a.name === 'Fact checker')).toHaveLength(1);

    await ok('art', 'POST', '/studio/packs', {
      name: 'legal',
      description: 'Reviews contracts.',
      // Not kept in the git home: that is a choice at creation.
      repository: null,
    });
    expect((await ok<StudioPack>('art', 'GET', '/studio/packs/legal')).home).toBeUndefined();
    // An agent that is part of a pack is never added to another.
    const refused = await call('art', 'POST', '/studio/packs/legal/changes', {
      changes: [{ op: 'addAgent', id: 'boss', agent: { kind: 'catalogue', agent: lead.id } }],
    });
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toMatch(
      /part of the pack newsroom and belongs to it only/,
    );

    const used = await change('art', 'legal', [
      {
        op: 'addAgent',
        id: 'verifier',
        agent: { kind: 'catalogue', agent: checker.id },
        calledBy: [{ agent: 'lead' }],
      },
    ]);
    expect(errors(used.document)).toEqual([]);
    const theirs = entries(used.document)['verifier']!;
    const ours = entries(await ok<StudioDocument>('art', 'GET', '/studio/packs/newsroom/document'))[
      'checker'
    ]!;
    // By reference: both packs name the same commit and directory, and neither holds the agent's config.
    expect(theirs['git']).toBe(ours['git']);
    expect(theirs['config']).toBeUndefined();
    const detail = await ok<CatalogueAgentDetail>('art', 'GET', `/agent-catalogue/${checker.id}`);
    expect(detail.usedBy.map((u) => `${u.pack}/${u.agent}`).sort()).toEqual([
      'legal/verifier',
      'newsroom/checker',
    ]);
    expect(new Set(detail.usedBy.map((u) => u.ref)).size).toBe(1);
  }, 240_000);

  it('keeps the commit and keeps working when the push fails, and pushes when asked again', async () => {
    renameSync(remotePath, `${remotePath}.away`);
    try {
      const result = await change('art', 'newsroom', [
        {
          op: 'addAgent',
          id: 'editor',
          agent: { kind: 'new', role: 'Editor', description: 'Edits for length.' },
          calledBy: [{ agent: 'lead' }],
        },
        { op: 'makeIndependent', agent: 'editor' },
      ]);
      const kept = result.home![0]!;
      expect(kept.committed).toBe(true);
      expect(kept.push).toMatchObject({ state: 'push_failed', ahead: 1, head: kept.sha });
      expect(kept.push.reason).toBeTruthy();
      // The draft was saved and reads the agent from the commit kept here: nothing is wrong with the pack.
      expect(result.saved).toBeDefined();
      expect(entries(result.document)['editor']!['git']).toBe(
        `${remoteUrl}@${kept.sha}#${kept.dir}`,
      );
      expect(errors(result.document)).toEqual([]);
      // Anyone who authors sees it under the git home, with the reason, and the pack says the same.
      const seen = await ok<GitHome>('art', 'GET', '/git-home');
      expect(seen.repositories[0]!.push).toMatchObject({ state: 'push_failed', ahead: 1 });
      expect((await ok<StudioPack>('art', 'GET', '/studio/packs/newsroom')).home!.push.state).toBe(
        'push_failed',
      );
      const still = await ok<GitHomeRepository>('art', 'POST', '/git-home/repositories/main/push');
      expect(still.push.state).toBe('push_failed');
      renameSync(`${remotePath}.away`, remotePath);
      const pushed = await ok<GitHomeRepository>('art', 'POST', '/git-home/repositories/main/push');
      expect(pushed.push).toMatchObject({ state: 'pushed', ahead: 0, head: kept.sha });
      expect(await remoteHas(kept.sha)).toBe(true);
    } finally {
      if (!(await git.ok(['rev-parse', '--git-dir'], { cwd: remotePath }).catch(() => false)))
        renameSync(`${remotePath}.away`, remotePath);
    }
  }, 240_000);

  it('keeps each published version of the pack in its own directory of the git home', async () => {
    const published = await ok<StudioPublishResult>(
      'ann',
      'POST',
      '/studio/packs/newsroom/publish',
      {
        note: 'First',
        use: false,
      },
    );
    expect(published.homeProblem).toBeUndefined();
    expect(published.home).toMatchObject({
      repository: 'main',
      dir: 'packs/newsroom',
      committed: true,
      push: { state: 'pushed', ahead: 0 },
    });
    const text = await git.text(['show', 'main:packs/newsroom/krama-pack.yaml'], {
      cwd: remotePath,
    });
    const agents = (parse(text) as { agents: Record<string, Record<string, unknown>> }).agents;
    // The pack in the shared repository names its independent agents by commit in that same repository.
    expect(agents['checker']!['git']).toMatch(/#agents\/fact-checker\//);
    expect(agents['editor']!['git']).toMatch(/#agents\/editor\//);
    // One repository, many things, each in a directory of its own.
    const top = new Set((await remoteFiles()).map((f) => f.split('/').slice(0, 2).join('/')));
    expect([...top].sort()).toEqual(['agents/editor', 'agents/fact-checker', 'packs/newsroom']);
    // The other organisation sees none of it.
    expect((await ok<GitHome>('bea', 'GET', '/git-home')).repositories).toEqual([]);
    const theirs = await ok<{ items: CatalogueAgent[] }>(
      'bea',
      'GET',
      '/agent-catalogue?limit=200',
    );
    expect(theirs.items.filter((a) => a.origin === 'home')).toEqual([]);
  }, 240_000);
});
