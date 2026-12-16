import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, ORG_LOCAL, type OrgSandboxes, type Principal } from '@kramahq/contract';
import {
  COUNTER,
  type PoolObservation,
  type RunnerLease,
  type RunnerProvisioner,
  type RunnerRequest,
} from '@kramahq/engine';
import { LinkedRunner } from '@kramahq/runner-core';
import { memoryConnector } from '@kramahq/runner-link';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HostedRunners } from '../src/agents/hosted.js';
import { readHostedConfig, type HostedConfig } from '../src/agents/hosted-config.js';
import { createAgentRunners, type AgentRunners } from '../src/agents/runners.js';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const V1 = API_BASE_PATH;
const ACME = 'org_acme';
const GLOBEX = 'org_globex';

// ---- HostedRunners: which tier, whose organisation, how a shared sandbox is given back ----------------------------------

class Fake implements RunnerProvisioner {
  readonly kind = 'fake';
  acquired: RunnerRequest[] = [];
  released: RunnerLease[] = [];
  /** What it answers to a dense request: a place, or (full) a sandbox of the run's own. */
  full = false;
  async acquire(r: RunnerRequest): Promise<RunnerLease> {
    this.acquired.push(r);
    const dense = r.tier === 'dense' && !this.full;
    return {
      runnerId: dense ? `rnr_dense_${r.orgId}` : `rnr_h_${r.runId}`,
      orgId: r.orgId,
      runId: r.runId,
      placement: 'hosted',
      provisioner: 'fake',
      handle: `${r.orgId}/${r.runId}`,
      acquiredAt: new Date().toISOString(),
      ...(dense ? { tier: 'dense' as const } : {}),
    };
  }
  async release(l: RunnerLease): Promise<void> {
    this.released.push(l);
  }
}

describe('HostedRunners and the dense tier', () => {
  const rig = (tiers: Record<string, 'run' | 'dense'>) => {
    const p = new Fake();
    const events: string[] = [];
    const shared: string[] = [];
    const h = new HostedRunners({
      provisioner: p,
      orgId: ORG_LOCAL,
      isHosted: async () => true,
      isRunOver: async () => true,
      tierOf: (org) => tiers[org] ?? 'run',
      onStart: (e) => events.push(`${e.orgId}:${e.requested}->${e.granted}`),
      releaseShared: async (l) => void shared.push(`${l.orgId}/${l.runId}@${l.runnerId}`),
      sweepEveryMs: 0,
    });
    return { p, h, events, shared };
  };

  it('asks for the tier the organisation’s policy chose, per organisation, and for nothing special by default', async () => {
    const { p, h, events } = rig({ [ACME]: 'dense' });
    await h.acquire('run_1', ACME);
    await h.acquire('run_2', GLOBEX);
    await h.acquire('run_3');
    expect(p.acquired.map((r) => [r.orgId, r.tier])).toEqual([
      [ACME, 'dense'],
      [GLOBEX, undefined],
      [ORG_LOCAL, undefined],
    ]);
    expect(events).toEqual([`${ACME}:dense->dense`, `${GLOBEX}:run->run`, `${ORG_LOCAL}:run->run`]);
  });

  it('says when a full dense tier gave the run a sandbox of its own, and leaves that one to be removed as usual', async () => {
    const { p, h, events, shared } = rig({ [ACME]: 'dense' });
    p.full = true;
    await h.acquire('run_1', ACME);
    expect(events).toEqual([`${ACME}:dense->run`]);
    await h.release('run_1');
    expect(shared).toEqual([]);
    expect(p.released.map((l) => l.runId)).toEqual(['run_1']);
  });

  it('stops a run in a dense sandbox before giving its place back, without removing the sandbox of the others', async () => {
    const { p, h, shared } = rig({ [ACME]: 'dense' });
    await h.acquire('run_1', ACME);
    await h.acquire('run_2', ACME);
    await h.release('run_1');
    expect(shared).toEqual([`${ACME}/run_1@rnr_dense_${ACME}`]);
    expect(p.released.map((l) => l.runId)).toEqual(['run_1']);
    expect(await h.leaseOf('run_2')).toMatchObject({ tier: 'dense' });
  });
});

// ---- the dense runner in the hub: serves the runs placed on it and no other -----------------------------------------------

describe('a dense sandbox in the runner hub', () => {
  let runners: AgentRunners | undefined;
  const dirs: string[] = [];
  const sandboxes: LinkedRunner[] = [];
  afterEach(async () => {
    await runners?.close();
    runners = undefined;
    for (const s of sandboxes.splice(0)) await s.shutdown();
    for (const d of dirs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('joins as the organisation, takes the runs placed on it, is told to clean one run, and stays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'krama dense '));
    dirs.push(dir);
    const releasedPlaces: string[] = [];
    runners = createAgentRunners({
      orgId: ACME,
      backends: new BackendRegistry(),
      runtime: {
        ids: { next: (p) => `${p}_1` },
        clock: { now: () => new Date() },
        secrets: { resolve: async () => undefined },
        dataDir: dir,
      },
      endpoints: () => ({}),
      events: () => undefined,
      secretStore: async () => undefined,
      hosted: {
        tierOf: () => 'dense',
        provisioner: ({ tokens, connections }) => ({
          kind: 'fake',
          async acquire(r) {
            const runnerId = `rnr_dense_${r.orgId}`;
            if (!connections.whenConnected) throw new Error('no hub');
            // The first run makes the sandbox; the next join the one that is there. The token is the organisation's, not a run's.
            if (!sandboxes.length) {
              const token = tokens.mint({ orgId: r.orgId, runId: 'dense', runnerId }, 60_000);
              const sandbox = new LinkedRunner({
                runtime: {
                  catalog: new BackendRegistry(),
                  ids: { next: (p) => `${p}_1` },
                  clock: { now: () => new Date() },
                  secrets: { resolve: async () => undefined },
                  dataDir: join(dir, 'sandbox'),
                },
                connect: memoryConnector((t) => runners!.hub.acceptJoin(t, token)),
                runner: { id: runnerId as `rnr_${string}`, kind: 'hosted', version: '0.0.0' },
                capabilities: {
                  os: { platform: 'linux', arch: 'arm64' },
                  backends: [],
                  labels: ['hosted'],
                  capacity: { maxAgents: 8, runningAgents: 0 },
                },
              });
              sandboxes.push(sandbox);
              await sandbox.start();
            }
            await connections.whenConnected(runnerId, { timeoutMs: 2000 });
            return {
              runnerId,
              orgId: r.orgId,
              runId: r.runId,
              placement: 'hosted' as const,
              provisioner: 'fake',
              handle: `${r.orgId}/${r.runId}`,
              acquiredAt: new Date().toISOString(),
              tier: 'dense' as const,
            };
          },
          async release(l) {
            releasedPlaces.push(l.runId);
          },
        }),
        isHosted: async () => true,
        isRunOver: async () => false,
        sweepEveryMs: 0,
      },
    });
    await runners.start();
    const hub = runners.hub;
    const request = vi.spyOn(hub, 'request');
    await runners.hosted!.ensure('run_1', undefined, ACME);
    await runners.hosted!.ensure('run_2', undefined, ACME);
    const dense = hub.runner(`rnr_dense_${ACME}`)!;
    // The organisation's identity, scoped to no run in particular.
    expect(dense).toMatchObject({ kind: 'hosted', orgId: ACME, connected: true, runId: 'dense' });
    // One runner for both runs: nothing was started for the second.
    expect(runners.hosted!.leaseOf).toBeDefined();
    expect((await runners.hosted!.leaseOf('run_1'))?.runnerId).toBe(dense.runnerId);
    expect((await runners.hosted!.leaseOf('run_2'))?.runnerId).toBe(dense.runnerId);
    expect(sandboxes).toHaveLength(1);

    await runners.hosted!.release('run_1', 'run over');
    // The runner was told about run_1 alone, and is still there for run_2.
    const told = request.mock.calls.filter((c) => c[1] === 'run.release');
    expect(told.map((c) => (c[2] as { runId: string }).runId)).toEqual(['run_1']);
    expect(told[0]![2]).toMatchObject({ workspace: 'delete' });
    expect(releasedPlaces).toEqual(['run_1']);
    expect(hub.runner(dense.runnerId)?.connected).toBe(true);
  });
});

// ---- configuration --------------------------------------------------------------------------------------------------

describe('configuration of pools, classes and the dense tier', () => {
  const base = { provisioner: 'kubernetes', 'runner-image': 'ghcr.io/x/runner:1.0.0' };
  const env = (more: Record<string, string>) => ({
    KRAMA_RUNNER_CONTROL_URL: 'ws://x:1/y',
    ...more,
  });
  const server = { port: 4747 };

  it('reads the sandbox node pool, the priority classes, the classes and the dense tier', () => {
    const c = readHostedConfig(
      base,
      env({
        KRAMA_K8S_NODE_SELECTOR: 'krama.dev/pool=sandbox',
        KRAMA_K8S_TOLERATIONS: 'krama.dev/sandbox=true:NoSchedule,dedicated:NoSchedule',
        KRAMA_K8S_PRIORITY_ACTIVE: 'krama-sandbox-active',
        KRAMA_K8S_PRIORITY_WARM: 'krama-sandbox-warm',
        KRAMA_K8S_PROTECT_CLAIMED: '1',
        KRAMA_K8S_CLASSES: 'small:1:1024,large:4:8192:10240',
        KRAMA_K8S_DEFAULT_CLASS: 'small',
        KRAMA_K8S_DENSE: '1',
        KRAMA_K8S_DENSE_RUNS_PER_POD: '12',
        KRAMA_K8S_DENSE_PODS: '2',
        KRAMA_K8S_DENSE_ORGS: 'org_a,org_b',
        KRAMA_POOL_AUTOSCALE: '1',
        KRAMA_POOL_CAP: '6',
      }),
      server,
    ) as HostedConfig;
    expect(c.kubernetes).toMatchObject({
      nodeSelector: { 'krama.dev/pool': 'sandbox' },
      tolerations: [
        { key: 'krama.dev/sandbox', operator: 'Equal', value: 'true', effect: 'NoSchedule' },
        { key: 'dedicated', operator: 'Exists', effect: 'NoSchedule' },
      ],
      priorityClass: { active: 'krama-sandbox-active', warm: 'krama-sandbox-warm' },
      protectClaimed: true,
      classes: { small: { cpus: 1, memoryMb: 1024 }, large: { cpus: 4, workspaceMb: 10240 } },
      defaultClass: 'small',
      dense: { runsPerPod: 12, maxPods: 2, orgs: ['org_a', 'org_b'] },
    });
    expect(c.pool).toMatchObject({ windowMin: 10, leadMin: 3, cap: 6, scaleDownMin: 5 });
  });

  it('is off unless asked for, and refuses what cannot work', () => {
    const c = readHostedConfig(base, env({}), server) as HostedConfig;
    expect(c.pool).toBeUndefined();
    expect(c.kubernetes?.dense).toBeUndefined();
    const bad = (more: Record<string, string>) => () => readHostedConfig(base, env(more), server);
    expect(bad({ KRAMA_K8S_DENSE: '1', KRAMA_K8S_DENSE_PODS: '20' })).toThrow(/at most 8/);
    expect(bad({ KRAMA_K8S_TOLERATIONS: 'k:Sometimes' })).toThrow(/NoSchedule/);
    expect(bad({ KRAMA_K8S_DEFAULT_CLASS: 'huge' })).toThrow(/not in KRAMA_K8S_CLASSES/);
    expect(bad({ KRAMA_K8S_CLASSES: 'Small:0:1' })).toThrow(/name:cpus:memoryMb/);
    expect(bad({ KRAMA_POOL_AUTOSCALE: '1', KRAMA_POOL_CAP: '-1' })).toThrow(/KRAMA_POOL_CAP/);
  });

  it('turns metrics on only on request, and wants a token beyond loopback', () => {
    const argv = ['--home', mkdtempSync(join(tmpdir(), 'krama-cfg-')), '--token', TOKEN];
    expect(loadConfig({ argv, env: {} }).metrics).toBeUndefined();
    expect(loadConfig({ argv, env: { KRAMA_METRICS: '1' } }).metrics).toEqual({});
    expect(
      loadConfig({
        argv: [...argv, '--host', '0.0.0.0', '--allow-remote'],
        env: { KRAMA_METRICS: '1', KRAMA_METRICS_TOKEN: 'scrape' },
      }).metrics,
    ).toEqual({ token: 'scrape' });
    expect(() =>
      loadConfig({
        argv: [...argv, '--host', '0.0.0.0', '--allow-remote'],
        env: { KRAMA_METRICS: '1' },
      }),
    ).toThrow(/KRAMA_METRICS_TOKEN/);
  });
});

// ---- the whole server: the pool controller, the API and the metrics -----------------------------------------------------

/** A provisioner that keeps a table of what each organisation's pool looks like, and what was asked of it. */
class FakePools implements RunnerProvisioner {
  readonly kind = 'fake';
  readonly orgs = new Map<string, PoolObservation>();
  readonly resizes: [string, number][] = [];
  async acquire(r: RunnerRequest): Promise<RunnerLease> {
    return {
      runnerId: `rnr_h_${r.runId}`,
      orgId: r.orgId,
      runId: r.runId,
      placement: 'hosted',
      provisioner: 'fake',
      handle: r.runId,
      acquiredAt: new Date().toISOString(),
    };
  }
  async release(): Promise<void> {}
  async observe(): Promise<PoolObservation[]> {
    return [...this.orgs.values()].map((o) => ({ ...o }));
  }
  async resizeWarmPool(orgId: string, size: number): Promise<void> {
    this.resizes.push([orgId, size]);
    const o = this.orgs.get(orgId);
    if (o) {
      o.warmTarget = size;
      o.warm = size;
    }
  }
}

describe('sandbox pools through the server', () => {
  let home: string;
  let krama: Krama;
  const pools = new FakePools();
  const apps: Record<string, FastifyInstance> = {};

  const person = (
    id: string,
    orgId: string,
    roles: Principal['memberships'][number]['roles'],
  ): Principal => ({
    id,
    name: id,
    memberships: [{ orgId, roles }],
    permissions: [],
  });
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
    method: 'GET' | 'PUT',
    path: string,
    o: { body?: unknown; headers?: Record<string, string> } = {},
  ) =>
    apps[who]!.inject({
      method,
      url: path.startsWith('/metrics') ? path : `${V1}${path}`,
      headers: { ...auth, ...(o.headers ?? {}) },
      ...(o.body !== undefined ? { payload: o.body as object } : {}),
    });

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'krama-pools-'));
    const backends = BackendRegistry.withBuiltins();
    backends.register(DEMO_BACKEND, 'user');
    krama = await createKrama({
      home,
      packs: [DEMO_PACK],
      definitions: DEMO_DEFINITIONS,
      backends,
      tickMs: 3_600_000,
      hosted: {
        kind: 'kubernetes',
        image: 'krama/runner:test',
        controlUrl: 'ws://127.0.0.1:1/api/v1/runners/connect',
        hostedPacks: [],
        resources: {},
        kubernetes: {
          mode: 'agent-sandbox',
          runtimeClassName: 'gvisor',
          egress: { cidrs: [], hosts: [], internetPorts: [] },
          // The platform offers the dense tier to Acme only.
          dense: { runsPerPod: 4, maxPods: 1, orgs: [ACME] },
          classes: { small: { cpus: 1, memoryMb: 1024 }, large: { cpus: 4, memoryMb: 8192 } },
        },
        pool: { windowMin: 10, leadMin: 3, cap: 10, scaleDownMin: 5, intervalSec: 3600 },
      },
      hostedProvisioner: () => pools,
    });
    await krama.orgs.add({ id: ACME, name: 'Acme', createdAt: '2030-01-01T00:00:00.000Z' });
    await krama.orgs.add({ id: GLOBEX, name: 'Globex', createdAt: '2030-01-01T00:00:00.000Z' });
    for (const id of [ORG_LOCAL, ACME, GLOBEX])
      pools.orgs.set(id, {
        orgId: id,
        warmSupported: true,
        warm: 0,
        warmTarget: 0,
        active: id === ACME ? 2 : 0,
        pending: 0,
        dense: { pods: 0, ready: 0, runs: 0, runsPerPod: 4, maxPods: 1 },
      });
    await serve('local');
    await serve('acme-admin', person('u_acme', ACME, ['admin']));
    await serve('acme-requester', person('u_req', ACME, ['requester']));
    await serve('globex-admin', person('u_globex', GLOBEX, ['admin']));
    await serve('operator', person('u_boss', ACME, ['viewer']), {
      KRAMA_PLATFORM_ADMINS: 'u_boss',
    });
    await serve('metrics', undefined, { KRAMA_METRICS: '1', KRAMA_METRICS_TOKEN: 'scrape-me' });
    await serve('no-metrics');
  }, 60_000);

  afterAll(async () => {
    for (const a of Object.values(apps)) await a.close();
    await krama?.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('shows an administrator its own pool and what the platform offers, and an end user nothing', async () => {
    const res = await call('acme-admin', 'GET', `/orgs/${ACME}/sandboxes`);
    expect(res.statusCode).toBe(200);
    expect(res.json<OrgSandboxes>()).toMatchObject({
      orgId: ACME,
      hosted: true,
      tier: 'run',
      effectiveTier: 'run',
      denseAllowed: true,
      classes: ['small', 'large'],
      warm: { supported: true, count: 0, target: 0 },
      active: 2,
      dense: { pods: 0, runsPerPod: 4, maxPods: 1 },
      canChooseTier: true,
      canEditClass: false,
    });
    expect((await call('acme-requester', 'GET', `/orgs/${ACME}/sandboxes`)).statusCode).toBe(403);
    // One organisation's administrator cannot read, or change, another's.
    expect((await call('acme-admin', 'GET', `/orgs/${GLOBEX}/sandboxes`)).statusCode).toBe(403);
    expect(
      (await call('acme-admin', 'PUT', `/orgs/${GLOBEX}/sandboxes`, { body: { tier: 'dense' } }))
        .statusCode,
    ).toBe(403);
    expect((await call('acme-admin', 'GET', '/orgs/org_nowhere/sandboxes')).statusCode).toBe(404);
    // Globex is not offered the tier: it sees its own pool, and no switch.
    expect(
      (await call('globex-admin', 'GET', `/orgs/${GLOBEX}/sandboxes`)).json<OrgSandboxes>(),
    ).toMatchObject({
      denseAllowed: false,
      canChooseTier: false,
    });
  });

  it('lets an administrator choose the dense tier where the platform allows it, and nowhere else', async () => {
    const put = await call('acme-admin', 'PUT', `/orgs/${ACME}/sandboxes`, {
      body: { tier: 'dense' },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json<OrgSandboxes>()).toMatchObject({ tier: 'dense', effectiveTier: 'dense' });
    expect(await krama.sandboxes.tierOf(ACME)).toBe('dense');
    // Another organisation's tier is what it chose: nothing leaks across.
    expect(await krama.sandboxes.tierOf(GLOBEX)).toBe('run');
    expect(await krama.sandboxes.tierOf(ORG_LOCAL)).toBe('run');
    const refused = await call('globex-admin', 'PUT', `/orgs/${GLOBEX}/sandboxes`, {
      body: { tier: 'dense' },
    });
    expect(refused.statusCode).toBe(422);
    expect(await krama.sandboxes.tierOf(GLOBEX)).toBe('run');
    // Back to a sandbox per run.
    await call('acme-admin', 'PUT', `/orgs/${ACME}/sandboxes`, { body: { tier: 'run' } });
    expect(await krama.sandboxes.tierOf(ACME)).toBe('run');
  });

  it('keeps the class for a platform administrator, and knows only the platform’s classes', async () => {
    expect(
      (
        await call('acme-admin', 'PUT', `/orgs/${ACME}/sandboxes`, {
          body: { sandboxClass: 'large' },
        })
      ).statusCode,
    ).toBe(403);
    const ok = await call('operator', 'PUT', `/orgs/${ACME}/sandboxes`, {
      body: { sandboxClass: 'large' },
    });
    expect(ok.json<OrgSandboxes>()).toMatchObject({ sandboxClass: 'large', canEditClass: true });
    expect(await krama.sandboxes.classResources(ACME)).toMatchObject({ cpus: 4, memoryMb: 8192 });
    expect(await krama.sandboxes.classResources(GLOBEX)).toBeUndefined();
    expect(
      (await call('operator', 'PUT', `/orgs/${ACME}/sandboxes`, { body: { sandboxClass: 'huge' } }))
        .statusCode,
    ).toBe(422);
    await call('operator', 'PUT', `/orgs/${ACME}/sandboxes`, { body: { sandboxClass: null } });
    expect(await krama.sandboxes.classResources(ACME)).toBeUndefined();
  });

  it('sizes each organisation’s pool from its own starts, and leaves the others alone', async () => {
    const controller = krama.poolController!;
    await controller.reconcile();
    expect(pools.resizes).toEqual([]);
    // Acme has started twelve sandboxes of its own since; nobody else has.
    await krama.forOrg(ACME).ports.store.counters.add(COUNTER.sandboxStarts, 12);
    await controller.reconcile();
    expect(pools.resizes).toEqual([[ACME, 10]]);
    await controller.reconcile();
    expect(pools.resizes).toHaveLength(1);
    krama.sandboxes.refresh();
    const seen = (await call('acme-admin', 'GET', `/orgs/${ACME}/sandboxes`)).json<OrgSandboxes>();
    expect(seen.warm).toMatchObject({ count: 10, target: 10 });
    expect(seen.autoscaling).toMatchObject({ bound: 'platform' });
    expect(
      (await call('globex-admin', 'GET', `/orgs/${GLOBEX}/sandboxes`)).json<OrgSandboxes>().warm
        .target,
    ).toBe(0);
  });

  it('serves metrics only where they were turned on, and only with the token', async () => {
    expect((await call('no-metrics', 'GET', '/metrics')).statusCode).toBe(404);
    expect((await apps['metrics']!.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(
      401,
    );
    const res = await apps['metrics']!.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: 'Bearer scrape-me' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.body).toContain(`krama_sandbox_warm{org="${ACME}"} 10`);
    expect(res.body).toContain(`krama_sandbox_active{org="${ACME}"} 2`);
    expect(res.body).toContain(`krama_sandbox_queue_length{org="${GLOBEX}"} 0`);
    expect(res.body).toContain(`krama_sandbox_dense_capacity{org="${ACME}"} 4`);
    expect(res.body).toMatch(/krama_pool_controller_leader \d/);
  });
});
