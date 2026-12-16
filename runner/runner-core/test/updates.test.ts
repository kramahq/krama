import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { LinkServer, memoryConnector, type ServerSession } from '@kramahq/runner-link';
import { UPDATE_POLICY_FEATURE, type UpdateNotice } from '@kramahq/runner-protocol';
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

const policy: UpdateNotice = {
  channel: 'stable',
  mode: 'auto',
  minimum: '1.0.0',
  recommended: '1.4.0',
  belowMinimum: false,
};

async function setup(withHooks: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'krama runner updates '));
  const server = new LinkServer({ features: [UPDATE_POLICY_FEATURE], update: () => policy });
  const catalog = new BackendRegistry();
  catalog.register(fakeBackend(), 'user');
  const notices: (UpdateNotice | undefined)[] = [];
  const asked: unknown[] = [];
  const runner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_1` },
      clock: { now: () => new Date() },
      secrets: { resolve: async () => undefined },
      dataDir: dir,
    },
    connect: memoryConnector((t) =>
      server.accept(t, { orgId: 'org_local', runnerId: 'rnr_t', kind: 'client' }),
    ),
    runner: { id: 'rnr_t', kind: 'client', version: '1.2.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 1, runningAgents: 0 },
    },
    ...(withHooks
      ? {
          updates: {
            notice: (n) => void notices.push(n),
            available: async (r) => (asked.push(r), { state: 'accepted' as const }),
          },
        }
      : {}),
  });
  open.push({ runner, server, dir });
  // A runner of a user's machine needs a policy and a consent store; the in-process kind does not. Use the latter's rules here.
  await runner.start();
  const session = server.session('rnr_t') as ServerSession;
  return { runner, session, notices, asked };
}

describe('a runner and the version policy', () => {
  it('reads the policy from welcome and answers update.available through its hook', async () => {
    const t = await setup(true);
    expect(t.notices).toEqual([policy]);
    const r = await t.session.request('update.available', {
      version: '1.4.0',
      channel: 'stable',
      reason: 'recommended',
    });
    expect(r).toEqual({ state: 'accepted' });
    expect(t.asked).toEqual([{ version: '1.4.0', channel: 'stable', reason: 'recommended' }]);
  });

  it('does not offer the feature, and declines, when nothing around it can update', async () => {
    const t = await setup(false);
    expect(t.session.link.features).not.toContain(UPDATE_POLICY_FEATURE);
    expect(t.notices).toEqual([]);
    const r = await t.session.request('update.available', {
      version: '1.4.0',
      channel: 'stable',
      reason: 'recommended',
    });
    expect(r).toMatchObject({ state: 'declined' });
  });

  it('stops taking new work once it drains, and drains at once when nothing is working', async () => {
    const t = await setup(true);
    expect(await t.runner.drain(1000, 5)).toBe(0);
    await expect(
      t.session.request('agent.spawn', {
        orgId: 'org_local' as never,
        runId: 'run_1' as never,
        agentInstanceId: 'agt_1' as never,
        bundle: { digest: `sha256:${'0'.repeat(64)}` as never, kind: 'agent' },
        backend: 'a2a-fake',
        role: 'developer',
        workspace: { mode: 'isolated', key: 'k' },
        lease: { ttlMs: 60_000 },
      }),
    ).rejects.toMatchObject({ error: { code: 'unavailable' } });
  });
});
