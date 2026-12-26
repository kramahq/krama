import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  ORG_LOCAL,
  operation,
  packPreview,
  type OrgId,
  type Operation,
  type Principal,
} from '@kramahq/contract';
import { Git } from '@kramahq/git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';
import { orgStorePath } from '../src/storage.js';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const git = new Git({ isolated: true });
const ident = {
  GIT_AUTHOR_NAME: 'Ann',
  GIT_AUTHOR_EMAIL: 'a@example.com',
  GIT_COMMITTER_NAME: 'Ann',
  GIT_COMMITTER_EMAIL: 'a@example.com',
};
const slash = (p: string): string => p.replace(/\\/g, '/');
const TOKEN = 'test-token-0123456789abcdef';
const V1 = API_BASE_PATH;
const ORG_A = 'org_storageA' as OrgId;
const ORG_B = 'org_storageB' as OrgId;

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama org storage '));
  dirs.push(d);
  return d;
};

async function remote() {
  const base = tmp();
  const url = join(base, 'remote.git');
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  await git.run(['init', '-q', '--bare', '-b', 'main', url]);
  await git.run(['init', '-q', '-b', 'main'], { cwd: work });
  return {
    url,
    async commit(files: Record<string, string>) {
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(join(work, f, '..'), { recursive: true });
        writeFileSync(join(work, f), text);
      }
      await git.run(['add', '-A'], { cwd: work });
      await git.run(['commit', '-q', '-m', 'change'], { cwd: work, env: ident });
      await git.run(['push', '-q', url, 'main'], { cwd: work });
    },
  };
}
const agentConfig = (name: string) =>
  JSON.stringify({
    agentCard: {
      name,
      description: `The ${name}`,
      skills: [{ id: name, name, description: `Does the ${name}'s work` }],
    },
    claude: { model: 'm' },
  });
const packText = (name: string, agentsUrl: string) => `
name: ${name}
version: 0.1.0
description: A pack called ${name}.
engine: ">=0.1.0"
orchestrator: planner
agents:
  planner:
    git: "${slash(agentsUrl)}@main#agents/planner"
`;

let home: string;
let krama: Krama;
let repo: Awaited<ReturnType<typeof remote>>;
const apps: Record<string, FastifyInstance> = {};

const principalOf = (name: string, orgId: OrgId): Principal => ({
  id: `u_${name}`,
  name,
  memberships: [{ orgId, roles: ['admin'] }],
  permissions: [],
});
const as = async (name: string, orgId: OrgId) => {
  const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
  apps[name] = await buildApi({
    krama,
    config,
    validateResponses: true,
    autoStartRuns: false,
    principal: principalOf(name, orgId),
  });
  await apps[name]!.ready();
};
const call = (
  who: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  apps[who]!.inject({
    method,
    url: `${V1}${path}`,
    headers: { authorization: `Bearer ${TOKEN}`, ...headers },
    ...(body !== undefined ? { payload: body as object } : {}),
  });

async function finished(who: string, res: { statusCode: number; json(): unknown }) {
  expect(res.statusCode).toBe(202);
  const op = operation.parse(res.json());
  // An install reads a repository with git: seconds here, much longer on a busy Windows runner.
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    const cur = operation.parse((await call(who, 'GET', `/operations/${op.id}`)).json());
    if (cur.status === 'succeeded' || cur.status === 'failed') return cur as Operation;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('the operation did not finish');
}

/** Installs the pack at `path` of the repository, in the organisation `who` acts in. */
async function install(who: string, path: string) {
  const op = await finished(
    who,
    await call(who, 'POST', '/packs/preview', { source: { url: repo.url, ref: 'main', path } }),
  );
  expect(op.status).toBe('succeeded');
  const p = packPreview.parse(op.result);
  const res = await call(
    who,
    'POST',
    '/packs',
    {
      previewId: p.previewId,
      manifestDigest: p.manifestDigest,
      consent: { granted: p.permissions.map((x) => x.id), declined: [] },
    },
    { 'idempotency-key': `k-${who}-${path}` },
  );
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; source: { sha: string } };
}

beforeAll(async () => {
  if (!hasGit) return;
  repo = await remote();
  await repo.commit({
    'agents/planner/config.json': agentConfig('planner'),
    'alpha/krama-pack.yaml': packText('alpha', 'AGENTS'),
    'beta/krama-pack.yaml': packText('beta', 'AGENTS'),
  });
  // The packs name the agents' repository, which is this one.
  await repo.commit({
    'alpha/krama-pack.yaml': packText('alpha', repo.url),
    'beta/krama-pack.yaml': packText('beta', repo.url),
  });
  home = tmp();
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  // The demo pack ships with the build: every organisation can run it, and none can change it.
  krama = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    backends,
    engineVersion: '0.3.0',
    sources: { git },
    // A server with several organisations is shared: its own runner uses no subscription login, so the orchestrator is the
    // scripted demo agent rather than the default Claude one.
    policy: {
      defaultOrchestrator: { definitionId: 'orchestrator/default', backend: 'a2a-demo' },
    },
  });
  await krama.orgs.add({ id: ORG_A, name: 'A', createdAt: '2026-12-16T00:00:00.000Z' });
  await krama.orgs.add({ id: ORG_B, name: 'B', createdAt: '2026-12-16T00:00:01.000Z' });
  // Placement refuses a run no runner can take: both organisations' agents run on this machine.
  await krama.runners.attachInProcess(ORG_A);
  await krama.runners.attachInProcess(ORG_B);
  await as('a', ORG_A);
  await as('b', ORG_B);
  await as('local', ORG_LOCAL);
}, 60_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 10 }));
});

describe.skipIf(!hasGit)('two organisations on one server', { timeout: 120_000 }, () => {
  it('each installs a pack from git, into its own registry and its own mirror', async () => {
    const a = await install('a', 'alpha');
    const b = await install('b', 'beta');
    expect(a.id).toBe('pack_alpha');
    expect(b.id).toBe('pack_beta');

    const ids = async (who: string) =>
      ((await call(who, 'GET', '/packs')).json() as { items: { id: string }[] }).items.map(
        (p) => p.id,
      );
    // What ships with the build is in every organisation; what an organisation installed is in that one only.
    const installed = async (who: string) => (await ids(who)).filter((id) => id !== DEMO_PACK.id);
    expect(await ids('a')).toContain(DEMO_PACK.id);
    expect(await installed('a')).toEqual(['pack_alpha']);
    expect(await installed('b')).toEqual(['pack_beta']);
    expect(await installed('local')).toEqual([]);
    expect((await call('a', 'GET', '/packs/pack_beta')).statusCode).toBe(404);
    expect((await call('b', 'GET', '/packs/pack_alpha')).statusCode).toBe(404);
    expect((await call('b', 'GET', '/packs/pack_alpha/manifest')).statusCode).toBe(404);

    // The registries, the mirrors and the work trees are in each organisation's own place, and not shared:
    // both installed from the same remote, and each has a mirror of it.
    for (const org of [ORG_A, ORG_B]) {
      expect(existsSync(join(orgStorePath(home, org, 'packs'), 'registry.json'))).toBe(true);
      expect(
        readdirSync(join(orgStorePath(home, org, 'sources'), 'mirrors')).length,
      ).toBeGreaterThan(0);
      expect(existsSync(join(orgStorePath(home, org, 'sources'), 'lock.json'))).toBe(true);
    }
    expect(existsSync(join(orgStorePath(home, ORG_LOCAL, 'sources'), 'lock.json'))).toBe(false);
    const lockOf = async (org: OrgId) =>
      Object.keys(await (await krama.sourcesFor(org)).lockfile());
    expect((await lockOf(ORG_A)).every((k) => k.includes('alpha') || k.includes('agents'))).toBe(
      true,
    );
    expect((await lockOf(ORG_B)).some((k) => k.includes('alpha'))).toBe(false);
    expect(await krama.forOrg(ORG_A).ports.packs.get('pack_beta')).toBeUndefined();
    expect((await krama.forOrg(ORG_B).ports.packs.get('pack_beta'))?.id).toBe('pack_beta');
  });

  it('each runs its own pack, stores its own artifacts and reads its own transcript', async () => {
    const runIn = async (who: string, packId: string) => {
      const res = await call(who, 'POST', '/runs', { packId, input: { text: `run of ${who}` } });
      expect(res.body).toContain('"id"');
      expect(res.statusCode).toBe(201);
      return res.json() as { id: string };
    };
    const runA = await runIn('a', DEMO_PACK.id);
    const runB = await runIn('b', DEMO_PACK.id);
    // A pack the other organisation installed cannot be run.
    expect(
      (await call('b', 'POST', '/runs', { packId: 'pack_alpha', input: { text: 'x' } })).statusCode,
    ).toBe(404);
    expect((await call('a', 'GET', `/runs/${runB.id}`)).statusCode).toBe(404);

    // Artifacts: the bytes are under each organisation's own directory, and each is unreachable from the other.
    const put = (org: OrgId, runId: string, text: string) =>
      krama.forOrg(org).ports.artifacts.put({
        runId,
        name: 'notes.md',
        type: 'doc',
        mediaType: 'text/markdown',
        producer: { type: 'user', id: 'u_x' },
        bytes: new TextEncoder().encode(text),
      });
    const artA = await put(ORG_A, runA.id, 'the same notes');
    const artB = await put(ORG_B, runB.id, 'the same notes');
    expect(artA.sha256).toBe(artB.sha256);
    const blobFiles = (org: OrgId) =>
      readdirSync(orgStorePath(home, org, 'artifacts'), { recursive: true }) as string[];
    expect(blobFiles(ORG_A).some((f) => f.endsWith(artA.sha256))).toBe(true);
    expect(blobFiles(ORG_B).some((f) => f.endsWith(artB.sha256))).toBe(true);
    expect((await call('a', 'GET', `/artifacts/${artA.id}`)).statusCode).toBe(200);
    expect((await call('b', 'GET', `/artifacts/${artA.id}`)).statusCode).toBe(404);
    expect((await call('b', 'GET', `/artifacts/${artA.id}/content`)).statusCode).toBe(404);
    const ranged = await call('a', 'GET', `/artifacts/${artA.id}/content`, undefined, {
      range: 'bytes=4-8',
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.body).toBe('same ');

    // Transcript: a body too large to keep inline, identical in both organisations, is two blobs.
    const big = 'y'.repeat(40_000);
    for (const [org, runId, who] of [
      [ORG_A, runA.id, 'A'],
      [ORG_B, runB.id, 'B'],
    ] as const) {
      const t = krama.transcripts.forOrg(org);
      await t.record({
        runId,
        actor: { type: 'user', id: 'u_x' },
        kind: 'message.user',
        source: 'api',
        sourceEventId: 'm1',
        payload: { text: `only ${who} says this` },
      });
      await t.record({
        runId,
        actor: { type: 'user', id: 'u_x' },
        kind: 'message.agent',
        source: 'api',
        sourceEventId: 'm2',
        payload: { text: big },
      });
      await t.closeRun(runId);
    }
    type Rec = { payload?: { text?: string }; blob?: { sha256: string } };
    const read = async (who: string, runId: string) =>
      (await call(who, 'GET', `/runs/${runId}/transcript`)).json() as { items: Rec[] };
    const seenA = await read('a', runA.id);
    const seenB = await read('b', runB.id);
    expect(seenA.items.some((r) => r.payload?.text === 'only A says this')).toBe(true);
    expect(JSON.stringify(seenA).includes('only B')).toBe(false);
    expect(seenB.items.some((r) => r.payload?.text === 'only B says this')).toBe(true);
    expect(JSON.stringify(seenB).includes('only A')).toBe(false);
    expect((await call('b', 'GET', `/runs/${runA.id}/transcript`)).statusCode).toBe(404);
    expect((await call('a', 'GET', `/runs/${runA.id}/transcript/verify`)).statusCode).toBe(200);

    const sha = seenA.items.find((r) => r.blob)!.blob!.sha256;
    expect(seenB.items.find((r) => r.blob)!.blob!.sha256).toBe(sha);
    const blobs = (org: OrgId) =>
      readdirSync(orgStorePath(home, org, 'audit-blobs'), { recursive: true }) as string[];
    expect(blobs(ORG_A).filter((f) => f.endsWith(sha))).toHaveLength(1);
    expect(blobs(ORG_B).filter((f) => f.endsWith(sha))).toHaveLength(1);
    expect((await call('a', 'GET', `/runs/${runA.id}/transcript/blobs/${sha}`)).statusCode).toBe(
      200,
    );
    expect((await call('b', 'GET', `/runs/${runA.id}/transcript/blobs/${sha}`)).statusCode).toBe(
      404,
    );
    // The control chains are kept apart too: A's install is on A's chain only.
    const control = async (org: OrgId) => await krama.forOrg(org).ports.ledger!.read('control');
    expect((await control(ORG_A)).some((r) => JSON.stringify(r).includes('alpha'))).toBe(true);
    expect((await control(ORG_B)).some((r) => JSON.stringify(r).includes('alpha'))).toBe(false);
  });

  it('keeps event streams apart and does not let a ticket cross', async () => {
    await krama.forOrg(ORG_A).ports.events.append({
      type: 'run.created',
      subject: { type: 'run', id: 'run_secretA' },
      runId: 'run_secretA' as never,
      data: {},
    });
    const page = async (who: string) =>
      (await call(who, 'GET', '/events?after=0', undefined, { accept: 'application/json' })).body;
    expect((await page('a')).includes('run_secretA')).toBe(true);
    expect((await page('b')).includes('run_secretA')).toBe(false);
    // A ticket carries only the memberships of the organisation it was asked for in.
    const ticket = (await call('a', 'POST', '/events/tickets')).json() as { ticket: string };
    const crossed = await apps['b']!.inject({
      method: 'GET',
      url: `${V1}/events?after=0&ticket=${ticket.ticket}`,
      headers: { accept: 'application/json', 'x-krama-org': ORG_B },
    });
    expect(crossed.statusCode).toBeGreaterThanOrEqual(400);
    expect(crossed.body.includes('run_secretA')).toBe(false);
  });

  it('refuses an organisation the server does not know, and makes nothing on disk for it', async () => {
    const stranger = 'org_strangerX' as OrgId;
    expect(() => krama.forOrg(stranger)).toThrow(/does not know organisation org_strangerX/);
    expect(() => krama.tenant.transcript!.forOrg(stranger)).toThrow(/does not know/);
    await expect(krama.packsFor(stranger)).rejects.toMatchObject({ code: 'org_unavailable' });
    await expect(krama.sourcesFor(stranger)).rejects.toMatchObject({ code: 'org_unavailable' });
    expect(existsSync(join(home, 'orgs', stranger))).toBe(false);
    await as('stranger', stranger);
    expect((await call('stranger', 'GET', '/runs')).statusCode).toBe(404);
    expect(existsSync(join(home, 'orgs', stranger))).toBe(false);
  });
});
