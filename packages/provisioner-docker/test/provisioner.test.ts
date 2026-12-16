import http from 'node:http';
import { ProvisioningError, type JoinTokenMinter, type RunnerConnections } from '@kramahq/engine';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RESOURCE_POLICY,
  DockerProvisioner,
  LABEL_EXPIRES,
  LABEL_RUN,
  httpTransport,
  parseEngineAddress,
  resolveResources,
  type DockerProvisionerOptions,
} from '../src/index.js';
import { FakeEngine } from './fake-engine.js';

const TOKEN = 'krj1.TOKEN-VALUE-THAT-MUST-STAY-SECRET.mac';
const tokens: JoinTokenMinter = { mint: () => TOKEN };
const connected: RunnerConnections = { whenConnected: async () => undefined };
const never: RunnerConnections = {
  whenConnected: (_id, o) =>
    new Promise((_res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout')), o.timeoutMs);
      o.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        rej(new Error('aborted'));
      });
    }),
};

function setup(o: Partial<DockerProvisionerOptions> = {}) {
  const engine = new FakeEngine();
  const lines: string[] = [];
  let now = Date.parse('2026-12-16T10:00:00Z');
  const p = new DockerProvisioner({
    image: 'krama/runner:test',
    controlUrl: 'ws://host.docker.internal:4747/runner-link',
    tokens,
    connections: connected,
    transport: (r) => engine.transport(r),
    log: (l) => lines.push(l),
    now: () => now,
    pollMs: 5,
    ...o,
  });
  return { engine, p, lines, advance: (ms: number) => (now += ms) };
}

const request = { orgId: 'org_a', runId: 'run_1', labels: { team: 'blue' } };

describe('acquire and release', () => {
  it('creates one container for the run, starts it, waits for the hub, and removes everything on release', async () => {
    const { engine, p, lines } = setup();
    const lease = await p.acquire(request);
    expect(lease).toMatchObject({
      orgId: 'org_a',
      runId: 'run_1',
      placement: 'hosted',
      provisioner: 'docker',
    });
    expect(lease.runnerId).toMatch(/^rnr_h_[0-9a-f]{16}$/);
    expect(engine.containers.size).toBe(1);
    expect(engine.containers.get(lease.handle)!.running).toBe(true);
    expect(engine.networks.get('krama-sandbox')).toMatchObject({
      Options: { 'com.docker.network.bridge.enable_icc': 'false' },
    });
    expect(engine.volumes.size).toBe(1);

    await p.release(lease, 'run finished');
    expect(engine.containers.size).toBe(0);
    expect(engine.volumes.size).toBe(0);
    await p.release(lease); // idempotent
    expect(lines.join('\n')).toContain('removed');
  });

  it('pulls a missing image and uses a present one as it is', async () => {
    const a = setup({ image: 'registry.example/krama/runner:1.2.3' });
    await a.p.acquire(request);
    expect(a.engine.requests.some((r) => r.path === '/images/create')).toBe(true);
    expect(a.engine.requests.find((r) => r.path === '/images/create')!.query).toMatchObject({
      fromImage: 'registry.example/krama/runner',
      tag: '1.2.3',
    });
    const b = setup();
    await b.p.acquire(request);
    expect(b.engine.requests.some((r) => r.path === '/images/create')).toBe(false);
  });

  it('gives each run its own container and runner id', async () => {
    const { engine, p } = setup();
    const [a, b] = await Promise.all([
      p.acquire(request),
      p.acquire({ ...request, runId: 'run_2' }),
    ]);
    expect(a.runnerId).not.toBe(b.runnerId);
    expect(engine.containers.size).toBe(2);
  });
});

describe('a run that gives its sandbox back and takes one again (hibernation)', () => {
  it('gets a new runner id, a new container and an empty workspace of its own, and holds one sandbox at a time', async () => {
    const { engine, p } = setup();
    const first = await p.acquire(request);
    const firstVolume = [...engine.volumes.keys()][0];
    await p.release(first, 'hibernated');
    expect(engine.containers.size).toBe(0);
    expect(engine.volumes.size).toBe(0);

    const second = await p.acquire(request);
    expect(second.runId).toBe(first.runId);
    expect(second.runnerId).not.toBe(first.runnerId);
    expect(second.handle).not.toBe(first.handle);
    expect(engine.containers.size).toBe(1);
    // Not the old workspace: what the run had is put back from its snapshot, never found lying around.
    expect([...engine.volumes.keys()]).not.toContain(firstVolume);
    // The first sandbox stays gone however often it is released again.
    await p.release(first, 'hibernated');
    expect(engine.containers.size).toBe(1);
    await p.release(second);
    expect(engine.containers.size).toBe(0);
  });
});

describe('the sandbox is locked down', () => {
  it('sets every security option', async () => {
    const { engine, p } = setup({ runtime: 'runsc' });
    const lease = await p.acquire({
      ...request,
      resources: { cpus: 2, memoryMb: 1024, pids: 100, workspaceMb: 512, lifetimeSec: 600 },
    });
    const { body } = engine.containers.get(lease.handle)!;
    const h = body.HostConfig;
    expect(body.User).toBe('10001:10001');
    expect(h.Privileged).toBe(false);
    expect(h.CapDrop).toEqual(['ALL']);
    expect(h).not.toHaveProperty('CapAdd');
    expect(h.SecurityOpt).toContain('no-new-privileges:true');
    expect(h.ReadonlyRootfs).toBe(true);
    expect(h.Memory).toBe(1024 * 1024 * 1024);
    expect(h.MemorySwap).toBe(h.Memory); // no swap
    expect(h.NanoCpus).toBe(2e9);
    expect(h.PidsLimit).toBe(100);
    expect(h.Runtime).toBe('runsc');
    expect(h.NetworkMode).toBe('krama-sandbox');
    expect(h.PublishAllPorts).toBe(false);
    expect(h).not.toHaveProperty('PortBindings');
    expect(h).not.toHaveProperty('Binds'); // nothing from the host is mounted
    expect(h.Mounts).toHaveLength(1);
    expect(h.Mounts[0]).toMatchObject({ Type: 'volume', Target: '/workspace', ReadOnly: false });
    expect(Object.keys(h.Tmpfs).sort()).toEqual(['/home/krama', '/tmp']);
    expect(h.RestartPolicy).toEqual({ Name: 'no' });
    expect(h.LogConfig.Config).toMatchObject({ 'max-size': '10m' });
    expect(body.Labels[LABEL_RUN]).toBe('run_1');
    expect(body.Labels['krama.label.team']).toBe('blue');
    expect(Date.parse(body.Labels[LABEL_EXPIRES]!)).toBe(Date.parse('2026-12-16T10:10:00Z'));
  });

  it('uses an in-memory workspace when asked', async () => {
    const { engine, p } = setup({ workspace: 'tmpfs' });
    const lease = await p.acquire({ ...request, resources: { workspaceMb: 256 } });
    expect(engine.volumes.size).toBe(0);
    expect(engine.containers.get(lease.handle)!.body.HostConfig.Mounts[0]).toMatchObject({
      Type: 'tmpfs',
      TmpfsOptions: { SizeBytes: 256 * 1024 * 1024 },
    });
  });

  it('clamps limits to the ceilings and never accepts zero', () => {
    expect(
      resolveResources({ cpus: 64, memoryMb: 1e9, pids: 1e9, lifetimeSec: 1e9 }),
    ).toMatchObject({
      cpus: DEFAULT_RESOURCE_POLICY.ceilings.cpus,
      memoryMb: DEFAULT_RESOURCE_POLICY.ceilings.memoryMb,
      pids: DEFAULT_RESOURCE_POLICY.ceilings.pids,
      lifetimeSec: DEFAULT_RESOURCE_POLICY.ceilings.lifetimeSec,
    });
    expect(resolveResources({ cpus: 0, memoryMb: -5 })).toMatchObject(
      DEFAULT_RESOURCE_POLICY.defaults,
    );
  });

  it('refuses the host network', () => {
    expect(() => setup({ network: 'host' })).toThrow(/host network/);
  });

  it('ignores operator labels that could shadow its own', async () => {
    const { engine, p } = setup();
    const lease = await p.acquire({ ...request, labels: { 'krama.run': 'run_other', ok: 'yes' } });
    const labels = engine.containers.get(lease.handle)!.body.Labels;
    expect(labels[LABEL_RUN]).toBe('run_1');
    expect(labels['krama.label.ok']).toBe('yes');
  });
});

describe('the join token', () => {
  it('is in the container environment only: not in labels, not in any other request, not in logs or errors', async () => {
    const { engine, p, lines } = setup();
    const lease = await p.acquire(request);
    await p.release(lease);
    const create = engine.requests.find((r) => r.path === '/containers/create')!;
    const body = create.body as { Env: string[]; Labels: Record<string, string> };
    expect(body.Env).toContain(`KRAMA_JOIN_TOKEN=${TOKEN}`);
    expect(JSON.stringify(body.Labels)).not.toContain(TOKEN);
    for (const r of engine.requests.filter((r) => r !== create))
      expect(JSON.stringify(r)).not.toContain(TOKEN);
    for (const [, v] of engine.volumes) expect(JSON.stringify(v)).not.toContain(TOKEN);
    expect(lines.join('\n')).not.toContain(TOKEN);
    expect(lease).not.toHaveProperty('token');
    expect(JSON.stringify(lease)).not.toContain(TOKEN);
  });

  it('is scrubbed from container output quoted in an error', async () => {
    const { engine, p, lines } = setup({ connections: never });
    const original = engine.transport;
    // The container dies at start and its last output mentions the token.
    engine.transport = async (req) => {
      const res = await original(req);
      if (/\/start$/.test(req.path)) {
        const c = [...engine.containers.values()][0]!;
        c.running = false;
        c.exitCode = 1;
        c.logs = `fatal: bad token ${TOKEN}`;
      }
      return res;
    };
    const err = await p.acquire(request).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProvisioningError);
    expect((err as ProvisioningError).message).toMatch(/exited before it connected \(code 1\)/);
    expect((err as ProvisioningError).message).not.toContain(TOKEN);
    expect((err as ProvisioningError).message).toContain('[join-token]');
    expect(lines.join('\n')).not.toContain(TOKEN);
    expect(engine.containers.size).toBe(0);
    expect(engine.volumes.size).toBe(0);
  });
});

describe('failures clean up', () => {
  it('times out when the sandbox never connects, and removes it', async () => {
    const { engine, p } = setup({ connections: never, connectTimeoutMs: 30 });
    const err = await p.acquire(request).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'ProvisioningError', code: 'timeout' });
    expect(engine.containers.size).toBe(0);
    expect(engine.volumes.size).toBe(0);
  });

  it('stops when canceled', async () => {
    const { engine, p } = setup({ connections: never, connectTimeoutMs: 5000 });
    const ac = new AbortController();
    const pending = p.acquire(request, { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'canceled' });
    expect(engine.containers.size).toBe(0);
  });

  it('reports a refusal by the engine with its message and removes the volume it made', async () => {
    const { engine, p } = setup();
    engine.failNext = { match: /containers\/create/, status: 500, message: 'driver failed' };
    await expect(p.acquire(request)).rejects.toThrow(/driver failed/);
    expect(engine.volumes.size).toBe(0);
  });

  it('says the engine is unavailable when it cannot be reached', async () => {
    const { DockerUnreachableError } = await import('../src/index.js');
    const { p } = setup({
      transport: async () => {
        throw new DockerUnreachableError('Cannot reach the Docker engine: ENOENT');
      },
    });
    await expect(p.acquire(request)).rejects.toMatchObject({ code: 'unavailable' });
    await expect(p.check()).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('recovery of orphans', () => {
  it('removes what an earlier server left, keeps what is held, and leaves other owners alone', async () => {
    const first = setup();
    const a = await first.p.acquire(request);
    await first.p.acquire({ ...request, runId: 'run_2' });
    // Another server on the same daemon.
    const other = new DockerProvisioner({
      image: 'krama/runner:test',
      controlUrl: 'ws://x/y',
      tokens,
      connections: connected,
      transport: first.engine.transport,
      owner: 'other-server',
      now: () => Date.parse('2026-12-16T10:00:00Z'),
      pollMs: 5,
    });
    await other.acquire({ ...request, runId: 'run_9' });
    expect(first.engine.containers.size).toBe(3);

    // The server restarts: a new adapter object, nothing held. Same clock, or the sandboxes above count as expired.
    const restarted = new DockerProvisioner({
      image: 'krama/runner:test',
      controlUrl: 'ws://x/y',
      tokens,
      connections: connected,
      transport: first.engine.transport,
      now: () => Date.parse('2026-12-16T10:00:00Z'),
      pollMs: 5,
    });
    const kept = await restarted.recover((runId) => runId === 'run_2');
    expect(kept.removed.map((r) => r.runId)).toEqual(['run_1']);
    expect(kept.removed[0]!.reason).toBe('orphaned');
    expect(kept.kept).toHaveLength(1);
    expect(first.engine.containers.size).toBe(2); // run_2 (held) and the other owner's run_9
    expect(
      [...first.engine.containers.values()].some((c) => c.body.Labels[LABEL_RUN] === 'run_1'),
    ).toBe(false);
    // The workspace of the removed run went too; the held and the other owner's stay.
    expect(first.engine.volumes.size).toBe(2);
    expect(a.runId).toBe('run_1');
  });

  it('removes a sandbox past its lifetime even when held', async () => {
    const { engine, p, advance } = setup();
    await p.acquire({ ...request, resources: { lifetimeSec: 60 } });
    advance(61_000);
    const r = await p.recover(() => true);
    expect(r.removed).toMatchObject([{ reason: 'expired' }]);
    expect(engine.containers.size).toBe(0);
  });

  it('reports a container it cannot remove and goes on', async () => {
    const { engine, p } = setup();
    await p.acquire(request);
    const fresh = new DockerProvisioner({
      image: 'krama/runner:test',
      controlUrl: 'ws://x/y',
      tokens,
      connections: connected,
      transport: engine.transport,
    });
    engine.failNext = { match: /^DELETE \/containers\//, status: 500, message: 'device busy' };
    const r = await fresh.recover();
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.message).toContain('device busy');
  });
});

describe('the Docker transport', () => {
  it('parses DOCKER_HOST forms', () => {
    expect(parseEngineAddress('unix:///run/podman/podman.sock')).toEqual({
      kind: 'socket',
      path: '/run/podman/podman.sock',
    });
    expect(parseEngineAddress('npipe:////./pipe/docker_engine')).toEqual({
      kind: 'socket',
      path: '//./pipe/docker_engine',
    });
    expect(parseEngineAddress('tcp://10.0.0.5:2376')).toEqual({
      kind: 'tcp',
      host: '10.0.0.5',
      port: 2376,
    });
    expect(() => parseEngineAddress('ssh://me@host')).toThrow(/Unsupported/);
  });

  it('speaks HTTP with the version prefix, JSON bodies and query strings', async () => {
    const seen: { method?: string; url?: string; body: string }[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ Id: 'abc' }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    try {
      const send = httpTransport({ kind: 'tcp', host: '127.0.0.1', port });
      const res = await send({
        method: 'POST',
        path: '/containers/create',
        query: { name: 'x y' },
        body: { a: 1 },
      });
      expect(res.status).toBe(200);
      expect(seen[0]).toEqual({
        method: 'POST',
        url: '/v1.41/containers/create?name=x%20y',
        body: '{"a":1}',
      });
    } finally {
      server.close();
    }
    await expect(
      httpTransport({ kind: 'tcp', host: '127.0.0.1', port })({ method: 'GET', path: '/version' }),
    ).rejects.toMatchObject({ name: 'DockerUnreachableError' });
  });
});
