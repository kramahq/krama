import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  ORG_LOCAL,
  type OrgUsage,
  type Principal,
  type Run,
} from '@kramahq/contract';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMemoryPipe } from '@kramahq/runner-link';
import {
  buildApi,
  createKrama,
  loadConfig,
  policyFromEnv,
  resolvePolicy,
  type Krama,
} from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const V1 = API_BASE_PATH;
const ACME = 'org_acme';

let home: string;
let krama: Krama;
const apps: Record<string, FastifyInstance> = {};
/** Orchestrators are replaced by a note of which runs were handed to them. */
const started: string[] = [];

const serve = async (name: string, principal?: Principal, env: Record<string, string> = {}) => {
  const config = loadConfig({
    argv: ['--home', home, '--token', TOKEN, '--port', '0'],
    env,
  });
  apps[name] = await buildApi({
    krama,
    config,
    validateResponses: true,
    autoStartRuns: false,
    ...(principal ? { principal } : {}),
  });
  await apps[name]!.ready();
};

const call = (
  who: string,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  o: { body?: unknown; org?: string } = {},
) =>
  apps[who]!.inject({
    method,
    url: `${V1}${path}`,
    headers: { ...auth, ...(o.org ? { 'x-krama-org': o.org } : {}) },
    ...(o.body !== undefined ? { payload: o.body as object } : {}),
  });

const person = (id: string, roles: Principal['memberships'][number]['roles']): Principal => ({
  id,
  name: id,
  memberships: [{ orgId: ACME, roles }],
  permissions: [],
});

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-quotas-'));
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    backends,
    // A server with several organisations is shared: its own runner uses no subscription login, so the orchestrator is the
    // scripted demo agent rather than the default Claude one.
    policy: {
      quotas: { defaults: { runsPerDay: 100 } },
      defaultOrchestrator: { definitionId: 'orchestrator/default', backend: 'a2a-demo' },
    },
    // Placement refuses a run no runner can take; Acme's agents run on this machine.
    inProcessOrgs: [ACME],
  });
  vi.spyOn(krama.runner, 'start').mockImplementation(async (id) => void started.push(id));
  await krama.orgs.add({ id: ACME, name: 'Acme', createdAt: '2030-01-01T00:00:00.000Z' });
  await serve('local');
  await serve('acme-admin', person('u_admin', ['admin']));
  await serve('acme-requester', person('u_req', ['requester']));
  await serve('operator', person('u_boss', ['viewer']), { KRAMA_PLATFORM_ADMINS: 'u_boss' });
}, 60_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  rmSync(home, { recursive: true, force: true });
});

const newRun = (who: string, org?: string) =>
  call(who, 'POST', '/runs', {
    body: { packId: DEMO_PACK.id, input: { text: 'hello' } },
    ...(org ? { org } : {}),
  });

describe('usage and limits API', () => {
  it('shows an organisation administrator its own usage, and nobody else', async () => {
    const res = await call('acme-admin', 'GET', `/orgs/${ACME}/usage`);
    expect(res.statusCode).toBe(200);
    const usage = res.json<OrgUsage>();
    expect(usage).toMatchObject({
      orgId: ACME,
      canEdit: false,
      // The deployment's default applies to a hosted organisation, and nothing else is limited.
      limits: { runsPerDay: 100, concurrentRuns: null, runners: null },
      overrides: {},
      usage: { concurrentRuns: 0, runsPerDay: 0, storageBytes: 0, runners: 0 },
      queuedRuns: 0,
      storageCovers: ['artifacts', 'snapshots'],
    });
    expect((await call('acme-requester', 'GET', `/orgs/${ACME}/usage`)).statusCode).toBe(403);
    // An administrator of another organisation cannot read it either.
    expect((await call('acme-admin', 'GET', `/orgs/${ORG_LOCAL}/usage`)).statusCode).toBe(403);
    expect((await call('acme-admin', 'GET', '/orgs/org_nowhere/usage')).statusCode).toBe(404);
  });

  it('leaves the local organisation unlimited, and lets the local token see and set it', async () => {
    const res = await call('local', 'GET', `/orgs/${ORG_LOCAL}/usage`);
    const usage = res.json<OrgUsage>();
    expect(usage.canEdit).toBe(true);
    expect(usage.limits).toEqual({
      concurrentRuns: null,
      runsPerDay: null,
      sandboxMinutesPerMonth: null,
      storageBytes: null,
      runners: null,
    });
  });

  it('lets only a platform administrator set limits', async () => {
    const body = { limits: { concurrentRuns: 1 } };
    expect((await call('acme-admin', 'PUT', `/orgs/${ACME}/quotas`, { body })).statusCode).toBe(
      403,
    );
    // Naming the person in the policy is enough, whatever role they hold.
    const res = await call('operator', 'PUT', `/orgs/${ACME}/quotas`, { body });
    expect(res.statusCode).toBe(200);
    expect(res.json<OrgUsage>()).toMatchObject({
      canEdit: true,
      limits: { concurrentRuns: 1, runsPerDay: 100 },
      overrides: { concurrentRuns: 1 },
    });
    const bad = await call('operator', 'PUT', `/orgs/${ACME}/quotas`, {
      body: { limits: { concurrentRuns: -3 } },
    });
    expect(bad.statusCode).toBe(422);
  });

  it('queues a run over the limit in the organisation it belongs to, and starts it when one finishes', async () => {
    started.length = 0;
    const first = (await newRun('acme-admin', ACME)).json<Run>();
    const second = await newRun('acme-admin', ACME);
    expect(second.statusCode).toBe(201);
    const queued = second.json<Run>();
    expect(first.status).toBe('planning');
    expect(queued).toMatchObject({ status: 'queued' });
    expect(queued.statusReason).toBe(
      'Your organisation is at its limit of 1 active run; this one starts when one finishes.',
    );
    // Another organisation's slot is its own.
    expect((await newRun('local')).json<Run>().status).toBe('planning');

    const usage = (await call('acme-admin', 'GET', `/orgs/${ACME}/usage`)).json<OrgUsage>();
    expect(usage.queuedRuns).toBe(1);
    expect(usage.usage).toMatchObject({ concurrentRuns: 1, runsPerDay: 2 });

    const stop = await call('acme-admin', 'POST', `/runs/${first.id}/stop`, {
      org: ACME,
      body: {},
    });
    expect(stop.statusCode).toBe(200);
    await krama.forOrg(ACME).runs.settled();
    const after = await call('acme-admin', 'GET', `/runs/${queued.id}`, { org: ACME });
    expect(after.json<Run>().status).toBe('planning');
    expect(started).toContain(queued.id);
  });

  it('refuses a run over a hard limit with the quota_exceeded code and a plain message', async () => {
    await call('operator', 'PUT', `/orgs/${ACME}/quotas`, {
      body: { limits: { runsPerDay: 3 } },
    });
    const ok = await newRun('acme-admin', ACME); // the third of the day
    expect(ok.statusCode).toBe(201);
    const res = await newRun('acme-admin', ACME);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      code: 'quota_exceeded',
      status: 403,
      errors: [{ field: 'quota.runsPerDay' }],
    });
    expect(res.json().detail).toContain('limit of 3 runs a day');
  });

  it('refuses an upload when the organisation has no storage left', async () => {
    await call('operator', 'PUT', `/orgs/${ACME}/quotas`, {
      body: { limits: { storageBytes: 10 } },
    });
    await krama.forOrg(ACME).ports.store.counters.add('storage.bytes', 10);
    const res = await apps['acme-admin']!.inject({
      method: 'POST',
      url: `${V1}/artifacts?type=input`,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-krama-org': ACME,
        'x-krama-filename': 'notes.txt',
        'content-type': 'text/plain',
      },
      payload: 'hello',
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'quota_exceeded' });
  });

  it('turns a runner away over the organisation limit, at the hub', async () => {
    await call('operator', 'PUT', `/orgs/${ACME}/quotas`, { body: { limits: { runners: 0 } } });
    const pipe = createMemoryPipe();
    krama.runners.hub.accept(pipe.b, { orgId: ACME, runnerId: 'rnr_x', kind: 'client' });
    // The answer reads the organisation's limits, so it takes a moment; the runner is turned away with the reason.
    const reason = await new Promise<string | undefined>((resolve) =>
      pipe.b.onClose((r) => resolve(r)),
    );
    expect(reason).toContain('quota_exceeded');
    expect(reason).toContain('limit of 0 connected runners');
  });
});

describe('default limits in the policy', () => {
  it('come from the policy file and the environment, quota by quota, and name who may set limits', () => {
    const fromFile = { quotas: { concurrentRuns: 5, runsPerDay: 50 }, platformAdmins: ['a@x.io'] };
    const fromEnv = policyFromEnv({
      KRAMA_QUOTA_CONCURRENT_RUNS: '8',
      KRAMA_QUOTA_STORAGE_BYTES: '1000000',
      KRAMA_PLATFORM_ADMINS: 'u_one, u_two',
    });
    const policy = resolvePolicy(fromFile, fromEnv);
    expect(policy.engine.quotas).toEqual({
      defaults: { concurrentRuns: 8, runsPerDay: 50, storageBytes: 1_000_000 },
    });
    expect(policy.platformAdmins).toEqual(['u_one', 'u_two']);
    expect(resolvePolicy().engine.quotas).toBeUndefined();
    expect(() => policyFromEnv({ KRAMA_QUOTA_RUNNERS: 'many' })).toThrow(/quotas/);
  });
});
