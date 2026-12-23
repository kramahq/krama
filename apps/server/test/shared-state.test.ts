/**
 * Several servers with no disk in common: each with a home of its own, on one database and one object store. What one
 * changes the others see, whether or not they are told; two that change the same thing at once lose nothing; and a server
 * that starts with an empty disk has everything the others had. The flows over real git are in the slow set.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, ORG_LOCAL, type OrgId, type Principal } from '@kramahq/contract';
import { NO_DOCUMENT } from '@kramahq/engine';
import { MemoryObjectStorage } from '@kramahq/object-store';
import { openOn, openPglite, type OpenedStore } from '@kramahq/store';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DOCUMENTS } from '../src/documents.js';
import type { GitHomeSettings } from '../src/git-home/service.js';
import { orgStorePath } from '../src/storage.js';
import { admin, agentConfig, cleanup, git, hasGit, remote } from './agent-pool-fixture.js';

const slow = process.env.KRAMA_SLOW_TESTS === '1';
const pgUrl = process.env.KRAMA_TEST_POSTGRES_URL;
const TOKEN = 'test-token-0123456789abcdef';
const KEY = new Uint8Array(32).fill(7);
const B_ORG = 'org_stateBbb' as OrgId;

const homes: string[] = [];
const servers = new Set<Server>();
const bases: OpenedStore[] = [];
const databases: string[] = [];
const query = async (statement: string) => {
  const client = new pg.Client({ connectionString: pgUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
};
afterEach(async () => {
  for (const s of servers) await s.stop();
  for (const b of bases.splice(0)) await b.close();
}, 60_000);
afterAll(async () => {
  for (const d of databases) await query(`drop database if exists ${d} with (force)`);
  for (const h of homes) rmSync(h, { recursive: true, force: true, maxRetries: 5 });
  cleanup();
}, 60_000);

interface Server {
  home: string;
  krama: Krama;
  /** A request, as an administrator of the organisation. */
  call<T>(method: string, path: string, body?: unknown, org?: OrgId): Promise<T>;
  /** The same, with an `Idempotency-Key`, and whatever is answered. */
  once(
    key: string,
    path: string,
    body: object,
    org?: OrgId,
  ): Promise<{ status: number; replayed: boolean; body: { id: string; detail?: string } }>;
  stop(): Promise<void>;
}

/** One database and one object store, and as many servers on them as a test asks for. */
async function installation(o: { postgres?: boolean; bus?: boolean } = {}) {
  const storage = new MemoryObjectStorage();
  let base: OpenedStore | undefined;
  let url: string | undefined;
  if (o.postgres) {
    const name = `krama_state_${randomBytes(6).toString('hex')}`;
    await query(`create database ${name}`);
    databases.push(name);
    const u = new URL(pgUrl!);
    u.pathname = `/${name}`;
    url = u.href;
  } else bases.push((base = await openPglite()));
  let n = 0;
  const start = async (): Promise<Server> => {
    const home = mkdtempSync(join(tmpdir(), 'krama state '));
    homes.push(home);
    const krama = await createKrama({
      home,
      ...(url ? { databaseUrl: url } : { store: await openOn(base!.db, async () => undefined) }),
      identityKey: KEY,
      packs: [],
      definitions: [],
      backends: BackendRegistry.withBuiltins(),
      engineVersion: '0.3.0',
      // A push that failed is tried again only when someone asks, or when a server starts.
      sources: { git, allowLocalHome: true, gitHomeRetryMs: false },
      tickMs: 3_600_000,
      objectStorage: storage,
      ...(o.bus
        ? {
            replicas: {
              id: `rep_${++n}`,
              heartbeatMs: 0,
              renewEveryMs: 0,
              takeoverEveryMs: 0,
              announceEveryMs: 0,
            },
          }
        : {}),
    });
    await krama.orgs.add({ id: B_ORG, name: 'B', createdAt: '2026-12-18T00:00:00.000Z' });
    const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
    const apps = new Map<OrgId, FastifyInstance>();
    const app = async (org: OrgId) => {
      let a = apps.get(org);
      if (!a) {
        const principal: Principal = {
          id: `u_${org}`,
          name: 'Ann',
          memberships: [{ orgId: org, roles: ['admin'] }],
          permissions: [],
        };
        a = await buildApi({ krama, config, autoStartRuns: false, principal });
        await a.ready();
        apps.set(org, a);
      }
      return a;
    };
    const server: Server = {
      home,
      krama,
      call: async <T>(method: string, path: string, body?: unknown, org: OrgId = ORG_LOCAL) => {
        const res = await (
          await app(org)
        ).inject({
          method: method as 'GET',
          url: `${API_BASE_PATH}${path}`,
          headers: { authorization: `Bearer ${TOKEN}` },
          ...(body !== undefined ? { payload: body as object } : {}),
        });
        if (res.statusCode >= 300)
          throw new Error(`${method} ${path}: ${res.statusCode} ${res.body.slice(0, 600)}`);
        return (res.body ? JSON.parse(res.body) : undefined) as T;
      },
      once: async (key, path, body, org = ORG_LOCAL) => {
        const res = await (
          await app(org)
        ).inject({
          method: 'POST',
          url: `${API_BASE_PATH}${path}`,
          headers: { authorization: `Bearer ${TOKEN}`, 'idempotency-key': key },
          payload: body,
        });
        return {
          status: res.statusCode,
          replayed: res.headers['idempotent-replayed'] === 'true',
          body: res.json(),
        };
      },
      stop: async () => {
        servers.delete(server);
        for (const a of apps.values()) await a.close();
        await krama.close();
      },
    };
    servers.add(server);
    return server;
  };
  return { storage, start };
}

const until = async (cond: () => Promise<boolean> | boolean, what: string) => {
  for (let i = 0; i < 400; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const repositories = (...names: string[]): GitHomeSettings => ({
  version: 1,
  repositories: names.map((name) => ({
    name,
    url: `https://git.example/${name}.git`,
    branch: 'main',
    default: true,
  })),
});

describe('servers with no disk in common', () => {
  it('share the settings of the app and of each organisation, told or not, and keep organisations apart', async () => {
    const { start } = await installation();
    const [a, b] = [await start(), await start()];
    await a.call('PATCH', '/me/preferences', { theme: 'dark', list: { open: true } });
    await b.call('PATCH', '/me/preferences', { list: { width: 3 } });
    expect(await a.call('GET', '/me')).toMatchObject({
      preferences: { theme: 'dark', list: { open: true, width: 3 } },
    });
    expect(existsSync(join(a.home, 'preferences.json'))).toBe(false);

    // Both have read the settings before one of them changes, and there is no bus to tell the other.
    const names = async (s: Server, org?: OrgId) =>
      (
        await s.call<{ repositories: { name: string }[] }>('GET', '/git-home', undefined, org)
      ).repositories.map((r) => r.name);
    expect([await names(a), await names(b)]).toEqual([[], []]);
    const doc = a.krama.documents!.document<GitHomeSettings>(ORG_LOCAL, DOCUMENTS.gitHome);
    await doc.put(repositories('main'), NO_DOCUMENT);
    expect(await names(a)).toEqual(['main']);
    expect(await names(b)).toEqual(['main']);
    expect(await names(b, B_ORG)).toEqual([]);
    expect(existsSync(join(orgStorePath(a.home, ORG_LOCAL, 'git-home'), 'home.json'))).toBe(false);
  }, 120_000);

  it('do a request with an Idempotency-Key once, whichever of them it reaches', async () => {
    const { start } = await installation();
    const [a, b] = [await start(), await start()];
    const first = await a.once('k1', '/projects', { name: 'Site' });
    expect(first).toMatchObject({ status: 201, replayed: false });
    expect(await b.once('k1', '/projects', { name: 'Site' })).toEqual({ ...first, replayed: true });
    expect((await b.once('k1', '/projects', { name: 'Other' })).status).toBe(409);
    expect((await b.once('k1', '/projects', { name: 'Site' }, B_ORG)).replayed).toBe(false);

    // Many at the same moment: one is made, and the rest are told to ask again or get its answer.
    const all = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        (i % 2 ? a : b).once('k2', '/projects', { name: 'Shop' }),
      ),
    );
    expect(all.filter((x) => x.status === 201 && !x.replayed)).toHaveLength(1);
    expect(all.every((x) => x.status === 201 || x.status === 409)).toBe(true);
    const names = (await a.call<{ items: { name: string }[] }>('GET', '/projects')).items;
    expect(names.map((p) => p.name).sort()).toEqual(['Shop', 'Site']);
  }, 120_000);

  it('take in a change when they are told of it, without being asked', async () => {
    const { start } = await installation({ bus: true });
    const [a, b] = [await start(), await start()];
    const home = await b.krama.gitHomeFor(ORG_LOCAL);
    expect(home.configured).toBe(false);
    await a.krama
      .documents!.document<GitHomeSettings>(ORG_LOCAL, DOCUMENTS.gitHome)
      .put(repositories('main'), NO_DOCUMENT);
    // `configured` only looks at what this server holds in memory.
    await until(() => home.configured, 'B to take in the change');
  }, 120_000);
});

const packText = (agents: string, version: string) => `
name: notes
version: ${version}
description: Notes from an agent in another repository.
engine: ">=0.1.0"
orchestrator: planner
agents:
  planner:
    git: "${agents.replace(/\\/g, '/')}@main#planner"
`;

for (const [where, postgres] of [
  ['the embedded database', false],
  ['Postgres', true],
] as const)
  describe.skipIf(!hasGit || !slow || (postgres && !pgUrl))(
    `packs, agents and repositories of servers with no disk in common, on ${where}`,
    () => {
      const consent = (p: { permissions: { id: string }[] }) => ({
        granted: p.permissions.map((x) => x.id),
        declined: [],
      });

      it('installs on one server and runs on every other, and loses no install made at the same time', async () => {
        const agents = await remote();
        await agents.commit({
          'planner/config.json': agentConfig('planner'),
          'reviewer/config.json': agentConfig('reviewer'),
          'writer/config.json': agentConfig('writer'),
        });
        const packs = await remote();
        await packs.commit({ 'notes/krama-pack.yaml': packText(agents.url, '0.1.0') });
        const { start } = await installation({ postgres, bus: true });
        const [a, b] = [await start(), await start()];
        const onB = await b.krama.packsFor(ORG_LOCAL);

        // Looked at on A and installed through B, as behind a load balancer.
        const p = await (
          await a.krama.packsFor(ORG_LOCAL)
        ).preview({ url: packs.url, ref: 'main', path: 'notes' });
        await onB.install(
          { previewId: p.previewId, manifestDigest: p.manifestDigest, consent: consent(p) },
          admin,
        );
        const listed = await a.call<{ items: { id: string; source: { sha: string } }[] }>(
          'GET',
          '/packs',
        );
        expect(listed.items.map((x) => x.id)).toEqual(['pack_notes']);

        // Two servers install at the same moment: both are there, on both.
        const install = async (s: Server, name: string) => {
          const pool = await s.krama.agentPoolFor(ORG_LOCAL);
          const q = await pool.preview({
            id: `${name}/default`,
            source: { url: agents.url, ref: 'main', path: name },
          });
          await pool.install(
            { previewId: q.previewId, manifestDigest: q.manifestDigest, consent: consent(q) },
            admin,
          );
        };
        await Promise.all([install(a, 'reviewer'), install(b, 'writer')]);
        const ids = async (s: Server, org = ORG_LOCAL as OrgId) =>
          (await s.krama.agentPoolFor(org)).list().map((d) => d.id);
        for (const s of [a, b])
          expect((await ids(s)).sort()).toEqual(['reviewer/default', 'writer/default']);
        expect(await ids(b, B_ORG)).toEqual([]);

        // A server with an empty disk fetches the same commits again, though the branch has moved on.
        await packs.commit({ 'notes/krama-pack.yaml': packText(agents.url, '0.2.0') });
        await Promise.all([a.stop(), b.stop()]);
        const c = await start();
        const pack = await (await c.krama.packsFor(ORG_LOCAL)).get('pack_notes');
        expect(pack).toMatchObject({
          version: '0.1.0',
          source: { sha: listed.items[0]!.source.sha },
        });
        const pool = await c.krama.agentPoolFor(ORG_LOCAL);
        const writer = pool.list().find((d) => d.id === 'writer/default')!;
        expect(pool.config(writer)!.json).toMatchObject({ claude: { model: 'claude-sonnet-5-5' } });
        await c.stop();

        // With the remote gone, a server with an empty disk says which one, and the pack is not lost.
        rmSync(packs.url, { recursive: true, force: true });
        const d = await start();
        const problems = await (await d.krama.packsFor(ORG_LOCAL)).problems();
        expect(problems).toHaveLength(1);
        expect(problems[0]!.id).toBe('pack_notes');
        expect(problems[0]!.message).toMatch(/remote\.git/);
      }, 300_000);

      it('keeps Studio packs, their drafts and commits not pushed yet when every disk is gone', async () => {
        const shared = await remote();
        await shared.commit({ 'README.md': 'Shared' });
        const url = pathToFileURL(shared.url).href;
        const { start, storage } = await installation({ postgres });
        const [a, b] = [await start(), await start()];
        await a.call('PUT', '/git-home/repositories/main', { url });
        await a.call('POST', '/studio/packs', { name: 'news', description: 'Writes.' });
        const add = (s: Server, id: string, extra: object[] = []) =>
          s.call<{ home?: { sha: string; push: { state: string } }[] }>(
            'POST',
            '/studio/packs/news/changes',
            {
              changes: [
                {
                  op: 'addAgent',
                  id,
                  agent: { kind: 'new', role: id, description: `Does ${id}.` },
                  calledBy: [{ agent: 'lead' }],
                },
                ...extra,
              ],
            },
          );
        // One after the other, and at the same moment: every change is on top of the others.
        await add(b, 'checker');
        const at = await Promise.allSettled([add(a, 'editor'), add(b, 'critic')]);
        expect(at.map((x) => (x.status === 'rejected' ? String(x.reason) : 'ok'))).toEqual([
          'ok',
          'ok',
        ]);
        // The shared repository cannot be reached: the commit is made, and is only here.
        renameSync(shared.url, `${shared.url}.away`);
        const made = await add(b, 'proof', [{ op: 'makeIndependent', agent: 'proof' }]);
        const kept = made.home![0]!;
        expect(kept.push.state).toBe('push_failed');
        const text = async (s: Server) =>
          (await s.call<{ text: string }>('GET', '/studio/packs/news/document')).text;
        const before = await text(a);
        for (const id of ['checker', 'editor', 'critic', 'proof']) expect(before).toContain(id);
        expect(await a.call('GET', '/studio/packs', undefined, B_ORG)).toMatchObject({ items: [] });

        // Both go away without a word, and their disks with them.
        for (const s of [a, b]) {
          await s.stop();
          rmSync(s.home, { recursive: true, force: true, maxRetries: 5 });
        }
        const c = await start();
        expect(await text(c)).toBe(before);
        const home = await c.call<{ repositories: { push: object }[] }>('GET', '/git-home');
        expect(home.repositories[0]!.push).toMatchObject({ state: 'push_failed', head: kept.sha });
        // The commit that was never pushed is there to be pushed.
        renameSync(`${shared.url}.away`, shared.url);
        await c.call('POST', '/git-home/repositories/main/push');
        expect(await git.text(['rev-parse', 'main'], { cwd: shared.url })).toBe(kept.sha);
        await c.call('POST', '/studio/packs/news/publish', { note: 'First', use: true });

        // And the version in use, whose source is that Studio repository, is there on yet another empty disk.
        await c.stop();
        const d = await start();
        expect(
          (await d.call<{ items: { id: string }[] }>('GET', '/packs')).items.map((x) => x.id),
        ).toEqual(['pack_news']);
        expect(await (await d.krama.packsFor(ORG_LOCAL)).problems()).toEqual([]);
        // Everything of an organisation is under its own part of the store.
        expect([...storage.objects.keys()].filter((k) => k.includes(B_ORG))).toEqual([]);
      }, 400_000);
    },
  );
