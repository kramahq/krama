import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, ORG_LOCAL, me, type Principal } from '@kramahq/contract';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const V1 = API_BASE_PATH;

let home: string;
let krama: Krama;
const apps: Record<string, FastifyInstance> = {};

const serve = async (name: string, principal?: Principal) => {
  const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
  apps[name] = await buildApi({
    krama,
    config,
    validateResponses: true,
    autoStartRuns: false,
    ...(principal ? { principal } : {}),
  });
  await apps[name]!.ready();
};

const call = (who: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
  apps[who]!.inject({
    method,
    url: `${V1}${path}`,
    headers: auth,
    ...(body !== undefined ? { payload: body as object } : {}),
  });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-orgs-'));
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({ home, packs: [DEMO_PACK], definitions: DEMO_DEFINITIONS, backends });
  await serve('local');
  await serve('outsider', {
    id: 'u_out',
    name: 'Outsider',
    memberships: [{ orgId: 'org_elsewhere', roles: ['admin'] }],
    permissions: [],
  });
  await serve('nobody', { id: 'u_none', name: 'Nobody', memberships: [], permissions: [] });
}, 60_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  rmSync(home, { recursive: true, force: true });
});

describe('organisations on a local server', () => {
  it('maps the static token to an admin of the built-in organisation', async () => {
    const res = await call('local', 'GET', '/me');
    expect(res.statusCode).toBe(200);
    const body = me.parse(res.json());
    expect(body.orgId).toBe(ORG_LOCAL);
    expect(body.roles).toEqual(['admin']);
    expect(body.organizations).toEqual([{ orgId: ORG_LOCAL, roles: ['admin'] }]);
  });

  it('acts in the caller’s organisation, and knows only the built-in one unless told of another', async () => {
    const created = await call('local', 'POST', '/runs', {
      packId: DEMO_PACK.id,
      input: { text: 'in org_local' },
    });
    expect(created.statusCode).toBe(201);
    const runId = (created.json() as { id: string }).id;
    expect(await krama.forOrg(ORG_LOCAL).ports.store.runs.get(runId)).toBeDefined();
    expect(() => krama.forOrg('org_elsewhere')).toThrow(/does not know organisation org_elsewhere/);

    // An admin of another organisation is an admin there, and sees nothing here.
    const listed = await call('outsider', 'GET', '/runs');
    expect(listed.statusCode).toBe(404);
    expect((await call('outsider', 'GET', `/runs/${runId}`)).statusCode).toBe(404);
    const me = await call('outsider', 'GET', '/me');
    expect(me.statusCode).toBe(200);
    expect((me.json() as { orgId: string }).orgId).toBe('org_elsewhere');
  });

  it('refuses a caller that belongs to no organisation', async () => {
    const res = await call('nobody', 'GET', '/runs');
    expect(res.statusCode).toBe(403);
  });
});
