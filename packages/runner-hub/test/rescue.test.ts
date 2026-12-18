import { RunnerLink, memoryConnector, type RescueResponse } from '@kramahq/runner-link';
import { RESCUE_FEATURE } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_ROLLOUT, RunnerHub, decideUpdate, rescueHint } from '../src/index.js';

/**
 * The hub's side of the rescue channel (feature `rescue`): a runner whose WebSocket is blocked polls the hub's desk, is
 * listed as reaching the service through the fallback, is told "connect now" when the hub wants it, and leaves the list
 * when its WebSocket is up again.
 */
const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};
const links: RunnerLink[] = [];
const hubs: RunnerHub[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
  for (const h of hubs.splice(0)) h.close();
});
const who = { orgId: 'org_a', runnerId: 'rnr_a', kind: 'client' as const };
const until = async (cond: () => boolean, ms = 3000) => {
  const stop = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > stop) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** A runner that dials the hub over memory pipes and polls its desk directly; `blocked` stands for a proxy. */
function blockedRunner(hub: RunnerHub) {
  const state = { blocked: true, polls: 0 };
  const dial = memoryConnector((t) => hub.accept(t, who));
  const link = new RunnerLink({
    // The connector sees the block first: a refused upgrade.
    connect: () => (state.blocked ? Promise.reject(new Error('refused by the proxy')) : dial()),
    runner: { id: 'rnr_a', kind: 'client', version: '1.0.0' },
    capabilities,
    // Three quick attempts, then a long wait: only a "connect now" brings it back quickly.
    backoff: { initialMs: 5, factor: 50, maxMs: 10_000 },
    rescue: {
      poll: async (poll, { signal }): Promise<RescueResponse> => {
        state.polls++;
        const r = await hub.rescue.poll(who, poll, signal);
        return { status: r.status, body: r.body };
      },
      classify: () => 'ws_refused',
    },
  });
  links.push(link);
  return { link, state };
}

describe('the rescue channel on the hub', () => {
  it('turns the feature on for a runner that offers it', async () => {
    const hub = new RunnerHub();
    hubs.push(hub);
    const link = new RunnerLink({
      connect: memoryConnector((t) => hub.accept(t, who)),
      runner: { id: 'rnr_a', kind: 'client', version: '1.0.0' },
      capabilities,
      features: [RESCUE_FEATURE],
    });
    links.push(link);
    expect((await link.start()).features).toContain(RESCUE_FEATURE);
  });

  it('lists a blocked runner as reaching it through the fallback, and tells it to connect when it is wanted', async () => {
    const hub = new RunnerHub();
    hubs.push(hub);
    const { link, state } = blockedRunner(hub);
    void link.start().catch(() => undefined);
    await until(() => hub.fallback('rnr_a') !== undefined);
    expect(hub.fallback('rnr_a')).toMatchObject({
      reason: 'ws_refused',
      attempts: 3,
      hint: rescueHint('ws_refused'),
    });
    expect(hub.rescue.list({ orgId: 'org_a' })).toHaveLength(1);

    // The block is lifted and the hub has work for the runner: it does not wait out its backoff.
    state.blocked = false;
    const t0 = Date.now();
    await hub.whenConnected('rnr_a', { timeoutMs: 2000 });
    await until(() => link.state === 'connected');
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(hub.fallback('rnr_a')).toBeUndefined();
    expect(hub.rescue.list()).toEqual([]);
  });

  it('tells a revoked runner on the rescue channel to stop', async () => {
    const hub = new RunnerHub();
    hubs.push(hub);
    const { link } = blockedRunner(hub);
    const started = link.start();
    started.catch(() => undefined);
    await until(() => hub.rescue.entry('rnr_a')?.held === true);
    hub.revoke('rnr_a', 'removed by an administrator');
    await expect(started).rejects.toMatchObject({ code: 'revoked' });
  });

  it('tells a runner below the minimum version which version to update to', async () => {
    const hub = new RunnerHub({
      updates: {
        decide: ({ runnerId, version }) =>
          decideUpdate({
            runnerId,
            version,
            policy: { mode: 'auto', channel: 'stable' },
            rollout: {
              ...DEFAULT_ROLLOUT,
              minimum: '1.1.0',
              recommended: { stable: '1.4.0', beta: '1.5.0-beta.1' },
            },
          }),
      },
    });
    hubs.push(hub);
    const r = await hub.rescue.poll(who, {
      reason: 'ws_closed',
      attempts: 3,
      runnerVersion: '1.0.0',
    });
    expect(r.body).toMatchObject({ directive: { do: 'update', version: '1.4.0' } });
  });
});
