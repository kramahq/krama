import { describe, expect, it } from 'vitest';
import { DockerProvisioner, httpTransport, parseEngineAddress } from '../src/index.js';

/**
 * Against a real Docker (or Podman) daemon. Runs with KRAMA_SLOW_TESTS=1 and is skipped when no daemon answers. It uses a
 * small public image in place of the runner image (set KRAMA_TEST_DOCKER_IMAGE to use another) and checks what the
 * daemon recorded for the container: the lock-down is what the engine really applied, not only what we sent.
 */
const slow = process.env['KRAMA_SLOW_TESTS'] === '1';
const image = process.env['KRAMA_TEST_DOCKER_IMAGE'] ?? 'alpine:3.20';
const send = httpTransport(parseEngineAddress(process.env['DOCKER_HOST']));
const reachable = slow
  ? await send({ method: 'GET', path: '/version', timeoutMs: 3000 })
      .then((r) => r.status === 200)
      .catch(() => false)
  : false;

describe.skipIf(!slow || !reachable)('DockerProvisioner on a real daemon', () => {
  it('starts a locked-down container for a run and removes it with its workspace', async () => {
    const p = new DockerProvisioner({
      image,
      controlUrl: 'ws://host.docker.internal:1/none',
      tokens: { mint: () => 'krj1.test.token' },
      connections: { whenConnected: async () => undefined },
      owner: 'krama-slow-test',
      network: 'krama-slow-test',
      cmd: ['sh', '-c', 'sleep 60'],
      pull: 'missing',
    });
    await p.check();
    const lease = await p.acquire({
      orgId: 'org_t',
      runId: 'run_t',
      resources: { memoryMb: 128, pids: 64 },
    });
    try {
      const res = await send({ method: 'GET', path: `/containers/${lease.handle}/json` });
      const c = JSON.parse(res.body) as {
        Config: { User: string };
        HostConfig: {
          Privileged: boolean;
          ReadonlyRootfs: boolean;
          CapDrop: string[];
          Memory: number;
          PidsLimit: number;
          NetworkMode: string;
        };
        State: { Running: boolean };
      };
      expect(c.State.Running).toBe(true);
      expect(c.Config.User).toBe('10001:10001');
      expect(c.HostConfig).toMatchObject({
        Privileged: false,
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        Memory: 128 * 1024 * 1024,
        PidsLimit: 64,
        NetworkMode: 'krama-slow-test',
      });
    } finally {
      await p.release(lease);
      const gone = await send({ method: 'GET', path: `/containers/${lease.handle}/json` });
      expect(gone.status).toBe(404);
      await send({ method: 'DELETE', path: '/networks/krama-slow-test' }).catch(() => undefined);
    }
  });
});
