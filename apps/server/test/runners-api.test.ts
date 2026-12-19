/**
 * The runner API gaps the Runners pages found (#110): renaming a machine, revoking an enrolment token before it is used,
 * and when a machine was last seen, with its link, session and leases for administrators. Through the HTTP API with the
 * real hub and registry; the runner records are put in the store directly, as attaching is tested elsewhere.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, type Principal } from '@kramahq/contract';
import type { RunnerRecord } from '@kramahq/engine';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}` };
const V1 = API_BASE_PATH;
const ACME = 'org_acme';
const OTHER = 'org_other';
const AT = '2030-01-02T10:00:00.000Z';

let home: string;
let krama: Krama;
const apps: Record<string, FastifyInstance> = {};

const person = (
  id: string,
  roles: Principal['memberships'][number]['roles'],
  orgId: string = ACME,
): Principal => ({
  id,
  name: id,
  memberships: [{ orgId, roles }],
  permissions: [],
});

const serve = async (name: string, principal: Principal) => {
  const config = loadConfig({
    argv: ['--home', home, '--token', TOKEN, '--port', '0', '--public-url', 'https://krama.test'],
    env: {},
  });
  apps[name] = await buildApi({
    krama,
    config,
    validateResponses: true,
    autoStartRuns: false,
    principal,
  });
  await apps[name]!.ready();
};

const call = (
  who: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  path: string,
  body?: unknown,
) =>
  apps[who]!.inject({
    method,
    url: `${V1}${path}`,
    headers: {
      ...auth,
      'x-krama-org': who === 'stranger' ? OTHER : ACME,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: body as object } : {}),
  });

const runner = (id: string, over: Partial<RunnerRecord> = {}): RunnerRecord => ({
  id,
  orgId: ACME,
  name: `machine ${id}`,
  kind: 'client',
  status: 'active',
  attachedVia: 'browser',
  ownerId: 'u_ana',
  createdAt: AT,
  attachedAt: AT,
  ...over,
});

const store = () => krama.identity.runners.forOrg(ACME);
const audit = async () => (await call('admin', 'GET', '/audit?limit=200')).body;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-runners-api-'));
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({ home, packs: [DEMO_PACK], definitions: DEMO_DEFINITIONS, backends });
  await krama.orgs.add({ id: ACME, name: 'Acme', createdAt: '2030-01-01T00:00:00.000Z' });
  await serve('admin', person('u_admin', ['admin']));
  await serve('ana', person('u_ana', ['operator']));
  await serve('bob', person('u_bob', ['operator']));
  await krama.orgs.add({ id: OTHER, name: 'Other', createdAt: '2030-01-01T00:00:00.000Z' });
  await serve('stranger', person('u_stranger', ['admin'], OTHER));
}, 60_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  rmSync(home, { recursive: true, force: true });
});

describe('renaming a machine', () => {
  it('lets its owner and an administrator rename it, shows nobody else it exists, and records who did it', async () => {
    await store().put(runner('rnr_rename1'));
    const mine = await call('ana', 'PATCH', '/runners/rnr_rename1', { name: '  Work laptop ' });
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json()).toMatchObject({ id: 'rnr_rename1', name: 'Work laptop' });
    expect(
      (await call('bob', 'PATCH', '/runners/rnr_rename1', { name: 'Mine now' })).statusCode,
    ).toBe(404);
    const byAdmin = await call('admin', 'PATCH', '/runners/rnr_rename1', { name: 'Ana’s laptop' });
    expect(byAdmin.json().name).toBe('Ana’s laptop');
    expect((await store().get('rnr_rename1'))!.name).toBe('Ana’s laptop');
    const trail = await audit();
    expect(trail).toContain('runner.renamed');
  });

  it('refuses an empty or overlong name, and a revoked machine', async () => {
    await store().put(runner('rnr_rename2'));
    expect((await call('ana', 'PATCH', '/runners/rnr_rename2', { name: '   ' })).statusCode).toBe(
      422,
    );
    expect(
      (await call('ana', 'PATCH', '/runners/rnr_rename2', { name: 'x'.repeat(65) })).statusCode,
    ).toBe(422);
    expect((await call('ana', 'POST', '/runners/rnr_rename2/revoke')).statusCode).toBe(200);
    const late = await call('ana', 'PATCH', '/runners/rnr_rename2', { name: 'Again' });
    expect(late.statusCode).toBe(409);
    expect((await store().get('rnr_rename2'))!.name).toBe('machine rnr_rename2');
  });
});

describe('revoking an enrolment token', () => {
  it('ends a token nobody used, refuses a used one, and is for administrators only', async () => {
    expect(
      (await call('admin', 'PUT', '/runner-settings', { enrolmentEnabled: true })).statusCode,
    ).toBe(200);
    const made = (await call('admin', 'POST', '/runner-enrolments', { label: 'row 3' })).json();
    const other = (await call('admin', 'POST', '/runner-enrolments', {})).json();

    expect((await call('ana', 'POST', `/runner-enrolments/${made.id}/revoke`)).statusCode).toBe(
      403,
    );
    // Another organisation's administrator is told it does not exist.
    expect(
      (await call('stranger', 'POST', `/runner-enrolments/${made.id}/revoke`)).statusCode,
    ).toBe(404);
    expect(
      (await call('stranger', 'PATCH', `/runners/rnr_rename1`, { name: 'Theirs' })).statusCode,
    ).toBe(404);
    const done = await call('admin', 'POST', `/runner-enrolments/${made.id}/revoke`);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ id: made.id, state: 'revoked', revokedBy: 'u_admin' });
    expect(done.body).not.toContain(made.token);
    // Revoking again is not an error, and the token can no longer be spent.
    expect((await call('admin', 'POST', `/runner-enrolments/${made.id}/revoke`)).statusCode).toBe(
      200,
    );
    const digest = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
    expect(
      await krama.identity.runners.spendEnrolment(
        digest(made.token),
        new Date().toISOString(),
        'rnr_x',
      ),
    ).toBeUndefined();

    // A used token: the machine it attached is what to revoke.
    expect(
      await krama.identity.runners.spendEnrolment(
        digest(other.token),
        new Date().toISOString(),
        'rnr_used',
      ),
    ).toBeDefined();
    const used = await call('admin', 'POST', `/runner-enrolments/${other.id}/revoke`);
    expect(used.statusCode).toBe(409);
    expect((await call('admin', 'POST', '/runner-enrolments/ret_nothing/revoke')).statusCode).toBe(
      404,
    );

    const list = (await call('admin', 'GET', '/runner-enrolments')).json().items as {
      id: string;
      state: string;
    }[];
    expect(list.find((t) => t.id === made.id)!.state).toBe('revoked');
    expect(list.find((t) => t.id === other.id)!.state).toBe('used');
    expect(await audit()).toContain('runner.enrolment.revoked');
  });
});

describe('when a machine was last seen', () => {
  it('falls back to the last token time before the hub has seen it', async () => {
    await store().put(runner('rnr_seen0', { lastTokenAt: '2030-01-02T11:00:00.000Z' }));
    const r = (await call('ana', 'GET', '/runners/rnr_seen0')).json();
    expect(r).toMatchObject({ connected: false, lastSeenAt: '2030-01-02T11:00:00.000Z' });
    expect(r.link).toBeUndefined();
  });

  it('keeps when its link went quiet, and shows the link, the waiting and its leases', async () => {
    await store().put(runner('rnr_seen1', { lastTokenAt: '2020-01-02T11:00:00.000Z' }));
    const hub = krama.runners.hub;
    const report = (signal: 'link_up' | 'link_down') =>
      hub.registry.report({ runnerId: 'rnr_seen1', orgId: ACME, signal, kind: 'client' });
    report('link_up');
    hub.place('run_seen1', { runnerId: 'rnr_seen1', orgId: ACME });
    const heard = hub.registry.get('rnr_seen1')!.lastSeen;
    report('link_down');
    // The record is written when the link goes quiet, without waiting for anyone to look.
    await expect
      .poll(async () => (await store().get('rnr_seen1'))!.lastSeenAt)
      .toBe(new Date(heard).toISOString());

    const r = (await call('admin', 'GET', '/runners/rnr_seen1')).json();
    expect(r.lastSeenAt).toBe(new Date(heard).toISOString());
    expect(r.link).toMatchObject({ state: 'disconnected', session: 'ended' });
    expect(Date.parse(r.link.graceEndsAt)).toBeGreaterThan(Date.parse(r.link.since));
    expect(r.runs).toEqual([{ runId: 'run_seen1', lease: 'held' }]);

    // Once the hub forgets it (a restart), the record still says when it was last heard from.
    hub.registry.forget('rnr_seen1');
    const after = (await call('ana', 'GET', '/runners/rnr_seen1')).json();
    expect(after.lastSeenAt).toBe(new Date(heard).toISOString());
    expect(after.link).toBeUndefined();
  });
});
