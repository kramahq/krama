import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  ProvisioningError,
  type RunnerLease,
  type RunnerProvisioner,
  type RunnerRequest,
} from '@kramahq/engine';
import { LinkedRunner } from '@kramahq/runner-core';
import { memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { HostedRunners } from '../src/agents/hosted.js';
import { readHostedConfig } from '../src/agents/hosted-config.js';
import { createAgentRunners, type AgentRunners } from '../src/agents/runners.js';
import { loadConfig } from '../src/api/config.js';

class FakeProvisioner implements RunnerProvisioner {
  readonly kind = 'fake';
  acquired: RunnerRequest[] = [];
  released: string[] = [];
  recovered = 0;
  failOnce = false;
  n = 0;
  async acquire(r: RunnerRequest): Promise<RunnerLease> {
    this.acquired.push(r);
    await new Promise((res) => setTimeout(res, 5));
    if (this.failOnce) {
      this.failOnce = false;
      throw new ProvisioningError('failed', 'no capacity');
    }
    const runnerId = `rnr_fake_${++this.n}`;
    return {
      runnerId,
      orgId: r.orgId,
      runId: r.runId,
      placement: 'hosted',
      provisioner: 'fake',
      handle: runnerId,
      acquiredAt: new Date().toISOString(),
    };
  }
  async release(l: RunnerLease): Promise<void> {
    this.released.push(l.runId);
  }
  async recover() {
    this.recovered++;
    return { removed: [], kept: [], failed: [] };
  }
}

describe('HostedRunners', () => {
  const setup = (over: { hosted?: (id: string) => boolean; over?: Set<string> } = {}) => {
    const p = new FakeProvisioner();
    const ended = over.over ?? new Set<string>();
    const errors: string[] = [];
    const h = new HostedRunners({
      provisioner: p,
      orgId: 'org_local',
      isHosted: async (id) => (over.hosted ?? (() => true))(id),
      isRunOver: async (id) => ended.has(id),
      sweepEveryMs: 0,
      onError: (e, where) => errors.push(`${where}: ${String(e)}`),
    });
    return { p, h, ended, errors };
  };

  it('gives a hosted run one sandbox however many agents are placed, and a local run none', async () => {
    const { p, h } = setup({ hosted: (id) => id === 'run_h' });
    await Promise.all([h.ensure('run_h'), h.ensure('run_h'), h.ensure('run_h')]);
    await h.ensure('run_local');
    expect(p.acquired).toEqual([{ orgId: 'org_local', runId: 'run_h' }]);
  });

  it('tries again after a failure, and says why', async () => {
    const { p, h } = setup();
    p.failOnce = true;
    await expect(h.ensure('run_1')).rejects.toThrow(/no capacity/);
    await h.ensure('run_1');
    expect(p.acquired).toHaveLength(2);
  });

  it('removes the sandbox of a run that is over, and every one when the server stops', async () => {
    const { p, h, ended } = setup();
    await h.ensure('run_1');
    await h.ensure('run_2');
    expect(await h.sweep()).toEqual([]);
    ended.add('run_1');
    expect(await h.sweep()).toEqual(['run_1']);
    expect(p.released).toEqual(['run_1']);
    await h.close();
    expect(p.released).toEqual(['run_1', 'run_2']);
  });

  it('recovers orphans at start, and a failing recovery does not stop the server', async () => {
    const { p, h, errors } = setup();
    await h.start();
    expect(p.recovered).toBe(1);
    p.recover = async () => {
      throw new Error('daemon down');
    };
    await h.start();
    expect(errors[0]).toContain('daemon down');
    await h.close();
  });
});

describe('hosted placement in the runners', () => {
  const dirs: string[] = [];
  let runners: AgentRunners | undefined;
  afterEach(async () => {
    await runners?.close();
    runners = undefined;
    for (const d of dirs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('starts a run’s sandbox before its agent is placed, admits it for that run only, and keeps others on the in-process runner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'krama hosted '));
    dirs.push(dir);
    const acquired: string[] = [];
    const sandboxes: LinkedRunner[] = [];
    runners = createAgentRunners({
      orgId: 'org_local',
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
        provisioner: ({ tokens, connections }) => ({
          kind: 'fake',
          // What the Docker adapter does, with the sandbox as a runner in this process: mint a token for the run, let the
          // runner dial in with it, and report when the hub has seen it.
          async acquire(r) {
            acquired.push(r.runId);
            const runnerId = `rnr_h_${r.runId}`;
            const token = tokens.mint({ orgId: r.orgId, runId: r.runId, runnerId }, 60_000);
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
                capacity: { maxAgents: 2, runningAgents: 0 },
              },
            });
            sandboxes.push(sandbox);
            await sandbox.start();
            await connections.whenConnected(runnerId, { timeoutMs: 2000 });
            return {
              runnerId,
              orgId: r.orgId,
              runId: r.runId,
              placement: 'hosted' as const,
              provisioner: 'fake',
              handle: runnerId,
              acquiredAt: new Date().toISOString(),
            };
          },
          async release(l) {
            void l;
            await sandboxes.at(-1)?.shutdown();
          },
        }),
        isHosted: async (runId) => runId === 'run_hosted',
        isRunOver: async () => false,
        sweepEveryMs: 0,
      },
    });
    await runners.start();
    await runners.hosted!.ensure('run_hosted');
    await runners.hosted!.ensure('run_local');
    expect(acquired).toEqual(['run_hosted']);
    expect(runners.hub.runner('rnr_h_run_hosted')).toMatchObject({
      kind: 'hosted',
      orgId: 'org_local',
      runId: 'run_hosted',
      connected: true,
    });
    // The in-process runner is not scoped; the sandbox is.
    expect(runners.hub.runner('rnr_inprocess')?.runId).toBeUndefined();
    // A join token of another run does not admit the sandbox for this one.
    expect(() =>
      runners!.hub.acceptJoin(
        { open: true, send() {}, close() {}, onMessage: () => () => {}, onClose: () => () => {} },
        'krj1.forged.token',
      ),
    ).toThrow(/Join token refused/);
  });
});

describe('hosted configuration', () => {
  const server = { port: 4747 };
  it('is off unless the docker provisioner is chosen', () => {
    expect(readHostedConfig({}, {}, server)).toBeUndefined();
    expect(readHostedConfig({ provisioner: 'inprocess' }, {}, server)).toBeUndefined();
  });

  it('needs an image, and reads packs, limits and the engine address', () => {
    expect(() => readHostedConfig({ provisioner: 'docker' }, {}, server)).toThrow(/runner image/);
    expect(
      readHostedConfig(
        {
          provisioner: 'docker',
          'runner-image': 'ghcr.io/x/runner:1.0.0',
          'hosted-packs': 'pack_a, pack_b',
        },
        { KRAMA_SANDBOX_MEMORY_MB: '4096', DOCKER_HOST: 'unix:///run/podman/podman.sock' },
        { port: 4747, publicUrl: 'https://krama.example.com/' },
      ),
    ).toEqual({
      kind: 'docker',
      image: 'ghcr.io/x/runner:1.0.0',
      controlUrl: 'wss://krama.example.com/api/v1/runners/connect',
      host: 'unix:///run/podman/podman.sock',
      hostedPacks: ['pack_a', 'pack_b'],
      resources: { memoryMb: 4096 },
    });
    expect(
      readHostedConfig(
        { provisioner: 'docker', 'runner-image': 'r:1', 'hosted-packs': '*' },
        {},
        server,
      ),
    ).toMatchObject({
      hostedPacks: '*',
      controlUrl: 'ws://host.docker.internal:4747/api/v1/runners/connect',
    });
  });

  it('rides in the server configuration, with nothing hosted by default', () => {
    expect(loadConfig({ argv: ['--home', tmpdir()], env: {} }).hosted).toBeUndefined();
    expect(
      loadConfig({
        argv: ['--home', tmpdir(), '--provisioner', 'docker', '--runner-image', 'r:1'],
        env: {},
      }).hosted,
    ).toMatchObject({ kind: 'docker', hostedPacks: [] });
    expect(() =>
      loadConfig({ argv: ['--home', tmpdir(), '--provisioner', 'k8s'], env: {} }),
    ).toThrow(/provisioner/);
  });
});
