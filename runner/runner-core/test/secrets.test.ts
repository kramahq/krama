import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { LinkServer, memoryConnector, type ServerSession } from '@kramahq/runner-link';
import type { RunnerKind } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LinkedRunner,
  LocalSecretSource,
  SecretMask,
  bundleDigestOf,
  maskingPublish,
  publishAsIs,
  type EndpointRequest,
} from '../src/index.js';
import { definition, fakeBackend } from './fixtures/agent.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama secrets '));
  dirs.push(d);
  return d;
};
const open: { runner: LinkedRunner; server: LinkServer }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.runner.shutdown();
    o.server.close();
  }
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* a child that has just stopped may still hold it on Windows */
    }
  }
});

describe('LocalSecretSource: references resolved on this machine, from the environment or a file', () => {
  it('reads KRAMA_SECRET_<REF> first, then a file named after the reference', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'from-file'), 'file-value\n');
    writeFileSync(join(dir, 'both'), 'file-loses');
    const src = new LocalSecretSource({
      env: { KRAMA_SECRET_FROM_ENV: 'env-value', KRAMA_SECRET_BOTH: 'env-wins' },
      dir,
    });
    expect(await src.resolve('from-env')).toBe('env-value');
    expect(await src.resolve('from-file')).toBe('file-value');
    expect(await src.resolve('both')).toBe('env-wins');
    expect(await src.resolve('nowhere')).toBeUndefined();
  });

  it('never reads a reference as a path', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'x'), 'nested');
    writeFileSync(join(dir, '..', 'krama-secrets-outside'), 'outside');
    const src = new LocalSecretSource({ env: {}, dir });
    for (const ref of [
      'sub/x',
      '../krama-secrets-outside',
      '..\\krama-secrets-outside',
      '/etc/passwd',
    ])
      expect(await src.resolve(ref), ref).toBeUndefined();
    rmSync(join(dir, '..', 'krama-secrets-outside'), { force: true });
  });
});

describe('the masking set hides secret values in everything that leaves the runner', () => {
  const request = (body: string, headers: [string, string][] = []): EndpointRequest => ({
    requestId: 'r1',
    endpoint: 'mcp',
    binding: { runId: 'run_1', agentInstanceId: 'agt_1' },
    method: 'POST',
    path: '/mcp',
    headers,
    body: new TextEncoder().encode(body),
    replay: 'never',
  });

  it('masks values in a request body (and keeps content-length true), in headers and in a status detail', () => {
    const mask = new SecretMask();
    mask.add('sk-live-0123456789');
    mask.add('short'); // too short to mask safely
    const publish = maskingPublish(mask, publishAsIs);
    const out = publish({
      kind: 'endpoint.request',
      request: request('{"key":"sk-live-0123456789","w":"short"}', [
        ['authorization', 'Bearer sk-live-0123456789'],
        ['content-length', '40'],
      ]),
    });
    if (out.kind !== 'endpoint.request') throw new Error('kind changed');
    const body = new TextDecoder().decode(out.request.body);
    expect(body).toBe('{"key":"[REDACTED:secret]","w":"short"}');
    expect(out.request.headers).toEqual([
      ['authorization', 'Bearer [REDACTED:secret]'],
      ['content-length', String(out.request.body.length)],
    ]);
    const status = publish({
      kind: 'agent.status',
      event: {
        agentInstanceId: 'a',
        runId: 'r',
        backend: 'b',
        role: 'x',
        status: 'unhealthy',
        type: 'agent.unhealthy',
        detail: 'exit: bad token sk-live-0123456789',
        at: '2026-12-16T10:00:00.000Z',
      },
    });
    expect(status.kind === 'agent.status' && status.event.detail).toBe(
      'exit: bad token [REDACTED:secret]',
    );
  });

  it('leaves a request that holds no secret exactly as it was', () => {
    const mask = new SecretMask();
    mask.add('sk-live-0123456789');
    const r = request('{"ok":true}', [['content-length', '11']]);
    const out = maskingPublish(mask, publishAsIs)({ kind: 'endpoint.request', request: r });
    expect(out).toEqual({ kind: 'endpoint.request', request: r });
  });
});

describe('a runner resolves references where it runs, or asks the broker only when it is hosted', () => {
  const bundle = JSON.stringify({
    definition: definition({
      backend: { wrapper: 'a2a-fake', secrets: { FAKE_KEY: 'vendor-key' } },
    }),
  });

  async function setup(kind: RunnerKind, local: Record<string, string>) {
    const dir = tmp();
    const asked: unknown[] = [];
    const bytes = Buffer.from(bundle);
    const digest = bundleDigestOf(bytes);
    const server = new LinkServer({
      handlers: {
        request: async (_s, req) => {
          if (req.method === 'bundle.fetch')
            return {
              digest,
              mediaType: 'application/json',
              sizeBytes: bytes.length,
              offset: 0,
              data: bytes.toString('base64'),
              eof: true,
            };
          if (req.method === 'secret.request') {
            asked.push(req.params);
            return {
              secrets: [{ ref: 'vendor-key', secretValue: 'brokered-key-0123456789' }],
              missing: [],
            };
          }
          throw new Error(`unexpected ${req.method}`);
        },
      },
    });
    const catalog = new BackendRegistry();
    catalog.register(fakeBackend(), 'user');
    const frames: string[] = [];
    const runner = new LinkedRunner({
      runtime: {
        catalog,
        ids: { next: (p) => `${p}_1` },
        clock: { now: () => new Date() },
        secrets: new LocalSecretSource({ env: local }),
        dataDir: dir,
        resolveCommand: () => ({ command: process.execPath, args: [FAKE] }),
        ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        restart: { max: 0, backoffMs: 5 },
        health: { intervalMs: 0, timeoutMs: 1000, maxFailures: 3 },
        stopGraceMs: 1500,
      },
      connect: memoryConnector((t) =>
        server.accept(t, { orgId: 'org_local', runnerId: 'rnr_t', kind }),
      ),
      runner: { id: 'rnr_t', kind, version: '0.0.0' },
      capabilities: {
        os: { platform: 'linux', arch: 'x64' },
        backends: [],
        labels: [],
        capacity: { maxAgents: 2, runningAgents: 0 },
      },
      publish: (f) => {
        frames.push(JSON.stringify(f));
        return f;
      },
    });
    open.push({ runner, server });
    await runner.start();
    const session: ServerSession = server.session('rnr_t')!;
    const spawn = () =>
      session.request('agent.spawn', {
        orgId: 'org_local' as const,
        runId: 'run_1' as const,
        agentInstanceId: 'agt_1' as const,
        bundle: { digest, kind: 'agent' as const },
        backend: 'a2a-fake',
        role: 'developer',
        workspace: { mode: 'shared' as const, key: 'run_1' },
        lease: { ttlMs: 60_000 },
      });
    return { session, asked, spawn, runner };
  }
  const envOf = async (url: string) =>
    ((await (await fetch(`${url}/debug`)).json()) as { env: Record<string, string> }).env;

  it.each(['inprocess', 'client'] as const)(
    'a %s runner resolves the reference from its own environment and never asks the control plane',
    async (kind) => {
      const { asked, spawn, runner } = await setup(kind, {
        KRAMA_SECRET_VENDOR_KEY: 'local-key-0123456789',
      });
      await spawn();
      const agent = runner.core.list()[0]!;
      expect((await envOf(agent.url)).FAKE_KEY).toBe('local-key-0123456789');
      expect(asked).toEqual([]);
      // The local value is in the masking set, so it would not leave the runner in a frame.
      expect(runner.mask.size).toBe(1);
    },
  );

  it('a hosted runner takes the value from the broker for that agent, not from its own environment', async () => {
    const { asked, spawn, runner } = await setup('hosted', {
      KRAMA_SECRET_VENDOR_KEY: 'ignored-local-0123',
    });
    await spawn();
    const agent = runner.core.list()[0]!;
    expect((await envOf(agent.url)).FAKE_KEY).toBe('brokered-key-0123456789');
    expect(asked).toEqual([{ runId: 'run_1', agentInstanceId: 'agt_1', refs: ['vendor-key'] }]);
    expect(runner.mask.text('x brokered-key-0123456789 y')).toBe('x [REDACTED:secret] y');
  });
});
