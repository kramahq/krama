/**
 * The git home through the API, against the real composition: only an administrator names a repository, anyone who
 * authors sees it and may push, a viewer does not, no answer or record holds a credential, and organisations never see
 * each other's repositories. The flows that commit and push run real git and are in `git-home.test.ts` and
 * `studio-home.test.ts`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  type GitHome,
  type GitHomeContents,
  type GitHomeRepository,
  type OrgId,
  type Principal,
} from '@kramahq/contract';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';

const TOKEN = 'test-token-0123456789abcdef';
const ORG_A = 'org_homeAaaa' as OrgId;
const ORG_B = 'org_homeBbbb' as OrgId;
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

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama home api '));
  krama = await createKrama({
    home,
    packs: [],
    definitions: [],
    backends: BackendRegistry.withBuiltins(),
    engineVersion: '0.3.0',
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
  for (const app of Object.values(apps)) await app.close();
  await krama?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

const URL_A = 'https://git.acme.example/acme/krama-home.git';

describe('the git home through the API', () => {
  it('starts with no repository, and says who may change that', async () => {
    expect((await call<GitHome>('ann', 'GET', '/git-home')).body).toEqual({
      repositories: [],
      canEdit: true,
    });
    expect((await call<GitHome>('art', 'GET', '/git-home')).body.canEdit).toBe(false);
    expect((await call('vic', 'GET', '/git-home')).status).toBe(403);
  });

  it('lets only an administrator name a repository, and records it', async () => {
    const body = { url: URL_A, branch: 'main' };
    expect((await call('art', 'PUT', '/git-home/repositories/main', body)).status).toBe(403);
    expect((await call('vic', 'PUT', '/git-home/repositories/main', body)).status).toBe(403);
    const made = await call<GitHomeRepository>('ann', 'PUT', '/git-home/repositories/main', body);
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({
      name: 'main',
      url: URL_A,
      branch: 'main',
      default: true,
      push: { state: 'empty', ahead: 0 },
      updatedBy: 'u_ann',
    });
    // An author sees it, and may ask for the push; with nothing committed there is nothing to send.
    expect((await call<GitHome>('art', 'GET', '/git-home')).body.repositories).toHaveLength(1);
    const pushed = await call<GitHomeRepository>('art', 'POST', '/git-home/repositories/main/push');
    expect(pushed.status).toBe(200);
    expect(pushed.body.push.state).toBe('empty');
    expect((await call('vic', 'POST', '/git-home/repositories/main/push')).status).toBe(403);
    const audit = await call<{ items: { action: string }[] }>(
      'ann',
      'GET',
      '/audit?action=git_home&limit=50',
    );
    expect(audit.body.items.map((e) => e.action)).toContain('git_home.repository_set');
  });

  it('refuses an address with a credential in it, and a secret that does not exist, and says neither back', async () => {
    const secret = 'tok_0a1b2c3d4e5f60718293a4b5c6d7e8f9';
    const withToken = await call<{ detail?: string }>(
      'ann',
      'PUT',
      '/git-home/repositories/other',
      {
        url: `https://ann:${secret}@git.acme.example/acme/other.git`,
      },
    );
    expect(withToken.status).toBe(422);
    expect(JSON.stringify(withToken.body)).toMatch(/Take it out of the address/);
    const noSecret = await call('ann', 'PUT', '/git-home/repositories/other', {
      url: 'https://git.acme.example/acme/other.git',
      credential: 'no-such-secret',
    });
    expect(noSecret.status).toBe(422);
    expect(
      (await call('ann', 'PUT', '/git-home/repositories/Not_A_Name', { url: URL_A })).status,
    ).toBe(404);
    // A real secret is named, and only named.
    expect(
      (await call('ann', 'POST', '/secrets', { name: 'git-token', kind: 'other', value: secret }))
        .status,
    ).toBeLessThan(300);
    const named = await call<GitHomeRepository>('ann', 'PUT', '/git-home/repositories/other', {
      url: 'https://git.acme.example/acme/other.git',
      credential: 'git-token',
    });
    expect(named.status).toBe(200);
    expect(named.body.credential).toBe('git-token');
    expect(said.join('\n')).not.toContain(secret);
    expect(readFileSync(join(home, 'orgs', ORG_A, 'git-home', 'home.json'), 'utf8')).not.toContain(
      secret,
    );
    expect((await call('art', 'DELETE', '/git-home/repositories/other')).status).toBe(403);
    expect((await call('ann', 'DELETE', '/git-home/repositories/other')).status).toBe(204);
    expect((await call('ann', 'DELETE', '/git-home/repositories/other')).status).toBe(404);
  });

  it('answers for the agents and packs of the git home to the authors of its own organisation only', async () => {
    const contents = await call<GitHomeContents>(
      'art',
      'GET',
      '/git-home/repositories/main/contents',
    );
    expect(contents.status).toBe(200);
    expect(contents.body).toEqual({ repository: 'main', agents: [], packs: [] });
    expect((await call('vic', 'GET', '/git-home/repositories/main/contents')).status).toBe(403);
    expect((await call('bea', 'GET', '/git-home/repositories/main/contents')).status).toBe(404);
    const id = 'h-0123456789ab';
    for (const [method, path, body] of [
      ['GET', `/git-home/agents/${id}`, undefined],
      ['PUT', `/git-home/agents/${id}`, { expectedSha: '0123456789' }],
      ['POST', `/git-home/agents/${id}/update`, {}],
      ['DELETE', `/git-home/agents/${id}`, undefined],
      ['GET', '/git-home/agents/not-an-agent-id', undefined],
      ['DELETE', '/git-home/repositories/main/packs/newsroom', undefined],
      ['DELETE', '/git-home/repositories/main/packs/Not_A_Pack', undefined],
    ] as const) {
      expect((await call('art', method, path, body)).status, `${method} ${path}`).toBe(404);
      expect((await call('vic', method, path, body)).status, `${method} ${path}`).toBe(403);
    }
  });

  it('keeps each organisation`s repositories to itself', async () => {
    expect((await call<GitHome>('bea', 'GET', '/git-home')).body.repositories).toEqual([]);
    expect((await call('bea', 'POST', '/git-home/repositories/main/push')).status).toBe(404);
    expect((await call('bea', 'DELETE', '/git-home/repositories/main')).status).toBe(404);
    // The same name and the same address in another organisation are another repository.
    const theirs = await call<GitHomeRepository>('bea', 'PUT', '/git-home/repositories/main', {
      url: URL_A,
      branch: 'theirs',
    });
    expect(theirs.status).toBe(200);
    expect((await call<GitHome>('ann', 'GET', '/git-home')).body.repositories[0]!.branch).toBe(
      'main',
    );
  });
});
