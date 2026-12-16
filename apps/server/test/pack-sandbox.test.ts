/**
 * The sandbox setting of a pack: who may change it, that it is Krama's record and not the pack's, that it survives a
 * restart, and that a run keeps what it was created with.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, ORG_LOCAL, type OrgId, type Pack } from '@kramahq/contract';
import { DEFAULT_RUNNER_SETTINGS, type RunnerSettings } from '@kramahq/engine';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxPlaceOf } from '../src/agents/runners.js';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { PackSandboxService } from '../src/packs/sandbox.js';

const actor = { type: 'user' as const, id: 'u_admin' };

describe('the record of a pack’s sandbox setting', () => {
  const rig = (env: Record<string, string> = {}) => {
    const docs = new Map<OrgId, RunnerSettings>();
    const audited: unknown[] = [];
    const svc = new PackSandboxService({
      env,
      store: {
        forOrg: (org) => ({
          settings: async () => structuredClone(docs.get(org) ?? DEFAULT_RUNNER_SETTINGS),
          putSettings: async (s) => void docs.set(org, structuredClone(s)),
        }),
      },
      record: async (orgId, kind, by, subject, detail) =>
        void audited.push({ orgId, kind, by: by.id, subject, detail }),
    });
    return { svc, audited, docs };
  };
  const pack = (url = 'https://example.com/team.git') =>
    ({ id: 'pack_team', source: { type: 'git', url, ref: 'main', sha: 'a1' } }) as unknown as Pack;

  it('is automatic until an administrator chooses', async () => {
    expect(await rig().svc.settingFor(ORG_LOCAL, pack())).toBe('auto');
  });

  it('is kept per organisation', async () => {
    const { svc } = rig();
    await svc.set(ORG_LOCAL, pack(), 'off', actor);
    expect(await svc.settingFor(ORG_LOCAL, pack())).toBe('off');
    expect(await svc.settingFor('org_other' as OrgId, pack())).toBe('auto');
  });

  it('audits each change with what it was before', async () => {
    const { svc, audited } = rig();
    await svc.set(ORG_LOCAL, pack(), 'off', actor);
    await svc.set(ORG_LOCAL, pack(), 'on', actor);
    expect(audited).toMatchObject([
      { kind: 'pack.sandbox.updated', by: 'u_admin', detail: { setting: 'off', before: 'auto' } },
      { kind: 'pack.sandbox.updated', by: 'u_admin', detail: { setting: 'on', before: 'off' } },
    ]);
  });

  it('is not changed by anything the pack says of itself, or by an update', async () => {
    const { svc } = rig();
    await svc.set(ORG_LOCAL, pack(), 'on', actor);
    const updated = {
      ...pack(),
      version: '9.9.9',
      sandbox: 'off',
      source: { ...pack().source, sha: 'b2' },
    } as unknown as Pack;
    expect(await svc.settingFor(ORG_LOCAL, updated)).toBe('on');
  });

  it('is not inherited by a pack from somewhere else that takes the same id', async () => {
    const { svc } = rig();
    await svc.set(ORG_LOCAL, pack(), 'off', actor);
    expect(await svc.settingFor(ORG_LOCAL, pack('https://example.com/other.git'))).toBe('auto');
  });

  it('goes with the pack when it is uninstalled', async () => {
    const { svc } = rig();
    await svc.set(ORG_LOCAL, pack(), 'off', actor);
    await svc.forget(ORG_LOCAL, 'pack_team');
    expect(await svc.settingFor(ORG_LOCAL, pack())).toBe('auto');
  });

  it('leaves the organisation’s other settings as they were', async () => {
    const { svc, docs } = rig();
    docs.set(ORG_LOCAL, { ...DEFAULT_RUNNER_SETTINGS, enrolmentEnabled: true });
    await svc.set(ORG_LOCAL, pack(), 'off', actor);
    expect(docs.get(ORG_LOCAL)?.enrolmentEnabled).toBe(true);
  });

  it('shows what the setting comes to in each place, a person’s machine keeping its own say', async () => {
    const { svc } = rig();
    await svc.set(ORG_LOCAL, pack(), 'off', actor);
    const v = await svc.view(ORG_LOCAL, pack(), { admin: false });
    expect(v.canChange).toBe(false);
    expect(Object.fromEntries(v.resolves.map((r) => [r.where, r.sandboxed]))).toEqual({
      this_server: false,
      hosted_run: false,
      hosted_shared: false,
      remote_runner: true,
    });
  });

  it('says so when the operator switched the sandbox off on the server', async () => {
    const { svc } = rig({ KRAMA_AGENT_CONFINEMENT: 'off' });
    const v = await svc.view(ORG_LOCAL, pack(), { admin: true });
    expect(v.resolves.find((r) => r.where === 'this_server')).toMatchObject({
      sandboxed: false,
      reason: expect.stringContaining('KRAMA_AGENT_CONFINEMENT') as string,
    });
  });
});

describe('where an agent counts as running', () => {
  const hosted = { runnerId: 'rnr_1', kind: 'hosted' };
  it.each([
    [{ runnerId: 'rnr_inprocess', kind: 'inprocess' }, undefined, 'this_server'],
    [{ runnerId: 'rnr_laptop', kind: 'client' }, undefined, 'remote_runner'],
    [hosted, { runnerId: 'rnr_1' }, 'hosted_run'],
    [hosted, { runnerId: 'rnr_1', tier: 'run' }, 'hosted_run'],
    [hosted, { runnerId: 'rnr_1', tier: 'dense' }, 'hosted_shared'],
    [hosted, { runnerId: 'rnr_2', tier: 'run' }, 'hosted_shared'],
    [hosted, undefined, 'hosted_shared'],
  ])('%o with lease %o is %s', (runner, lease, place) => {
    expect(sandboxPlaceOf(runner, lease)).toBe(place);
  });
});

describe('the API, for a pack loaded with --pack', () => {
  const TOKEN = 'test-token-0123456789abcdef';
  const auth = { authorization: `Bearer ${TOKEN}` };
  const root = mkdtempSync(join(tmpdir(), 'krama pack sandbox '));
  const home = join(root, 'home');
  const dir = join(root, 'team');
  const url = `${API_BASE_PATH}/packs/pack_team/sandbox`;
  let krama: Krama;
  const apps: FastifyInstance[] = [];

  const open = () =>
    createKrama({
      home,
      packs: [],
      packDirs: [dir],
      definitions: [],
      backends: BackendRegistry.withBuiltins(),
      engineVersion: '0.3.0',
    });
  const as = async (roles: string[]) => {
    const app = await buildApi({
      krama,
      config: loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} }),
      validateResponses: true,
      autoStartRuns: false,
      principal: {
        id: `u_${roles.join('')}`,
        name: roles.join(),
        memberships: [{ orgId: 'org_local', roles }],
        permissions: [],
      },
    });
    apps.push(app);
    await app.ready();
    return app;
  };

  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'krama-pack.yaml'),
      `name: team
version: 0.1.0
description: One agent.
engine: ">=0.1.0"
orchestrator: lead
agents:
  lead:
    role: orchestrator
    description: Leads.
    config:
      agentCard: { name: lead, description: Leads }
      claude: { model: m }
`,
    );
    krama = await open();
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled(apps.map((a) => a.close()));
    await krama?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('only an administrator changes it, anybody who sees the pack reads it, and it survives a restart', async () => {
    const viewer = await as(['viewer']);
    const read = await viewer.inject({ method: 'GET', url, headers: auth });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ setting: 'auto', canChange: false });

    for (const roles of [['viewer'], ['operator'], ['author']]) {
      const app = await as(roles);
      const refused = await app.inject({
        method: 'PUT',
        url,
        headers: auth,
        payload: { setting: 'off' },
      });
      expect(refused.statusCode, roles.join()).toBe(403);
    }

    const admin = await as(['admin']);
    const bad = await admin.inject({
      method: 'PUT',
      url,
      headers: auth,
      payload: { setting: 'sometimes' },
    });
    expect(bad.statusCode).toBe(422);
    const set = await admin.inject({
      method: 'PUT',
      url,
      headers: auth,
      payload: { setting: 'off' },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ setting: 'off', canChange: true, updatedBy: 'u_admin' });

    // A run created now keeps it, whatever is chosen afterwards.
    const run = await krama.engine.runs.create(
      { packId: 'pack_team', input: { text: 'hello' } },
      actor,
    );
    expect(run.sandbox).toEqual({ setting: 'off', agents: {} });
    await admin.inject({ method: 'PUT', url, headers: auth, payload: { setting: 'on' } });
    expect((await krama.ports.store.runs.get(run.id))?.value.run.sandbox?.setting).toBe('off');

    await Promise.allSettled(apps.splice(0).map((a) => a.close()));
    await krama.close();
    krama = await open();
    const after = await as(['admin']);
    expect((await after.inject({ method: 'GET', url, headers: auth })).json()).toMatchObject({
      setting: 'on',
    });
  }, 120_000);
});
