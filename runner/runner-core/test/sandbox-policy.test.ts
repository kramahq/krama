import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { ControlFailure, LinkServer, memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LinkedRunner, LocalTrust, bundleDigestOf } from '../src/index.js';
import { definition, fakeBackend } from './fixtures/agent.js';

const open: { runner: LinkedRunner; server: LinkServer; dir: string }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.runner.shutdown();
    o.server.close();
    rmSync(o.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

/** What the runner core is asked to start for a spawn that says `sandbox`, on a runner of `kind` with `policy`. */
async function asked(
  kind: 'client' | 'hosted' | 'inprocess',
  sandbox: { enabled: boolean; reason: string } | undefined,
  policy: Record<string, unknown> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'krama sandbox policy '));
  const trust = LocalTrust.open(join(dir, 'config'));
  trust.writePolicy({
    trustedSources: [{ type: 'git', url: 'https://github.com/acme/agents' }],
    ...policy,
  });
  const bundle = new TextEncoder().encode(JSON.stringify({ definition: definition() }));
  const digest = bundleDigestOf(bundle);
  const server = new LinkServer({
    handlers: {
      request: (_s, req) => {
        if (req.method === 'bundle.fetch')
          return {
            digest,
            mediaType: 'application/json',
            sizeBytes: bundle.length,
            offset: 0,
            data: Buffer.from(bundle).toString('base64'),
            eof: true,
          };
        if (req.method === 'lease.renew') return { leases: [] };
        throw new ControlFailure({
          code: 'method_not_found',
          message: req.method,
          retryable: false,
        });
      },
    },
  });
  const catalog = new BackendRegistry();
  catalog.register(fakeBackend(), 'user');
  const runner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_1` },
      clock: { now: () => new Date() },
      secrets: { resolve: async () => undefined },
      dataDir: join(dir, 'data'),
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
    ...(kind === 'client' ? { local: { policy: trust.policy, consent: trust.consent } } : {}),
    keepAwake: false,
    backoff: { initialMs: 10, maxMs: 100 },
  });
  open.push({ runner, server, dir });
  const spawned = vi.spyOn(runner.core, 'spawn').mockRejectedValue(new Error('not started'));
  await runner.start();
  await server
    .session('rnr_t')!
    .request('agent.spawn', {
      orgId: 'org_local',
      runId: 'run_1',
      agentInstanceId: 'agt_1',
      bundle: {
        digest,
        kind: 'agent',
        source: { type: 'git', url: 'https://github.com/acme/agents', ref: 'main' },
      },
      backend: 'a2a-fake',
      role: 'developer',
      workspace: { mode: 'shared', key: 'run_1' },
      lease: { ttlMs: 60_000 },
      ...(sandbox ? { sandbox } : {}),
    } as never)
    .catch(() => undefined);
  expect(spawned).toHaveBeenCalledOnce();
  return spawned.mock.calls[0]![0].spec.sandbox;
}

const OFF = { enabled: false, reason: 'The sandbox of this pack is set to Off.' };
const ON = { enabled: true, reason: 'The sandbox of this pack is set to On.' };

describe('who decides whether an agent runs without the sandbox', () => {
  it('a server cannot switch it off on a person’s machine by itself', async () => {
    const got = await asked('client', OFF);
    expect(got?.enabled).toBe(true);
    expect(got?.reason).toContain('allowUnsandboxed');
  });

  it('a person’s machine runs it unsandboxed when its own policy allows that too', async () => {
    const got = await asked('client', OFF, { allowUnsandboxed: true });
    expect(got?.enabled).toBe(false);
  });

  it('a person’s machine does not loosen anything by itself', async () => {
    expect(await asked('client', ON, { allowUnsandboxed: true })).toEqual(ON);
    expect(await asked('client', undefined, { allowUnsandboxed: true })).toBeUndefined();
  });

  it.each(['hosted', 'inprocess'] as const)(
    'a %s runner does what the control plane says',
    async (kind) => {
      expect(await asked(kind, OFF)).toEqual(OFF);
    },
  );
});
