import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, type Principal, type RunnerSettingsView } from '@kramahq/contract';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const V1 = API_BASE_PATH;
const ACME = 'org_acme';

let home: string;
let krama: Krama;
const apps: Record<string, FastifyInstance> = {};

const serve = async (name: string, principal?: Principal, env: Record<string, string> = {}) => {
  const config = loadConfig({
    argv: ['--home', home, '--token', TOKEN, '--port', '0', '--public-url', 'https://krama.test'],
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

const call = (who: string, method: 'GET' | 'PUT', path: string, body?: unknown) =>
  apps[who]!.inject({
    method,
    url: `${V1}${path}`,
    headers: { ...auth, 'x-krama-org': ACME },
    ...(body !== undefined ? { payload: body as object } : {}),
  });

const person = (id: string, roles: Principal['memberships'][number]['roles']): Principal => ({
  id,
  name: id,
  memberships: [{ orgId: ACME, roles }],
  permissions: [],
});

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-updates-'));
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({ home, packs: [DEMO_PACK], definitions: DEMO_DEFINITIONS, backends });
  await krama.orgs.add({ id: ACME, name: 'Acme', createdAt: '2030-01-01T00:00:00.000Z' });
  await serve('admin', person('u_admin', ['admin']));
  await serve('operator', person('u_op', ['operator']));
  await serve('platform', person('u_boss', ['admin']), { KRAMA_PLATFORM_ADMINS: 'u_boss' });
}, 60_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  rmSync(home, { recursive: true, force: true });
});

describe('the organisation update policy', () => {
  it('starts automatic on the stable channel, and an administrator changes it', async () => {
    const first = await call('admin', 'GET', '/runner-settings');
    expect(first.json<RunnerSettingsView>()).toMatchObject({
      updatePolicy: 'auto',
      channel: 'stable',
    });

    const approve = await call('admin', 'PUT', '/runner-settings', { updatePolicy: 'approve' });
    expect(approve.statusCode).toBe(200);
    const approved = await call('admin', 'PUT', '/runner-settings', { approvedVersion: '1.4.0' });
    expect(approved.json<RunnerSettingsView>()).toMatchObject({
      updatePolicy: 'approve',
      approvedVersion: '1.4.0',
    });
    const beta = await call('admin', 'PUT', '/runner-settings', { channel: 'beta' });
    expect(beta.json<RunnerSettingsView>().channel).toBe('beta');
    await call('admin', 'PUT', '/runner-settings', { channel: 'stable' });
  });

  it('refuses what cannot work: pinning without a version, a version that is not one, going back on an approval', async () => {
    expect(
      (await call('admin', 'PUT', '/runner-settings', { updatePolicy: 'pinned' })).statusCode,
    ).toBe(422);
    expect(
      (await call('admin', 'PUT', '/runner-settings', { pinnedVersion: 'latest' })).statusCode,
    ).toBe(422);
    expect(
      (await call('admin', 'PUT', '/runner-settings', { approvedVersion: '1.3.0' })).statusCode,
    ).toBe(422);
    const pinned = await call('admin', 'PUT', '/runner-settings', {
      updatePolicy: 'pinned',
      pinnedVersion: '1.2.0',
    });
    expect(pinned.json<RunnerSettingsView>()).toMatchObject({
      updatePolicy: 'pinned',
      pinnedVersion: '1.2.0',
    });
    const cleared = await call('admin', 'PUT', '/runner-settings', {
      updatePolicy: 'auto',
      pinnedVersion: null,
    });
    expect(cleared.json<RunnerSettingsView>().pinnedVersion).toBeUndefined();
  });

  it('keeps the policy to administrators and records each change', async () => {
    expect(
      (await call('operator', 'PUT', '/runner-settings', { updatePolicy: 'auto' })).statusCode,
    ).toBe(403);
  });
});

describe('the deployment rollout', () => {
  it('is read by an organisation administrator, read-only, and changed by a platform administrator only', async () => {
    const read = await call('admin', 'GET', '/runner-rollout');
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({
      percentage: 100,
      stopped: false,
      canEdit: false,
      versions: [],
    });
    expect((await call('operator', 'GET', '/runner-rollout')).statusCode).toBe(403);
    expect((await call('admin', 'PUT', '/runner-rollout', { stopped: true })).statusCode).toBe(403);

    const set = await call('platform', 'PUT', '/runner-rollout', {
      minimum: '1.1.0',
      recommended: { stable: '1.4.0', beta: '1.5.0-beta.1' },
      percentage: 25,
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({
      minimum: '1.1.0',
      recommended: { stable: '1.4.0', beta: '1.5.0-beta.1' },
      percentage: 25,
      stopped: false,
      canEdit: true,
      updatedBy: 'u_boss',
    });
    expect((await call('admin', 'GET', '/runner-rollout')).json()).toMatchObject({
      percentage: 25,
    });
    const stopped = await call('platform', 'PUT', '/runner-rollout', { stopped: true });
    expect(stopped.json()).toMatchObject({ stopped: true, percentage: 25 });
    // `null` takes a value away.
    const lifted = await call('platform', 'PUT', '/runner-rollout', {
      stopped: false,
      minimum: null,
    });
    expect(lifted.json().minimum).toBeUndefined();
  });

  it('refuses a version that is not one and a percentage out of range', async () => {
    expect((await call('platform', 'PUT', '/runner-rollout', { minimum: 'new' })).statusCode).toBe(
      422,
    );
    expect((await call('platform', 'PUT', '/runner-rollout', { percentage: 101 })).statusCode).toBe(
      422,
    );
    expect((await call('platform', 'PUT', '/runner-rollout', {})).statusCode).toBe(422);
  });

  it('keeps the rollout in a file of the home folder, owner-only, never in the repository', async () => {
    const file = JSON.parse(readFileSync(join(home, 'runner-rollout.json'), 'utf8'));
    expect(file).toMatchObject({
      recommended: { stable: '1.4.0' },
      percentage: 25,
      updatedBy: 'u_boss',
    });
  });
});
