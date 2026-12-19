/**
 * What is done with an agent once it is in the git home, through the API against the real composition and real git (the
 * slow set; the remotes are bare repositories on this machine, and no agent is ever run). An independent agent is
 * changed in the app as a commit and a push; the packs that pin an older commit say an update is available and are moved
 * in one step after a preview; an agent comes back into its pack; it is removed from the home only once nothing names
 * it, and so is a pack; an agent taken from somewhere else (as a reviewed agent is) gets an editable copy in the home;
 * and a push that did not work is tried again by itself, also by a git home opened again after a stop.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  type GitHome as GitHomeView,
  type GitHomeAgent,
  type GitHomeAgentChangeResult,
  type GitHomeAgentUpdateResult,
  type GitHomeContents,
  type GitHomeWrite,
  type OrgId,
  type Principal,
  type StudioChange,
  type StudioChangeResult,
  type StudioDocument,
  type StudioPack,
} from '@kramahq/contract';
import { Git } from '@kramahq/git';
import type { FastifyInstance } from 'fastify';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitHome } from '../src/git-home/service.js';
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
const ORG = 'org_followAa' as OrgId;
const person = (id: string, role: 'author' | 'admin'): Principal => ({
  id,
  name: id,
  memberships: [{ orgId: ORG, roles: [role] }],
  permissions: [],
});
const people = { ann: person('u_ann', 'admin'), art: person('u_art', 'author') };
type Who = keyof typeof people;

const git = new Git({ isolated: true });
let home: string;
let remotePath: string;
let remoteUrl: string;
let upstreamUrl: string;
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
const change = (name: string, changes: StudioChange[]) =>
  ok<StudioChangeResult>('art', 'POST', `/studio/packs/${name}/changes`, { changes });
const doc = (name: string) => ok<StudioDocument>('art', 'GET', `/studio/packs/${name}/document`);
const entries = (d: StudioDocument) =>
  (parse(d.text) as { agents: Record<string, Record<string, unknown>> }).agents;
const errors = (d: StudioDocument) => d.issues.filter((i) => i.severity === 'error');
const remoteFiles = async (): Promise<string[]> =>
  (await git.text(['ls-tree', '-r', '--name-only', 'main'], { cwd: remotePath }).catch(() => ''))
    .split('\n')
    .filter(Boolean);
const remoteHas = (sha: string): Promise<boolean> =>
  git.ok(['merge-base', '--is-ancestor', sha, 'main'], { cwd: remotePath }).catch(() => false);
const until = async (what: () => Promise<boolean>, ms = 30_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 200));
  }
};

let checkerId: string;

beforeAll(async () => {
  if (!hasGit || !slow) return;
  home = mkdtempSync(join(tmpdir(), 'krama follow '));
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
    // Short waits, so the push tried again by itself is seen within the test.
    sources: { git, allowLocalHome: true, gitHomeRetryMs: [400, 400, 400] },
    tickMs: 3_600_000,
    inProcessOrgs: [ORG],
  });
  await krama.orgs.add({ id: ORG, name: 'Follow', createdAt: '2026-12-19T00:00:00.000Z' });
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
  await ok('ann', 'PUT', '/git-home/repositories/main', { url: remoteUrl });
  await ok('art', 'POST', '/studio/packs', { name: 'newsroom', description: 'Writes the news.' });
  const made = await change('newsroom', [
    {
      op: 'addAgent',
      id: 'checker',
      agent: { kind: 'new', role: 'Fact checker', description: 'Checks every claim.' },
      calledBy: [{ agent: 'lead' }],
    },
    { op: 'makeIndependent', agent: 'checker' },
  ]);
  const kept = made.home![0]!;
  checkerId = (
    await ok<GitHomeContents>('art', 'GET', '/git-home/repositories/main/contents')
  ).agents.find((a) => a.dir === kept.dir)!.id;
  // A second pack uses the same agent at the same commit, from the catalogue.
  await ok('art', 'POST', '/studio/packs', {
    name: 'legal',
    description: 'Reviews.',
    repository: null,
  });
  await change('legal', [
    {
      op: 'addAgent',
      id: 'verifier',
      agent: { kind: 'catalogue', agent: checkerId },
      calledBy: [{ agent: 'lead' }],
    },
  ]);
}, 240_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

describe.skipIf(!hasGit || !slow)('an agent kept in the git home', () => {
  it('is changed in the app: a preview, then a commit by the person and the push', async () => {
    const before = await ok<GitHomeAgent>('art', 'GET', `/git-home/agents/${checkerId}`);
    expect(before.uses.map((u) => `${u.pack}/${u.agent}:${u.behind}`).sort()).toEqual([
      'legal/verifier:false',
      'newsroom/checker:false',
    ]);
    expect(before.removeBlocked).toMatch(/still used by the pack .*Take it out/);
    const filesBefore = await remoteFiles();
    const preview = await ok<GitHomeAgentChangeResult>(
      'art',
      'PUT',
      `/git-home/agents/${checkerId}`,
      {
        expectedSha: before.sha,
        instructions: 'Check every claim twice, and name the source.',
        description: 'Checks every claim, twice.',
        preview: true,
      },
    );
    expect(preview.write).toBeUndefined();
    expect(preview.diff.files.map((f) => f.status)).toEqual(['modified']);
    expect(preview.diff.patch).toContain('+');
    expect(preview.diff.patch).toContain('Check every claim twice');
    // A preview writes nothing, here or on the remote.
    expect(await remoteFiles()).toEqual(filesBefore);
    expect((await ok<GitHomeAgent>('art', 'GET', `/git-home/agents/${checkerId}`)).sha).toBe(
      before.sha,
    );

    const made = await ok<GitHomeAgentChangeResult>('art', 'PUT', `/git-home/agents/${checkerId}`, {
      expectedSha: before.sha,
      instructions: 'Check every claim twice, and name the source.',
      description: 'Checks every claim, twice.',
    });
    expect(made.write).toMatchObject({ committed: true, push: { state: 'pushed', ahead: 0 } });
    expect(await remoteHas(made.write!.sha)).toBe(true);
    expect(made.agent.sha).toBe(made.write!.sha);
    expect(made.agent.description).toBe('Checks every claim, twice.');
    expect(made.agent.instructions?.text).toBe('Check every claim twice, and name the source.');
    // Both packs still pin the commit they had, and now say an update is available.
    expect(made.agent.uses.every((u) => u.behind && u.ref === before.sha)).toBe(true);
    const outline = (await doc('newsroom')).outline.agents.find((a) => a.id === 'checker')!;
    expect(outline.home).toEqual({
      agent: checkerId,
      repository: 'main',
      newest: made.write!.sha,
      behind: true,
    });
    // A change made on what was read before is refused, and nothing is written.
    const stale = await call('art', 'PUT', `/git-home/agents/${checkerId}`, {
      expectedSha: before.sha,
      model: 'another-model',
    });
    expect(stale.status).toBe(412);
    // The directory is for one backend: a config that runs elsewhere is refused in words.
    const elsewhere = await call<{ detail?: string }>(
      'art',
      'PUT',
      `/git-home/agents/${checkerId}`,
      {
        expectedSha: made.agent.sha,
        config: { agentCard: { name: 'x', description: 'x' } },
      },
    );
    expect(elsewhere.status).toBe(422);
    // A credential is never committed.
    const leaked = await call<{ detail?: string }>('art', 'PUT', `/git-home/agents/${checkerId}`, {
      expectedSha: made.agent.sha,
      instructions: 'Use the key ghp_0123456789abcdefghijklmnopqrstuvwxyzAB to read.',
    });
    expect(leaked.status).toBe(422);
    expect(JSON.stringify(leaked.body)).toMatch(/looks like a credential/);
  }, 240_000);

  it('moves the packs that pin an older commit in one step, after a preview', async () => {
    const agent = await ok<GitHomeAgent>('art', 'GET', `/git-home/agents/${checkerId}`);
    const preview = await ok<GitHomeAgentUpdateResult>(
      'art',
      'POST',
      `/git-home/agents/${checkerId}/update`,
      { preview: true },
    );
    expect(preview.to).toBe(agent.sha);
    expect(preview.updated.map((u) => u.pack).sort()).toEqual(['legal', 'newsroom']);
    expect(preview.diffs).toHaveLength(1);
    expect(preview.diffs[0]!.patch).toContain('Check every claim twice');
    // Nothing moved yet.
    expect(entries(await doc('legal'))['verifier']!['git']).toContain(preview.updated[0]!.from);

    const moved = await ok<GitHomeAgentUpdateResult>(
      'art',
      'POST',
      `/git-home/agents/${checkerId}/update`,
      {},
    );
    expect(moved.skipped).toEqual([]);
    expect(moved.updated.every((u) => u.saved)).toBe(true);
    for (const [pack, id] of [
      ['newsroom', 'checker'],
      ['legal', 'verifier'],
    ] as const) {
      const d = await doc(pack);
      const entry = entries(d)[id]!;
      expect(entry['git']).toBe(`${agent.url}@${agent.sha}#${agent.dir}`);
      // Everything else the pack says about it stays.
      expect(entry['config']).toBeUndefined();
      expect(errors(d)).toEqual([]);
      expect(d.outline.agents.find((a) => a.id === id)!.home?.behind).toBe(false);
    }
    const again = await ok<GitHomeAgentUpdateResult>(
      'art',
      'POST',
      `/git-home/agents/${checkerId}/update`,
      { uses: [{ pack: 'legal', agent: 'verifier' }] },
    );
    expect(again.updated).toEqual([]);
    expect(again.skipped[0]!.reason).toMatch(/already uses it/);
  }, 240_000);

  it('comes back into its packs, and is removed from the home once nothing names it', async () => {
    const refused = await call<{ detail?: string }>(
      'art',
      'DELETE',
      `/git-home/agents/${checkerId}`,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.detail).toMatch(/the pack legal \(as verifier\)/);
    expect(refused.body.detail).toMatch(/the pack newsroom \(as checker\)/);

    const back = await change('newsroom', [{ op: 'bringIntoPack', agent: 'checker' }]);
    const entry = entries(back.document)['checker']!;
    expect(entry['git']).toBeUndefined();
    expect(entry['role']).toBe('Fact checker');
    expect(back.document.outline.agents.find((a) => a.id === 'checker')).toMatchObject({
      kind: 'own',
      instructions: { text: 'Check every claim twice, and name the source.' },
    });
    expect(errors(back.document)).toEqual([]);
    await change('legal', [{ op: 'bringIntoPack', agent: 'verifier' }]);

    const agent = await ok<GitHomeAgent>('art', 'GET', `/git-home/agents/${checkerId}`);
    expect(agent.uses).toEqual([]);
    expect(agent.removeBlocked).toBeUndefined();
    const removed = await ok<GitHomeWrite>('art', 'DELETE', `/git-home/agents/${checkerId}`);
    expect(removed).toMatchObject({ committed: true, push: { state: 'pushed', ahead: 0 } });
    expect((await remoteFiles()).some((f) => f.startsWith(agent.dir))).toBe(false);
    expect((await call('art', 'GET', `/git-home/agents/${checkerId}`)).status).toBe(404);
    // The packs that brought it back keep working: they hold it themselves now.
    expect(errors(await doc('newsroom'))).toEqual([]);
  }, 240_000);

  it('makes an editable copy of an agent taken from somewhere else, as a reviewed agent is', async () => {
    // Somewhere else: a repository this organisation does not write to, holding one agent directory per backend.
    const upstream = join(home, 'upstream');
    mkdirSync(upstream, { recursive: true });
    await git.run(['init', '-q', '-b', 'main', upstream]);
    const config = entries(await doc('newsroom'))['checker']!['config'] as Record<string, unknown>;
    const checker = (await doc('newsroom')).outline.agents.find((a) => a.id === 'checker')!;
    const backend = checker.backend!.id;
    // Its instructions are in a file of its own, as a reviewed agent's are, and not in its config.
    const [section, key] = checker.instructions!.key.split('.') as [string, string];
    delete (config[section] as Record<string, unknown>)[key];
    const dir = join(upstream, 'agents', 'researcher', backend);
    mkdirSync(join(dir, 'instructions'), { recursive: true });
    const reviewed = {
      ...config,
      memory: { instructions: './instructions/AGENT.md' },
      agentCard: {
        name: 'researcher',
        description: 'Looks things up.',
        skills: [{ id: 'research', name: 'Research', description: 'Looks things up.' }],
      },
    };
    writeFileSync(join(dir, 'config.json'), `${JSON.stringify(reviewed, null, 2)}\n`);
    writeFileSync(join(dir, 'instructions', 'AGENT.md'), 'Look things up carefully.\n');
    await git.run(['add', '-A'], { cwd: upstream });
    await git.run(['commit', '-q', '-m', 'researcher'], {
      cwd: upstream,
      env: {
        GIT_AUTHOR_NAME: 'Up',
        GIT_AUTHOR_EMAIL: 'up@example.com',
        GIT_COMMITTER_NAME: 'Up',
        GIT_COMMITTER_EMAIL: 'up@example.com',
      },
    });
    const sha = await git.text(['rev-parse', 'HEAD'], { cwd: upstream });
    upstreamUrl = pathToFileURL(upstream).href;
    const source = `${upstreamUrl}@${sha}#agents/researcher/${backend}`;
    await change('newsroom', [
      {
        op: 'addAgent',
        id: 'researcher',
        agent: { kind: 'git', source },
        calledBy: [{ agent: 'lead' }],
      },
    ]);
    const copied = await change('newsroom', [{ op: 'makeIndependent', agent: 'researcher' }]);
    const kept = copied.home![0]!;
    expect(kept).toMatchObject({
      committed: true,
      dir: `agents/researcher/${backend}`,
      push: { state: 'pushed' },
    });
    expect((await remoteFiles()).filter((f) => f.startsWith(kept.dir)).sort()).toEqual([
      `${kept.dir}/config.json`,
      `${kept.dir}/instructions/AGENT.md`,
    ]);
    const d = copied.document;
    expect(entries(d)['researcher']!['git']).toBe(`${remoteUrl}@${kept.sha}#${kept.dir}`);
    expect(errors(d)).toEqual([]);
    const outline = d.outline.agents.find((a) => a.id === 'researcher')!;
    expect(outline.home).toMatchObject({ repository: 'main', behind: false });
    // The copy is the organisation's own, and is changed like any agent of the home.
    const copy = await ok<GitHomeAgent>('art', 'GET', `/git-home/agents/${outline.home!.agent}`);
    expect(copy.instructions).toEqual({
      where: 'file',
      path: 'instructions/AGENT.md',
      text: 'Look things up carefully.\n',
    });
    const edited = await ok<GitHomeAgentChangeResult>('art', 'PUT', `/git-home/agents/${copy.id}`, {
      expectedSha: copy.sha,
      instructions: 'Look things up, and say where.\n',
    });
    expect(edited.diff.files).toEqual([
      { path: `${kept.dir}/instructions/AGENT.md`, status: 'modified' },
    ]);
    // A copy of what is already in the home is refused: it is changed there.
    const twice = await call<{ detail?: string }>('art', 'POST', '/studio/packs/newsroom/changes', {
      changes: [{ op: 'makeIndependent', agent: 'researcher' }],
    });
    expect(twice.status).toBe(422);
    expect(JSON.stringify(twice.body)).toMatch(
      /already independent, in this organisation's git home/,
    );
  }, 240_000);

  it('removes a pack from the home, and the Studio pack stops being kept there', async () => {
    expect((await ok<StudioPack>('art', 'GET', '/studio/packs/newsroom')).home).toBeDefined();
    const contents = await ok<GitHomeContents>(
      'art',
      'GET',
      '/git-home/repositories/main/contents',
    );
    expect(contents.packs).toEqual([
      expect.objectContaining({ name: 'newsroom', dir: 'packs/newsroom', studio: true }),
    ]);
    const removed = await ok<GitHomeWrite>(
      'art',
      'DELETE',
      '/git-home/repositories/main/packs/newsroom',
    );
    expect(removed).toMatchObject({ dir: 'packs/newsroom', push: { state: 'pushed' } });
    expect((await remoteFiles()).some((f) => f.startsWith('packs/newsroom/'))).toBe(false);
    expect((await ok<StudioPack>('art', 'GET', '/studio/packs/newsroom')).home).toBeUndefined();
    expect((await call('art', 'DELETE', '/git-home/repositories/main/packs/newsroom')).status).toBe(
      404,
    );
  }, 240_000);

  it('tries a push that did not work again by itself, and says when', async () => {
    const copyId = (await ok<GitHomeContents>('art', 'GET', '/git-home/repositories/main/contents'))
      .agents[0]!.id;
    const agent = await ok<GitHomeAgent>('art', 'GET', `/git-home/agents/${copyId}`);
    renameSync(remotePath, `${remotePath}.away`);
    try {
      const made = await ok<GitHomeAgentChangeResult>('art', 'PUT', `/git-home/agents/${copyId}`, {
        expectedSha: agent.sha,
        description: 'Looks things up, while the remote is away.',
      });
      expect(made.write!.push).toMatchObject({ state: 'push_failed', ahead: 1 });
      expect(made.write!.push.retry).toMatchObject({ attempts: 0, max: 3, stopped: false });
      expect(made.write!.push.retry!.nextAt).toBeTruthy();
      // While the remote is away the tries fail, are counted, and then stop: a person retries from there.
      await until(async () => {
        const r = (await ok<GitHomeView>('art', 'GET', '/git-home')).repositories[0]!;
        return r.push.retry?.stopped === true;
      });
      const stopped = (await ok<GitHomeView>('art', 'GET', '/git-home')).repositories[0]!.push;
      expect(stopped).toMatchObject({
        state: 'push_failed',
        retry: { attempts: 3, stopped: true },
      });
      expect(stopped.retry!.nextAt).toBeUndefined();
      // A person's push starts the tries over; once the remote is back, one of them gets through.
      await ok('art', 'POST', '/git-home/repositories/main/push');
      renameSync(`${remotePath}.away`, remotePath);
      await until(async () => {
        const r = (await ok<GitHomeView>('art', 'GET', '/git-home')).repositories[0]!;
        return r.push.state === 'pushed';
      });
      const pushed = (await ok<GitHomeView>('art', 'GET', '/git-home')).repositories[0]!.push;
      expect(pushed.retry).toBeUndefined();
      expect(await remoteHas(made.write!.sha)).toBe(true);
    } finally {
      if (!(await git.ok(['rev-parse', '--git-dir'], { cwd: remotePath }).catch(() => false)))
        renameSync(`${remotePath}.away`, remotePath);
    }
  }, 240_000);

  it('picks up what was not pushed when a git home is opened again, as after a restart', async () => {
    const dir = join(home, 'restart-home');
    const bare = join(home, 'restart.git');
    await git.run(['init', '-q', '--bare', '-b', 'main', bare]);
    const by = {
      person: { name: 'Ann', email: 'ann@example.com' },
      actor: { type: 'user' as const, id: 'u_ann' },
    };
    const first = await GitHome.open({
      dir,
      git,
      secret: async () => undefined,
      allowLocal: true,
      retry: false,
    });
    await first.set('main', { url: pathToFileURL(bare).href }, by.actor);
    renameSync(bare, `${bare}.away`);
    const made = await first.write(
      {
        dir: 'agents/solo/a2a-claude',
        files: [{ path: 'config.json', content: '{}\n' }],
        message: 'Solo',
      },
      by,
    );
    expect((await first.push('main', by)).push.state).toBe('push_failed');
    first.close();
    renameSync(`${bare}.away`, bare);
    // Nothing was written down about trying again: the new one tells it from the clone.
    const second = await GitHome.open({
      dir,
      git,
      secret: async () => undefined,
      allowLocal: true,
      retry: { delaysMs: [200] },
    });
    try {
      expect((await second.get('main')).push.retry).toMatchObject({ attempts: 0, stopped: false });
      await until(async () => (await second.get('main')).push.state === 'pushed');
      expect(await git.ok(['cat-file', '-e', `${made.sha}^{commit}`], { cwd: bare })).toBe(true);
    } finally {
      second.close();
    }
  }, 120_000);
});
