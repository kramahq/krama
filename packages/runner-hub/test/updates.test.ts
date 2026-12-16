import { RunnerLink, memoryConnector } from '@kramahq/runner-link';
import { UPDATE_POLICY_FEATURE } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ROLLOUT,
  RunnerHub,
  decideUpdate,
  rolloutBucket,
  type Rollout,
  type UpdatePolicy,
} from '../src/index.js';

const rollout = (r: Partial<Rollout> = {}): Rollout => ({
  ...DEFAULT_ROLLOUT,
  recommended: { stable: '1.4.0', beta: '1.5.0-beta.1' },
  ...r,
});
const auto: UpdatePolicy = { mode: 'auto', channel: 'stable' };
const decide = (version: string, policy: UpdatePolicy = auto, r: Partial<Rollout> = {}) =>
  decideUpdate({ runnerId: 'rnr_a', version, policy, rollout: rollout(r) });

describe('which version a runner is steered to', () => {
  it('moves an old runner to the recommended version, and leaves a current one alone', () => {
    expect(decide('1.2.0')).toMatchObject({
      state: 'available',
      target: '1.4.0',
      reason: 'recommended',
    });
    expect(decide('1.4.0')).toMatchObject({ state: 'current' });
    expect(decide('1.4.0').target).toBeUndefined();
  });

  it('never goes back: a runner newer than the recommended version is current', () => {
    expect(decide('1.6.0')).toMatchObject({ state: 'current' });
    expect(decide('1.6.0').target).toBeUndefined();
    expect(decide('1.5.0-beta.3', auto, { minimum: '1.0.0' }).target).toBeUndefined();
  });

  it('follows the channel of the organisation', () => {
    const beta: UpdatePolicy = { mode: 'auto', channel: 'beta' };
    expect(decide('1.4.0', beta)).toMatchObject({ target: '1.5.0-beta.1' });
    expect(decide('1.4.0', beta).notice).toMatchObject({
      channel: 'beta',
      recommended: '1.5.0-beta.1',
    });
  });

  it('holds a runner outside the staged percentage, and the same runners stay inside as it grows', () => {
    const ids = Array.from({ length: 400 }, (_, i) => `rnr_${i}`);
    const inside = (pct: number) =>
      ids.filter(
        (id) =>
          decideUpdate({
            runnerId: id,
            version: '1.2.0',
            policy: auto,
            rollout: rollout({ percentage: pct }),
          }).state === 'available',
      );
    const at10 = inside(10);
    const at50 = inside(50);
    expect(inside(0)).toEqual([]);
    expect(inside(100)).toHaveLength(ids.length);
    expect(at10.length).toBeGreaterThan(10);
    expect(at10.length).toBeLessThan(80);
    expect(at50.length).toBeGreaterThan(150);
    expect(at50.length).toBeLessThan(250);
    // Raising the percentage only adds runners.
    expect(at10.every((id) => at50.includes(id))).toBe(true);
    expect(decide('1.2.0', auto, { percentage: 0 })).toMatchObject({ state: 'held' });
    expect(rolloutBucket('rnr_a', '1.4.0')).toBe(rolloutBucket('rnr_a', '1.4.0'));
  });

  it('stops everybody on a stop, but not a runner below the minimum', () => {
    expect(decide('1.2.0', auto, { stopped: true })).toMatchObject({ state: 'stopped' });
    expect(decide('1.2.0', auto, { stopped: true }).target).toBeUndefined();
    const forced = decide('1.0.0', auto, { stopped: true, percentage: 0, minimum: '1.1.0' });
    expect(forced).toMatchObject({ state: 'below_minimum', target: '1.4.0', reason: 'minimum' });
    expect(forced.notice.belowMinimum).toBe(true);
  });

  it('asks a runner below the minimum for the minimum itself when nothing is recommended', () => {
    const d = decideUpdate({
      runnerId: 'rnr_a',
      version: '1.0.0',
      policy: auto,
      rollout: { recommended: {}, percentage: 100, stopped: false, minimum: '1.1.0' },
    });
    expect(d).toMatchObject({ state: 'below_minimum', target: '1.1.0' });
  });

  it('waits for an administrator under approve, then moves only up to the approved version', () => {
    const approve: UpdatePolicy = { mode: 'approve', channel: 'stable' };
    expect(decide('1.2.0', approve)).toMatchObject({
      state: 'awaiting_approval',
      recommended: '1.4.0',
    });
    expect(decide('1.2.0', approve).target).toBeUndefined();
    expect(decide('1.2.0', { ...approve, approvedVersion: '1.3.0' })).toMatchObject({
      state: 'available',
      target: '1.3.0',
      reason: 'approved',
    });
    expect(decide('1.3.0', { ...approve, approvedVersion: '1.3.0' })).toMatchObject({
      state: 'awaiting_approval',
    });
  });

  it('keeps a pinned organisation where it is, unless the pin is newer or the runner is too old', () => {
    const pinned: UpdatePolicy = { mode: 'pinned', channel: 'stable', pinnedVersion: '1.2.0' };
    expect(decide('1.2.0', pinned)).toMatchObject({ state: 'pinned' });
    expect(decide('1.3.0', pinned).target).toBeUndefined();
    expect(decide('1.1.0', pinned)).toMatchObject({ target: '1.2.0' });
    expect(decide('1.1.0', pinned, { minimum: '1.3.0' })).toMatchObject({
      state: 'below_minimum',
      target: '1.4.0',
    });
  });

  it('does not steer a version it cannot read', () => {
    expect(decide('dev')).toMatchObject({ state: 'unknown' });
    expect(decide('dev').target).toBeUndefined();
  });
});

const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};
const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

async function dial(hub: RunnerHub, id: string, version: string, features: string[]) {
  const seen: { update?: unknown; asked: { version: string; reason: string }[] } = { asked: [] };
  const link = new RunnerLink({
    connect: memoryConnector((t) =>
      hub.accept(t, { orgId: 'org_a', runnerId: id, kind: 'client' }),
    ),
    runner: { id: id as `rnr_${string}`, kind: 'client', version },
    capabilities,
    features,
    backoff: { initialMs: 5, maxMs: 20 },
    handlers: {
      request: (req) => {
        if (req.method === 'update.available') {
          seen.asked.push(req.params as never);
          return { state: 'accepted' };
        }
        throw new Error(`unexpected ${req.method}`);
      },
    },
  });
  links.push(link);
  link.on('session', (s) => (seen.update = s.update));
  await link.start();
  return { link, seen };
}
const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(f()).toBe(true);
};

describe('the hub and the version policy', () => {
  const current = { policy: auto, rollout: rollout({ minimum: '1.1.0' }) };
  const make = () =>
    new RunnerHub({
      updates: {
        decide: ({ runnerId, version }) => decideUpdate({ runnerId, version, ...current }),
      },
    });

  it('puts the policy in welcome and asks an old runner to update, naming only a version', async () => {
    const hub = make();
    const { seen } = await dial(hub, 'rnr_a', '1.2.0', [UPDATE_POLICY_FEATURE]);
    expect(seen.update).toMatchObject({
      channel: 'stable',
      mode: 'auto',
      minimum: '1.1.0',
      recommended: '1.4.0',
    });
    await until(() => seen.asked.length === 1);
    expect(seen.asked[0]).toEqual({ version: '1.4.0', channel: 'stable', reason: 'recommended' });
    expect(hub.runner('rnr_a')?.update?.state).toBe('available');
  });

  it('says nothing to a runner that did not turn the feature on', async () => {
    const hub = make();
    const { seen } = await dial(hub, 'rnr_a', '1.2.0', []);
    await new Promise((r) => setTimeout(r, 30));
    expect(seen.update).toBeUndefined();
    expect(seen.asked).toEqual([]);
  });

  it('admits a runner below the minimum only to update: no work, no bundles', async () => {
    const hub = make();
    const { link, seen } = await dial(hub, 'rnr_old', '1.0.0', [UPDATE_POLICY_FEATURE]);
    expect(hub.runner('rnr_old')).toMatchObject({ updateRequired: true });
    await until(() => seen.asked.length === 1);
    expect(seen.asked[0]).toMatchObject({ reason: 'minimum' });
    await expect(
      link.request('bundle.fetch', { digest: `sha256:${'0'.repeat(64)}`, offset: 0, maxBytes: 10 }),
    ).rejects.toMatchObject({ error: { code: 'forbidden' } });
    await expect(
      link.request('secret.request', {
        runId: 'run_1' as never,
        agentInstanceId: 'agt_1' as never,
        refs: ['x'],
      }),
    ).rejects.toMatchObject({ error: { code: 'forbidden' } });
  });

  it('announces again after the rollout moves, and only once per version', async () => {
    let r = rollout({ percentage: 0 });
    const hub = new RunnerHub({
      updates: {
        decide: ({ runnerId, version }) =>
          decideUpdate({ runnerId, version, policy: auto, rollout: r }),
      },
    });
    const { seen } = await dial(hub, 'rnr_a', '1.2.0', [UPDATE_POLICY_FEATURE]);
    await new Promise((x) => setTimeout(x, 30));
    expect(seen.asked).toEqual([]);
    r = rollout({ percentage: 100 });
    await hub.refreshUpdates('org_a');
    await hub.refreshUpdates('org_a');
    await until(() => seen.asked.length === 1);
    await new Promise((x) => setTimeout(x, 30));
    expect(seen.asked).toHaveLength(1);
  });

  it('keeps the last report of a runner and stops giving a draining runner work', async () => {
    const hub = make();
    const { link } = await dial(hub, 'rnr_a', '1.2.0', [UPDATE_POLICY_FEATURE]);
    await link.emit('runner.update', {
      state: 'draining',
      version: '1.4.0',
      at: '2026-12-16T09:00:00Z',
    });
    await until(() => hub.runner('rnr_a')?.draining === true);
    expect(hub.runner('rnr_a')?.lastUpdate).toMatchObject({ state: 'draining', version: '1.4.0' });
  });
});
