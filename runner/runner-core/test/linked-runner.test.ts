import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  ControlRequestError,
  FrameRefusedError,
  LinkServer,
  memoryConnector,
  type ServerSession,
} from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { LinkedRunner } from '../src/index.js';
import { fakeBackend } from './fixtures/agent.js';

const open: { runner: LinkedRunner; server: LinkServer; dir: string }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.runner.shutdown();
    o.server.close();
    rmSync(o.dir, { recursive: true, force: true });
  }
});

async function setup(overlayAllow?: string[]): Promise<ServerSession> {
  const dir = mkdtempSync(join(tmpdir(), 'krama linked runner '));
  const server = new LinkServer({});
  const catalog = new BackendRegistry();
  catalog.register(fakeBackend(), 'user');
  const identity = { orgId: 'org_local', runnerId: 'rnr_t', kind: 'inprocess' as const };
  const runner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_1` },
      clock: { now: () => new Date() },
      secrets: { resolve: async () => undefined },
      dataDir: dir,
    },
    connect: memoryConnector((t) => server.accept(t, identity)),
    runner: { id: 'rnr_t', kind: 'inprocess', version: '0.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 1, runningAgents: 0 },
    },
    ...(overlayAllow ? { overlayAllow } : {}),
  });
  open.push({ runner, server, dir });
  await runner.start();
  return server.session('rnr_t')!;
}

const spawn = (config: Record<string, unknown>) => ({
  orgId: 'org_local' as const,
  runId: 'run_1' as const,
  agentInstanceId: 'agt_1' as const,
  bundle: { digest: `sha256:${'0'.repeat(64)}` as const, kind: 'agent' as const },
  backend: 'a2a-fake',
  role: 'developer',
  workspace: { mode: 'shared' as const, key: 'run_1' },
  overlay: { config },
  lease: { ttlMs: 60_000 },
});

describe('the runner applies its own overlay allow-list, and the deny-list on both ends', () => {
  it('refuses a key its local policy does not allow, before it fetches anything', async () => {
    const session = await setup(['events']);
    const e = await session
      .request('agent.spawn', spawn({ mcp: { krama: { type: 'http' } } }))
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ControlRequestError);
    expect((e as ControlRequestError).error.code).toBe('policy_denied');
    expect((e as ControlRequestError).error.message).toMatch(/may not set "mcp"/);
  });

  it('never lets a dangerous key leave the control plane, even with `*`', async () => {
    const session = await setup();
    await expect(
      session.request('agent.spawn', spawn({ mcp: { local: { type: 'stdio', command: 'sh' } } })),
    ).rejects.toThrow(FrameRefusedError);
  });
});
