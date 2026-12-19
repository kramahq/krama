/**
 * The official source (docs/official-source-design.md): one repository and one pinned commit that the reviewed agents and
 * the built-in packs both come from. Without git: how it is configured and refused, how its packs are found, that they
 * are in the catalogue as `available` and official but never in the engine's port, that an installed one behind the pin
 * shows an update, that an offline source leaves the catalogue working, and that the git home refuses to write there.
 * Over real git (the slow set): a fresh server lists the official packs, installs one through the ordinary preview and
 * consent, and moving the pin is the ordinary update with a diff.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BackendRegistry, validateOptions } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  operation,
  pack as packSchema,
  packPreview,
  type Operation,
  type Pack,
} from '@kramahq/contract';
import { Git, type Sources } from '@kramahq/git';
import type { FastifyInstance } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/api/config.js';
import { PolicyError } from '../src/api/policy.js';
import { GitHome } from '../src/git-home/service.js';
import {
  DEFAULT_OFFICIAL_SOURCE,
  OFFICIAL_SOURCE_SHA,
  OFFICIAL_SOURCE_URL,
  discoverPacks,
  isReadOnlySource,
} from '../src/official-source.js';
import { PackManager } from '../src/packs/index.js';
import { buildApi, createKrama, type Krama } from '../src/index.js';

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

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'krama official '));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 3 })));

const write = (root: string, files: Record<string, string>): void => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), text);
  }
};

const config = (name: string) =>
  JSON.stringify({
    agentCard: {
      name,
      description: `The ${name}`,
      skills: [{ id: name, name, description: name }],
    },
    claude: { model: 'm' },
  });
const packYaml = (name: string, version = '0.1.0') => `
name: ${name}
version: ${version}
description: The ${name} team.
engine: ">=0.1.0"
orchestrator: lead
agents:
  lead:
    config: ${config('lead')}
    subAgents: [ { agent: writer } ]
  writer:
    config: ${config('writer')}
`;
/** A checkout shaped like kramahq/krama-packs: packs in top-level directories, the reviewed agents under `agents/`. */
const officialFiles = (version = '0.1.0'): Record<string, string> => ({
  'README.md': '# packs',
  'deck/krama-pack.yaml': packYaml('deck', version),
  'sdlc/krama-pack.yaml': packYaml('sdlc'),
  'agents/writer/a2a-claude/config.json': config('writer'),
  'notes/README.md': 'Not a pack: no krama-pack.yaml.',
  '.github/krama-pack.yaml': 'hidden directories are not packs',
});

const FORK = 'https://git.acme.example/acme/krama-packs.git';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

describe('configuring the official source', () => {
  const base = (): string[] => ['--home', tmp(), '--token', 'test-token-0123456789abcdef'];

  it('is the upstream repository at the release pin by default', () => {
    const c = loadConfig({ argv: base(), env: {} });
    expect(c.policy.officialSource).toEqual(DEFAULT_OFFICIAL_SOURCE);
    expect(OFFICIAL_SOURCE_URL).toBe('https://github.com/kramahq/krama-packs.git');
    expect(OFFICIAL_SOURCE_SHA).toMatch(/^[0-9a-f]{40}$/);
  });

  it('is overridden field by field: policy file, then environment, then flags', () => {
    const argv = base();
    const policy = join(argv[1]!, 'policy.json');
    writeFileSync(policy, JSON.stringify({ officialSource: { url: FORK } }));
    // A fork named alone keeps the release's commit: a fork carries the upstream commits.
    expect(loadConfig({ argv, env: {} }).policy.officialSource).toEqual({
      url: FORK,
      sha: OFFICIAL_SOURCE_SHA,
    });
    expect(
      loadConfig({ argv, env: { KRAMA_OFFICIAL_SOURCE_SHA: SHA_A.toUpperCase() } }).policy
        .officialSource,
    ).toEqual({ url: FORK, sha: SHA_A });
    expect(
      loadConfig({
        argv: [...argv, '--official-source-sha', SHA_B],
        env: { KRAMA_OFFICIAL_SOURCE_SHA: SHA_A },
      }).policy.officialSource,
    ).toEqual({ url: FORK, sha: SHA_B });
    expect(
      loadConfig({
        argv: [...argv, '--official-source', 'git@git.acme.example:acme/p.git'],
        env: {},
      }).policy.officialSource,
    ).toEqual({ url: 'git@git.acme.example:acme/p.git', sha: OFFICIAL_SOURCE_SHA });
  });

  it('can be turned off, which lists no official packs', () => {
    expect(
      loadConfig({ argv: base(), env: { KRAMA_OFFICIAL_SOURCE: 'off' } }).policy.officialSource,
    ).toBeUndefined();
    expect(
      loadConfig({ argv: [...base(), '--official-source', 'off'], env: {} }).policy.officialSource,
    ).toBeUndefined();
  });

  it('is pinned to a full commit and never to a branch, and holds no password', () => {
    const bad =
      (env: NodeJS.ProcessEnv, argv: string[] = []) =>
      () =>
        loadConfig({ argv: [...base(), ...argv], env });
    expect(bad({ KRAMA_OFFICIAL_SOURCE_SHA: 'main' })).toThrow(/full commit/);
    expect(bad({ KRAMA_OFFICIAL_SOURCE_SHA: 'abc1234' })).toThrow(PolicyError);
    expect(bad({}, ['--official-source-sha', 'v1.0.0'])).toThrow(/full commit/);
    expect(bad({ KRAMA_OFFICIAL_SOURCE: 'https://me:secret@git.acme.example/p.git' })).toThrow(
      /password/,
    );
    expect(bad({ KRAMA_OFFICIAL_SOURCE: 'http://git.acme.example/p.git' })).toThrow(/https/);
    // Not a policy key it knows: a typo is an error, never ignored.
    const argv = base();
    writeFileSync(
      join(argv[1]!, 'policy.json'),
      JSON.stringify({ officialSource: { url: FORK, branch: 'main' } }),
    );
    expect(() => loadConfig({ argv, env: {} })).toThrow(PolicyError);
    expect(ConfigError).toBeDefined();
  });
});

describe('the official packs', () => {
  it('are the top-level directories holding a krama-pack.yaml', async () => {
    const root = tmp();
    write(root, officialFiles());
    expect(await discoverPacks(root)).toEqual(['deck', 'sdlc']);
  });

  /** A pack manager over a checkout on disk, as the organisation's mirror would give it. */
  const manager = async (o: {
    checkout?: string;
    fail?: boolean;
    official?: { url: string; sha: string };
    now?: () => Date;
    registry?: object;
  }) => {
    const dir = tmp();
    if (o.registry) writeFileSync(join(dir, 'registry.json'), JSON.stringify(o.registry));
    const reads: string[] = [];
    const errors: unknown[] = [];
    const sources = {
      at: async (src: { url: string; path: string }, sha: string) => {
        reads.push(`${src.url}@${sha}#${src.path}`);
        if (o.fail) throw new Error('could not reach the remote');
        return join(o.checkout!, src.path);
      },
      isLocal: () => false,
    } as unknown as Sources;
    const m = await PackManager.open({
      dir,
      sources,
      backends: BackendRegistry.withBuiltins(),
      secrets: { resolve: async () => undefined },
      checkProviderConfig: (d, s) =>
        validateOptions(d, s).map((i) => ({ path: i.path, message: i.message })),
      trusted: [FORK.replace(/^https:\/\//, '').replace(/\.git$/, '')],
      engineVersion: '0.3.0',
      official: o.official ?? { url: FORK, sha: SHA_A },
      onOfficialError: (e) => void errors.push(e),
      ...(o.now ? { now: o.now } : {}),
    });
    return { m, reads, errors };
  };

  it('are in the catalogue as available and official, pinned to the commit, and not in the engine port', async () => {
    const checkout = tmp();
    write(checkout, officialFiles());
    const { m, reads } = await manager({ checkout });
    const listed = await m.catalogue();
    expect(listed.map((p) => [p.id, p.status])).toEqual([
      ['pack_deck', 'available'],
      ['pack_sdlc', 'available'],
    ]);
    const deck = listed[0]!;
    expect(packSchema.parse(deck)).toMatchObject({
      official: { url: FORK, sha: SHA_A },
      trust: 'trusted',
      source: { url: FORK, ref: SHA_A, sha: SHA_A, path: 'deck' },
      agents: { lead: expect.any(Object), writer: expect.any(Object) },
    });
    expect(await m.catalogueGet('pack_deck')).toMatchObject({ status: 'available' });
    // Read once for that commit and kept.
    await m.catalogue();
    expect(reads).toEqual([`${FORK}@${SHA_A}#`]);
    // A run starts only on what is installed.
    expect(await m.list()).toEqual([]);
    expect(await m.get('pack_deck')).toBeUndefined();
  });

  it('shows an update when one is installed at an older commit than the pin', async () => {
    const checkout = tmp();
    write(checkout, officialFiles());
    const version = {
      source: { url: FORK, ref: SHA_B, path: 'deck' },
      sha: SHA_B,
      version: '0.1.0',
      digest: 'd',
      at: '2026-12-01T00:00:00.000Z',
      by: 'u_admin',
      action: 'install',
      consent: { granted: [], declined: [] },
      locks: [],
    };
    const { m } = await manager({
      checkout,
      registry: {
        version: 1,
        packs: [
          {
            id: 'pack_deck',
            name: 'deck',
            source: version.source,
            status: 'installed',
            trust: 'trusted',
            current: version,
            history: [version],
          },
        ],
      },
    });
    const listed = await m.catalogue();
    expect(listed.map((p) => [p.id, p.status])).toEqual([
      ['pack_deck', 'update_available'],
      ['pack_sdlc', 'available'],
    ]);
    expect(listed[0]).toMatchObject({ official: { sha: SHA_A }, source: { sha: SHA_B } });
    // The engine's port is unchanged by it: the installed version is what runs until someone updates.
    expect((await m.get('pack_deck'))?.status).toBe('installed');
  });

  it('leave the catalogue working when the source cannot be read, and are tried again a minute later', async () => {
    let now = Date.parse('2026-12-19T10:00:00Z');
    const { m, reads, errors } = await manager({ fail: true, now: () => new Date(now) });
    expect(await m.catalogue()).toEqual([]);
    expect(errors).toHaveLength(1);
    await m.catalogue();
    expect(reads).toHaveLength(1);
    now += 61_000;
    await m.catalogue();
    expect(reads).toHaveLength(2);
  });
});

describe('the official source is read-only', () => {
  const ann = {
    person: { name: 'Ann', email: 'ann@example.com' },
    actor: { type: 'user' as const, id: 'u_ann', name: 'Ann', role: 'admin' },
  };
  const open = (dir: string, official?: { url: string; sha: string }) =>
    GitHome.open({
      dir,
      git: new Git({ isolated: true }),
      secret: async () => undefined,
      retry: false,
      readOnly: (url) => isReadOnlySource(url, official),
    });

  it('the git home refuses it as a repository, however the address is written', async () => {
    const h = await open(tmp(), { url: FORK, sha: SHA_A });
    for (const url of [
      'https://github.com/kramahq/krama-packs.git',
      'https://github.com/KramaHQ/krama-packs',
      'git@github.com:kramahq/krama-packs.git',
      'ssh://git@github.com/kramahq/krama-packs.git',
      // A fork that is the official source is still not a place to write.
      FORK,
      'git@git.acme.example:acme/krama-packs.git',
    ])
      await expect(h.set('home', { url }, ann.actor), url).rejects.toMatchObject({
        code: 'validation_failed',
        message: expect.stringMatching(/official source/),
      });
    expect(await h.list()).toEqual([]);
    // Another repository is fine.
    await expect(
      h.set('home', { url: 'https://github.com/acme/krama-home.git' }, ann.actor),
    ).resolves.toMatchObject({ name: 'home' });
  });

  it('is never pushed to or written, even when the settings saved before name it', async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'home.json'),
      JSON.stringify({
        version: 1,
        repositories: [
          { name: 'old', url: OFFICIAL_SOURCE_URL, branch: 'main', default: true },
          { name: 'fork', url: FORK, branch: 'main', default: false },
        ],
      }),
    );
    const h = await open(dir, { url: FORK, sha: SHA_A });
    for (const name of ['old', 'fork']) {
      await expect(h.push(name, ann)).rejects.toMatchObject({ code: 'validation_failed' });
      await expect(
        h.write({ repository: name, dir: 'agents/a/a2a-claude', files: [], message: 'm' }, ann),
      ).rejects.toMatchObject({ message: expect.stringMatching(/official source/) });
    }
  });
});

// ---- over real git --------------------------------------------------------------------------------------------------

const TOKEN = 'test-token-0123456789abcdef';
const git = new Git({ isolated: true });
const who = {
  GIT_AUTHOR_NAME: 'Owner',
  GIT_AUTHOR_EMAIL: 'o@example.com',
  GIT_COMMITTER_NAME: 'Owner',
  GIT_COMMITTER_EMAIL: 'o@example.com',
};

describe.skipIf(!hasGit || !slow)(
  'a fresh server and the official source',
  { timeout: 180_000 },
  () => {
    it('lists the official packs, installs one with consent, and updates when the pin moves', async () => {
      const base = tmp();
      const bare = join(base, 'krama-packs.git');
      const work = join(base, 'work');
      mkdirSync(work, { recursive: true });
      await git.run(['init', '-q', '--bare', '-b', 'main', bare]);
      await git.run(['init', '-q', '-b', 'main'], { cwd: work });
      const commit = async (files: Record<string, string>) => {
        write(work, files);
        await git.run(['add', '-A'], { cwd: work });
        await git.run(['commit', '-q', '-m', 'change'], { cwd: work, env: who });
        await git.run(['push', '-q', bare, 'main'], { cwd: work });
        return git.text(['rev-parse', 'HEAD'], { cwd: work });
      };
      const first = await commit(officialFiles());
      const url = pathToFileURL(bare).href;

      const open = async (sha: string) => {
        const home = join(base, 'home');
        const krama: Krama = await createKrama({
          home,
          packs: [],
          definitions: [],
          backends: BackendRegistry.withBuiltins(),
          engineVersion: '0.3.0',
          // A file:// git home is accepted here, so what refuses the official source is the official-source rule.
          sources: { git, allowLocalHome: true },
          officialSource: { url, sha },
        });
        const app: FastifyInstance = await buildApi({
          krama,
          config: loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} }),
          validateResponses: true,
          autoStartRuns: false,
          principal: {
            id: 'u_admin',
            name: 'admin',
            memberships: [{ orgId: 'org_local', roles: ['admin'] }],
            permissions: [],
          },
        });
        await app.ready();
        const call = (method: 'GET' | 'POST' | 'PUT', path: string, body?: object) =>
          app.inject({
            method,
            url: `${API_BASE_PATH}${path}`,
            headers: { authorization: `Bearer ${TOKEN}`, 'idempotency-key': `k-${Math.random()}` },
            ...(body ? { payload: body } : {}),
          });
        const finished = async (res: { json(): unknown }): Promise<Operation> => {
          const op = operation.parse(res.json());
          for (let i = 0; i < 800; i++) {
            const cur = operation.parse((await call('GET', `/operations/${op.id}`)).json());
            if (cur.status === 'succeeded' || cur.status === 'failed') return cur;
            await new Promise((r) => setTimeout(r, 25));
          }
          throw new Error('the operation did not finish');
        };
        const close = async () => {
          await app.close();
          await krama.close();
        };
        return { call, finished, close };
      };

      // A fresh server: nothing installed, and the official packs are there to install.
      let s = await open(first);
      const listed = ((await s.call('GET', '/packs')).json() as { items: Pack[] }).items;
      expect(listed.map((p) => [p.id, p.status, p.official?.sha])).toEqual([
        ['pack_deck', 'available', first],
        ['pack_sdlc', 'available', first],
      ]);
      const deck = listed[0]!;
      // Installing is the ordinary preview of exactly that commit, then consent to what it asks.
      const pv = packPreview.parse(
        (
          await s.finished(
            await s.call('POST', '/packs/preview', {
              source: { url: deck.source.url, ref: deck.source.ref, path: deck.source.path },
            }),
          )
        ).result,
      );
      expect(pv).toMatchObject({ sha: first, trust: 'trusted' });
      expect(pv.permissions.some((p) => p.requestedBy === 'source')).toBe(false);
      const installed = await s.call('POST', '/packs', {
        previewId: pv.previewId,
        manifestDigest: pv.manifestDigest,
        consent: { granted: pv.permissions.map((p) => p.id), declined: [] },
      });
      expect(installed.statusCode).toBe(201);
      expect(packSchema.parse(installed.json())).toMatchObject({
        id: 'pack_deck',
        status: 'installed',
        source: { sha: first },
      });
      expect((await s.call('GET', '/packs/pack_deck')).json()).toMatchObject({
        status: 'installed',
        official: { sha: first },
      });
      await s.close();

      // The owner merges a change upstream. A branch head moving changes nothing here: only the pin does.
      const second = await commit({ 'deck/krama-pack.yaml': packYaml('deck', '0.2.0') });
      s = await open(first);
      expect((await s.call('GET', '/packs/pack_deck')).json()).toMatchObject({
        status: 'installed',
      });
      await s.close();

      // The pin moves: an update shows, and applying it is the ordinary update with its diff.
      s = await open(second);
      expect((await s.call('GET', '/packs/pack_deck')).json()).toMatchObject({
        status: 'update_available',
        official: { sha: second },
        source: { sha: first },
      });
      const up = packPreview.parse(
        (await s.finished(await s.call('POST', '/packs/pack_deck/update/preview', { ref: second })))
          .result,
      );
      expect(up.sha).toBe(second);
      expect(up.diff).toBeDefined();
      const updated = await s.call('POST', '/packs/pack_deck/update', {
        previewId: up.previewId,
        manifestDigest: up.manifestDigest,
        consent: { granted: up.permissions.map((p) => p.id), declined: [] },
      });
      expect(updated.statusCode).toBe(200);
      expect((await s.call('GET', '/packs/pack_deck')).json()).toMatchObject({
        status: 'installed',
        version: '0.2.0',
        source: { sha: second },
      });
      // The git home of this server refuses the official source as a place to write.
      const refused = await s.call('PUT', '/git-home/repositories/home', { url });
      expect(refused.statusCode).toBe(422);
      expect(JSON.stringify(refused.json())).toMatch(/official source/);
      await s.close();
    });
  },
);
