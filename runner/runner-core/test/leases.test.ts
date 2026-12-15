import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  ControlFailure,
  LinkServer,
  ManualClock,
  StreamAbortedError,
  memoryConnector,
  type ServerSession,
} from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { LeaseKeeper, LinkedRunner, bundleDigestOf, type LeaseAnswer } from '../src/index.js';
import { definition, fakeBackend } from './fixtures/agent.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

describe('a lease on the runner, on a clock moved by hand', () => {
  const rig = (answer: () => LeaseAnswer[] | 'unreachable' = () => []) => {
    const clock = new ManualClock();
    const asked: string[][] = [];
    const events: string[] = [];
    const released: string[] = [];
    let has = true;
    const keeper = new LeaseKeeper({
      clock,
      renew: async (runIds) => {
        asked.push(runIds);
        const a = answer();
        if (a === 'unreachable') throw new Error('no route to the control plane');
        return a;
      },
      release: async (runId) => void released.push(runId),
      hasAgents: () => has,
      onChange: (e) => events.push(`${e.runId}:${e.state}`),
    });
    return { clock, keeper, asked, events, released, noAgents: () => (has = false) };
  };

  it('renews every third of the time, and the run stays open while the answer is `held`', async () => {
    const r = rig(() => [{ runId: 'run_1', state: 'held', ttlMs: 3000 }]);
    r.keeper.grant('run_1', 3000);
    await r.clock.advance(999);
    expect(r.asked).toHaveLength(0);
    await r.clock.advance(1);
    expect(r.asked).toEqual([['run_1']]);
    await r.clock.advance(10_000);
    expect(r.asked.length).toBeGreaterThanOrEqual(10);
    expect(r.keeper.lapsed('run_1')).toBe(false);
    expect(r.events.filter((e) => e !== 'run_1:renewed')).toEqual([]);
    r.keeper.close();
  });

  it('lapses when no renewal gets through in time, and is open again when the control plane says held', async () => {
    let mode: 'unreachable' | 'held' = 'unreachable';
    const r = rig(() =>
      mode === 'held' ? [{ runId: 'run_1', state: 'held', ttlMs: 3000 }] : 'unreachable',
    );
    r.keeper.grant('run_1', 3000);
    await r.clock.advance(2999);
    expect(r.keeper.lapsed('run_1')).toBe(false);
    await r.clock.advance(1);
    expect(r.keeper.lapsed('run_1')).toBe(true);
    expect(r.events).toEqual(['run_1:lapsed']);
    // It keeps asking while fenced.
    const tries = r.asked.length;
    await r.clock.advance(5000);
    expect(r.asked.length).toBeGreaterThan(tries);
    expect(r.keeper.lapsed('run_1')).toBe(true);
    mode = 'held';
    await r.clock.advance(1000);
    expect(r.keeper.lapsed('run_1')).toBe(false);
    expect(r.events).toEqual(['run_1:lapsed', 'run_1:renewed']);
    r.keeper.close();
  });

  it('counts from when the answer arrived, so a machine that slept is fenced at once', async () => {
    const r = rig(() => 'unreachable');
    r.keeper.grant('run_1', 3000);
    // The clock jumps (the machine slept) without a timer firing on time: the first look finds the lease run out.
    await r.clock.advance(60_000);
    expect(r.keeper.lapsed('run_1')).toBe(true);
    r.keeper.close();
  });

  it('stops the run when the control plane says it is released, and stops asking about runs it has no agents for', async () => {
    const r = rig(() => [{ runId: 'run_1', state: 'released' }]);
    r.keeper.grant('run_1', 3000);
    await r.clock.advance(1000);
    expect(r.released).toEqual(['run_1']);
    expect(r.events).toEqual(['run_1:released']);
    expect(r.keeper.lapsed('run_1')).toBe(false);

    const n = r.asked.length;
    const q = rig();
    q.keeper.grant('run_2', 3000);
    q.noAgents();
    await q.clock.advance(5000);
    expect(q.asked).toHaveLength(0);
    expect(n).toBe(1);
    r.keeper.close();
    q.keeper.close();
  });
});

describe('a runner fences a run whose lease lapsed', () => {
  const open: { runner: LinkedRunner; server: LinkServer; dir: string }[] = [];
  afterEach(async () => {
    for (const o of open.splice(0)) {
      await o.runner.shutdown();
      o.server.close();
      rmSync(o.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  it('refuses new A2A streams with `lease_lapsed`, takes them again once held, and stops the run when released', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'krama lease '));
    const bundle = new TextEncoder().encode(JSON.stringify({ definition: definition() }));
    const digest = bundleDigestOf(bundle);
    let mode: 'held' | 'unreachable' | 'released' = 'held';
    const renewals: string[] = [];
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
          if (req.method === 'lease.renew') {
            renewals.push(mode);
            if (mode === 'unreachable')
              throw new ControlFailure({ code: 'unavailable', message: 'down', retryable: true });
            const runIds = (req.params as { runIds: string[] }).runIds;
            return {
              leases: runIds.map((runId) =>
                mode === 'held'
                  ? { runId, state: 'held', ttlMs: 3000 }
                  : { runId, state: 'released' },
              ),
            };
          }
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
    const clock = new ManualClock();
    const lease: string[] = [];
    const runner = new LinkedRunner({
      runtime: {
        catalog,
        ids: { next: (p) => `${p}_1` },
        clock: { now: () => new Date() },
        secrets: { resolve: async () => undefined },
        dataDir: dir,
        resolveCommand: () => ({ command: process.execPath, args: [FAKE] }),
        ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        restart: { max: 0, backoffMs: 5 },
        health: { intervalMs: 0, timeoutMs: 1000, maxFailures: 3 },
        stopGraceMs: 1500,
      },
      connect: memoryConnector((t) =>
        server.accept(t, { orgId: 'org_local', runnerId: 'rnr_t', kind: 'inprocess' }),
      ),
      runner: { id: 'rnr_t', kind: 'inprocess', version: '0.0.0' },
      capabilities: {
        os: { platform: 'linux', arch: 'x64' },
        backends: [],
        labels: [],
        capacity: { maxAgents: 1, runningAgents: 0 },
      },
      clock,
      backoff: { initialMs: 10, maxMs: 100 },
      onLease: (e) => lease.push(e.state),
    });
    open.push({ runner, server, dir });
    await runner.start();
    const session: ServerSession = server.session('rnr_t')!;
    await session.request('agent.spawn', {
      orgId: 'org_local',
      runId: 'run_1',
      agentInstanceId: 'agt_1',
      bundle: { digest, kind: 'agent' },
      backend: 'a2a-fake',
      role: 'developer',
      workspace: { mode: 'shared', key: 'run_1' },
      lease: { ttlMs: 3000 },
    });

    let n = 0;
    const card = async () => {
      const s = session.openStream({
        target: { kind: 'agent', agentInstanceId: 'agt_1' },
        runId: 'run_1',
        method: 'GET',
        path: '/.well-known/agent-card.json',
        headers: [],
        requestId: `card-req-${++n}`,
        replay: 'idempotent',
        noBody: true,
      });
      return (await s.response).status;
    };
    const refusal = async () => {
      const e = await card().then(
        () => undefined,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(StreamAbortedError);
      return {
        code: (e as StreamAbortedError).code,
        dispatched: (e as StreamAbortedError).dispatched,
      };
    };
    // One renewal interval (a third of the lease) at a time, waiting for its round trip over the real pipe.
    const tick = async (steps: number) => {
      for (let i = 0; i < steps; i++) {
        const before = renewals.length;
        await clock.advance(1000);
        await until(() => renewals.length > before);
        await new Promise((r) => setTimeout(r, 30));
      }
    };

    expect(await card()).toBe(200);

    // The control plane cannot be reached: nothing renews, and when the lease runs out the run is fenced.
    mode = 'unreachable';
    await tick(1);
    expect(await card()).toBe(200);
    await tick(2);
    expect(await refusal()).toEqual({ code: 'lease_lapsed', dispatched: false });
    expect(lease).toContain('lapsed');

    // The agent kept its state meanwhile, and the control plane says the run is still ours: fenced no more.
    mode = 'held';
    await tick(1);
    await until(() => lease.includes('renewed'));
    expect(await card()).toBe(200);

    // The control plane placed the run elsewhere: the runner stops its agents.
    mode = 'released';
    await tick(1);
    await until(() => lease.includes('released'));
    await until(() => runner.core.list().length === 0);
    expect(renewals.at(-1)).toBe('released');
  });
});
