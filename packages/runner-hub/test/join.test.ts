import { RunnerLink, createMemoryPipe } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { JoinTokenError, JoinTokens, RunnerHub } from '../src/index.js';

const capabilities = {
  os: { platform: 'linux' as const, arch: 'arm64' },
  backends: [],
  labels: ['hosted'],
  capacity: { maxAgents: 4, runningAgents: 0 },
};
const scope = { orgId: 'org_a', runId: 'run_1', runnerId: 'rnr_hosted_1' };
const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

describe('join tokens', () => {
  it('are scoped, signed, short-lived and used once', () => {
    let now = 1_000;
    const tokens = new JoinTokens({ now: () => now });
    const t = tokens.mint(scope, 60_000);
    expect(tokens.redeem(t)).toEqual(scope);
    expect(() => tokens.redeem(t)).toThrow(/used/);

    const old = tokens.mint(scope, 1000);
    now += 1000;
    expect(() => tokens.redeem(old)).toThrow(/expired/);

    const other = new JoinTokens({ now: () => now }).mint(scope, 60_000);
    expect(() => tokens.redeem(other)).toThrow(/bad_signature/);
    // Altering the scope breaks the signature.
    const [p, body, mac] = tokens.mint(scope, 60_000).split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), org: 'org_b' }),
    ).toString('base64url');
    expect(() => tokens.redeem(`${p}.${forged}.${mac}`)).toThrow(JoinTokenError);
    expect(() => tokens.redeem('nonsense')).toThrow(/malformed/);
  });

  it('never put the token in the error', () => {
    const tokens = new JoinTokens();
    const t = tokens.mint(scope, 60_000);
    tokens.redeem(t);
    try {
      tokens.redeem(t);
    } catch (e) {
      expect(String(e)).not.toContain(t);
    }
  });
});

describe('hosted runners join the hub with a token', () => {
  it('admits the runner as hosted for its run, and resolves whenConnected', async () => {
    const joinTokens = new JoinTokens();
    const hub = new RunnerHub({ joinTokens });
    const waiting = hub.whenConnected(scope.runnerId, { timeoutMs: 2000 });
    const token = joinTokens.mint(scope, 60_000);
    const pipe = createMemoryPipe();
    hub.acceptJoin(pipe.b, token);
    const link = new RunnerLink({
      connect: async () => pipe.a,
      runner: { id: scope.runnerId as `rnr_${string}`, kind: 'hosted', version: '1.0.0' },
      capabilities,
    });
    links.push(link);
    await link.start();
    await waiting;
    expect(hub.runner(scope.runnerId)).toMatchObject({
      orgId: 'org_a',
      kind: 'hosted',
      runId: 'run_1',
      connected: true,
    });
  });

  it('shows up in the runner registry as hosted, and leaves it when released', async () => {
    const joinTokens = new JoinTokens();
    const hub = new RunnerHub({ joinTokens });
    const waiting = hub.whenConnected(scope.runnerId, { timeoutMs: 2000 });
    const pipe = createMemoryPipe();
    hub.acceptJoin(pipe.b, joinTokens.mint(scope, 60_000));
    const link = new RunnerLink({
      connect: async () => pipe.a,
      runner: { id: scope.runnerId as `rnr_${string}`, kind: 'hosted', version: '1.0.0' },
      capabilities,
    });
    links.push(link);
    await link.start();
    await waiting;
    expect(hub.registry.get(scope.runnerId)).toMatchObject({ state: 'connected', kind: 'hosted' });
    link.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(hub.registry.get(scope.runnerId)?.state).toBe('disconnected');
    // The sandbox is released: the engine has no grace period to wait out for it.
    hub.forgetRunner(scope.runnerId);
    await new Promise((r) => setTimeout(r, 20));
    expect(hub.registry.get(scope.runnerId)).toBeUndefined();
    expect(hub.runner(scope.runnerId)).toBeUndefined();
  });

  it('refuses a token that does not check, and closes the connection', () => {
    const hub = new RunnerHub({ joinTokens: new JoinTokens() });
    const pipe = createMemoryPipe();
    expect(() => hub.acceptJoin(pipe.b, 'krj1.x.y')).toThrow(JoinTokenError);
    expect(pipe.b.open).toBe(false);
    expect(hub.runners()).toEqual([]);
  });

  it('whenConnected times out and honours abort', async () => {
    const hub = new RunnerHub();
    await expect(hub.whenConnected('rnr_x', { timeoutMs: 10 })).rejects.toThrow(/did not connect/);
    const ac = new AbortController();
    const p = hub.whenConnected('rnr_x', { timeoutMs: 5000, signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow(/canceled/);
  });
});

describe('a sandbox that joins is admitted like any runner', () => {
  it('is refused when its organisation is over its runner limit, and the token is still spent', async () => {
    const joinTokens = new JoinTokens();
    const asked: { orgId: string; kind: string; others: number }[] = [];
    const hub = new RunnerHub({
      joinTokens,
      admit: (identity, others) => {
        asked.push({ orgId: identity.orgId, kind: identity.kind, others });
        return 'runner limit reached';
      },
    });
    const pipe = createMemoryPipe();
    hub.acceptJoin(pipe.b, joinTokens.mint(scope, 60_000));
    expect(asked).toEqual([{ orgId: 'org_a', kind: 'hosted', others: 0 }]);
    expect(pipe.b.open).toBe(false);
    expect(hub.runners()).toEqual([]);
  });
});
