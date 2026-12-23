import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry, ProcessAgentRuntime } from '@kramahq/agent-runtime';
import { A2AGateway } from '@kramahq/gateway';
import { API_BASE_PATH, ORG_LOCAL, type EventEnvelope, type Run } from '@kramahq/contract';
import type { Clock } from '@kramahq/engine';
import { firstMessage } from '@kramahq/orchestrator-mcp';
import { HIBERNATE_JOB } from '@kramahq/engine';
import { createHash, randomBytes } from 'node:crypto';
import { RunnerLink, memoryConnector } from '@kramahq/runner-link';
import { WORKSPACE_CHANGES_FEATURE, changesObjectPath } from '@kramahq/runner-protocol';
import { openOn, openPglite, type OpenedStore } from '@kramahq/store';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

/**
 * Two servers on one database (M13.6b), in one process: each has its own home, its own hub and its own orchestrator
 * runner, and they share the embedded database and talk through its LISTEN/NOTIFY, as two pods would through Postgres.
 * The orchestrator is not a model: what it is sent can be read, and nothing is spent.
 */
const TOKEN = 'test-token-0123456789abcdef';

// No test here may wait for ever: each gets a minute, and so does closing what it opened.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const IDENTITY_KEY = new Uint8Array(32).fill(7);
const user = { type: 'user' as const, id: 'u_local', name: 'Local user' };

class ManualClock implements Clock {
  private t = Date.parse('2030-01-01T00:00:00.000Z');
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

const homes: string[] = [];
const open: Krama[] = [];
const bases: OpenedStore[] = [];
const apps: FastifyInstance[] = [];
const links: RunnerLink[] = [];
let clock: ManualClock;
let errors: [unknown, string][];
let sent: { runId: string | undefined; text: string }[];
/** Ends the open turns the way a model does when it has said what it had to. */
const turnEnders: (() => void)[] = [];
const endTurns = () => turnEnders.splice(0).forEach((end) => end());

beforeEach(() => {
  clock = new ManualClock();
  errors = [];
  sent = [];
  const spawned = new Map<string, { id: string; url: string; role: string; backend: string }>();
  let n = 0;
  vi.spyOn(ProcessAgentRuntime.prototype, 'spawn').mockImplementation(async (spec) => {
    const id = spec.instanceId ?? `agt_fake${++n}`;
    const agent = {
      id,
      url: `http://127.0.0.1:1/${id}`,
      role: spec.definition.role,
      backend: 'a2a-demo',
    };
    spawned.set(id, agent);
    return { ...agent, status: 'idle', startedAt: new Date().toISOString() } as never;
  });
  vi.spyOn(ProcessAgentRuntime.prototype, 'ref').mockImplementation((id) => spawned.get(id));
  vi.spyOn(ProcessAgentRuntime.prototype, 'stop').mockImplementation(
    async () => undefined as never,
  );
  // A turn stays open until the runner ends it, as a real one would while it works.
  vi.spyOn(A2AGateway.prototype, 'send').mockImplementation(async function* (_agent, message) {
    sent.push({ runId: message.correlation?.runId, text: message.text });
    yield { kind: 'state', state: 'working', taskId: `t${sent.length}`, contextId: 'ctx' } as never;
    let finished = false;
    await new Promise<void>((resolve) => {
      if (message.signal?.aborted) return resolve();
      message.signal?.addEventListener('abort', () => resolve(), { once: true });
      turnEnders.push(() => {
        finished = true;
        resolve();
      });
    });
    if (finished)
      yield { kind: 'state', state: 'completed', text: 'done', taskId: `t${sent.length}` } as never;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const l of links.splice(0)) l.close();
  for (const a of apps.splice(0)) await a.close().catch(() => undefined);
  // Every server (and with it its bus, relay and runners) closes before the database it shares does: a query that is still
  // running when an embedded database closes never returns.
  await Promise.allSettled(open.splice(0).map((k) => k.close()));
  for (const b of bases.splice(0)) await b.close().catch(() => undefined);
});
afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

/**
 * Each test starts two servers: the one that shows how runs, runners and events are shared runs by default; the rest (more
 * crash and shutdown cases, three servers, the probes) run with KRAMA_SLOW_TESTS=1, as CI and releases do.
 */
const slowIt = it.skipIf(process.env.KRAMA_SLOW_TESTS !== '1');

interface Cluster {
  a: Krama;
  b: Krama;
}

/**
 * Two servers on a new embedded database. Nothing runs by itself: leases are renewed, heartbeats written and lapsed leases
 * looked for when a test says so, against the one manual clock.
 */
async function cluster(
  o: { b?: { preferClientRunner?: boolean }; postgres?: string } = {},
): Promise<Cluster> {
  // On real Postgres each server has a pool of its own, and the bus is LISTEN/NOTIFY across connections.
  const base = o.postgres ? undefined : await openPglite();
  if (base) bases.push(base);
  const boot = async (id: string, extra: { preferClientRunner?: boolean } = {}): Promise<Krama> => {
    const home = mkdtempSync(join(tmpdir(), `krama-${id}-`));
    homes.push(home);
    const backends = BackendRegistry.withBuiltins();
    backends.register(DEMO_BACKEND, 'user');
    const k = await createKrama({
      home,
      // Each server has a database handle of its own over the one database, as two processes would.
      ...(o.postgres
        ? { databaseUrl: o.postgres }
        : { store: await openOn(base!.db, async () => undefined) }),
      identityKey: IDENTITY_KEY,
      packs: [DEMO_PACK],
      definitions: DEMO_DEFINITIONS,
      backends,
      clock,
      tickMs: 3_600_000,
      policy: { defaultDelegation: 'krama' },
      replicas: {
        id,
        heartbeatMs: 0,
        renewEveryMs: 0,
        takeoverEveryMs: 0,
        announceEveryMs: 0,
        clock: () => clock.now(),
        leaseMs: 30_000,
        livenessMs: 20_000,
        callDeadlineMs: 400,
      },
      onError: (e, where) => void errors.push([e, where]),
      ...extra,
    });
    open.push(k);
    return k;
  };
  const a = await boot('rep_a');
  const b = await boot('rep_b', o.b);
  // Each has heard of the other.
  await a.replicas!.membership.tick();
  await b.replicas!.membership.tick();
  await a.replicas!.membership.tick();
  return { a, b };
}

const until = async (cond: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const quiet = (ms = 120) => new Promise((r) => setTimeout(r, ms));
const statusOf = async (k: Krama, id: string) =>
  (await k.ports.store.runs.get(id))?.value.run.status;
const sentTo = (id: string) => sent.filter((s) => s.runId === id);
const holderOf = async (k: Krama, id: string) =>
  (await k.ports.store.runs.get(id)) &&
  (await k.replicas!.ownership.lease(ORG_LOCAL, id))?.replicaId;

/** A run started on `k`: it has an orchestrator there, and `k` holds its lease. */
async function startOn(k: Krama, text = 'work'): Promise<string> {
  const run = await k.engine.runs.create({ packId: DEMO_PACK.id, input: { text } }, user);
  await k.startRun(run);
  await until(() => sentTo(run.id).length >= 1, 'the orchestrator to be sent its first message');
  return run.id;
}

describe('run ownership', () => {
  slowIt(
    'lets one server drive a run: the one that started it holds the lease and the other is told so',
    async () => {
      const { a, b } = await cluster();
      const id = await startOn(a);
      expect(await holderOf(b, id)).toBe('rep_a');
      expect(a.runner.isDriving(id)).toBe(true);
      expect(await b.replicas!.ownership.acquire(ORG_LOCAL, id)).toEqual({
        mine: false,
        holder: 'rep_a',
      });
      // Starting it again on the other server changes nothing: one orchestrator, one first message.
      await b.runner.start(id);
      await quiet();
      expect(b.runner.isDriving(id)).toBe(false);
      expect(sentTo(id)).toHaveLength(1);
      expect(errors).toEqual([]);
    },
  );

  slowIt('does not interrupt a run another server drives when this one starts', async () => {
    const { a } = await cluster();
    const id = await startOn(a);
    // A third server starts on the same database while the run is being driven.
    const c = await (async () => {
      const home = mkdtempSync(join(tmpdir(), 'krama-c-'));
      homes.push(home);
      const backends = BackendRegistry.withBuiltins();
      backends.register(DEMO_BACKEND, 'user');
      const k = await createKrama({
        home,
        store: await openOn(bases[0]!.db, async () => undefined),
        identityKey: IDENTITY_KEY,
        packs: [DEMO_PACK],
        definitions: DEMO_DEFINITIONS,
        backends,
        clock,
        tickMs: 3_600_000,
        replicas: {
          id: 'rep_c',
          heartbeatMs: 0,
          renewEveryMs: 0,
          takeoverEveryMs: 0,
          announceEveryMs: 0,
          clock: () => clock.now(),
        },
        onError: (e, where) => void errors.push([e, where]),
      });
      open.push(k);
      return k;
    })();
    await quiet();
    expect(await statusOf(c, id)).toBe('running');
    expect(c.runner.isDriving(id)).toBe(false);
    expect(sentTo(id)).toHaveLength(1);
  });

  it('hands a command to the server that drives the run: pausing on one and resuming on the other wakes the orchestrator where it lives', async () => {
    const { a, b } = await cluster();
    const id = await startOn(a);
    // The server that started the run holds it; the other is told so, and starting it there again changes nothing.
    expect(await holderOf(b, id)).toBe('rep_a');
    expect(await b.replicas!.ownership.acquire(ORG_LOCAL, id)).toEqual({
      mine: false,
      holder: 'rep_a',
    });
    await b.runner.start(id);
    expect(b.runner.isDriving(id)).toBe(false);
    expect(sentTo(id)).toHaveLength(1);
    // A person pauses through server B. Its event reaches A's drive, which ends the orchestrator's turn.
    await b.engine.runs.pause(id, user);
    await until(async () => (await statusOf(a, id)) === 'paused', 'the pause');
    // ...and resumes through B: the command is carried out on A, which sends the orchestrator its resume message.
    // Waking a hibernated run is the driving server's work: a resume that arrives on B is carried out on A.
    const awake = {
      a: vi.spyOn(a.engines.forOrg(ORG_LOCAL).hibernation, 'ensureAwake'),
      b: vi.spyOn(b.engines.forOrg(ORG_LOCAL).hibernation, 'ensureAwake'),
    };
    await b.runner.resume(id, user, ORG_LOCAL);
    await until(() => sentTo(id).length === 2, 'the orchestrator to be told to carry on');
    expect(awake.a).toHaveBeenCalledWith(id);
    expect(awake.b).not.toHaveBeenCalled();
    expect(sentTo(id)[1]!.text).toBe(firstMessage('resume'));
    expect(b.runner.isDriving(id)).toBe(false);
    expect(a.runner.isDriving(id)).toBe(true);
    // A question the orchestrator asked is answered through B: its answer reaches the orchestrator on A.
    const dec = await a.engine.decisions.request({
      decision: {
        id: a.ports.ids.next('dec'),
        kind: 'input',
        runId: id as Run['id'],
        title: 'Which one?',
        question: 'Which one?',
        createdAt: clock.now().toISOString(),
        links: {},
        options: [
          {
            id: 'answer',
            label: 'Answer',
            style: 'primary',
            input: { required: true, label: 'Your answer', kind: 'markdown' },
            effect: 'Sent to the orchestrator, which continues',
          },
        ],
      },
    });
    await b.engine.decisions.resolve(dec.id, { optionId: 'answer', input: 'the first' }, user);
    endTurns(); // the orchestrator had asked, so its turn was over; the answer is its next message
    await until(
      () => sentTo(id).some((m) => m.text.includes('the first')),
      'the answer to reach the orchestrator',
    );
    expect(errors).toEqual([]);
  });

  slowIt('stops a run driven elsewhere from any server', async () => {
    const { a, b } = await cluster();
    const id = await startOn(a);
    await b.engine.runs.stop(id, user);
    await b.runner.stop(id, ORG_LOCAL);
    await until(() => !a.runner.isDriving(id), 'the drive on the other server to end');
    expect(await statusOf(b, id)).toBe('stopped');
    expect(await holderOf(a, id)).toBeUndefined(); // released: nobody holds a finished run
  });

  slowIt(
    'refuses a command, and says so, when the server that holds the run does not answer',
    async () => {
      const { a, b } = await cluster();
      const id = await startOn(a);
      // A's side of the network is cut: its lease is live, so B cannot take the run, and cannot reach it either.
      (b.replicas!.bus as unknown as { publish: () => Promise<void> }).publish = async () =>
        undefined;
      const failing = b.runner.resume(id, user, ORG_LOCAL);
      await expect(failing).rejects.toThrow(/did not answer/);
      expect(sentTo(id)).toHaveLength(1);
    },
    150_000,
  );
});

describe('taking a run over', () => {
  it('moves a run to another server when its lease lapses: recovered as after a crash, and the old holder is fenced off', async () => {
    const { a, b } = await cluster();
    const id = await startOn(a);
    const before = (await b.replicas!.ownership.lease(ORG_LOCAL, id))!;
    expect(before.token).toBe(1);
    // A stops renewing (it is paused, or gone) and the lease runs out.
    clock.advance(31_000);
    await b.replicas!.membership.tick(); // A has not been heard from: it is no longer live
    expect(b.replicas!.membership.isLive('rep_a')).toBe(false);
    expect(await b.replicas!.takeover.scan()).toEqual([id]);
    await until(() => sentTo(id).length === 2, 'the new owner to restart the orchestrator');
    expect(sentTo(id)[1]!.text).toBe(firstMessage('resume'));
    const after = (await b.replicas!.ownership.lease(ORG_LOCAL, id))!;
    expect(after).toMatchObject({ replicaId: 'rep_b', token: 2 });
    expect(b.runner.isDriving(id)).toBe(true);
    const events = await b.ports.events.read({ topics: [`run:${id}`], limit: 100 });
    expect(
      events
        .filter((e) => e.type === 'run.updated')
        .map((e) => (e.data as { status: string }).status),
    ).toContain('interrupted');

    // The old holder comes back, finds it lost the run and stops driving it: no second orchestrator is told anything.
    expect(await a.replicas!.ownership.renewNow()).toEqual([id]);
    await until(() => !a.runner.isDriving(id), 'the old drive to stop');
    await quiet();
    expect(sentTo(id)).toHaveLength(2);
    expect(await statusOf(a, id)).toBe('running');
    expect(errors).toEqual([]);
  });

  slowIt(
    'carries on a run�s hibernation where the run is driven: a job claimed by the other server, a takeover',
    async () => {
      const { a, b } = await cluster();
      const id = await startOn(a);
      const handled = {
        a: vi.spyOn(a.engines.forOrg(ORG_LOCAL).hibernation, 'handleJob').mockResolvedValue(),
        b: vi.spyOn(b.engines.forOrg(ORG_LOCAL).hibernation, 'handleJob').mockResolvedValue(),
      };
      // The job to look at a waiting run is claimed by B's timer loop; the run is A's, so A looks at it.
      await b.ports.store.jobs!.enqueue({
        kind: HIBERNATE_JOB,
        dueAt: clock.now().toISOString(),
        payload: { runId: id },
        owner: `run:${id}`,
      });
      await b.ticker!.tick();
      await until(() => handled.a.mock.calls.length === 1, 'the driving server to look at the run');
      expect(handled.b).not.toHaveBeenCalled();

      // The run was hibernated when its server went away: the server that takes it over puts it back.
      const rec = (await a.ports.store.runs.get(id))!;
      await a.ports.store.runs.put(
        {
          ...rec.value,
          run: {
            ...rec.value.run,
            hibernation: { state: 'hibernated', since: clock.now().toISOString() },
          },
        } as never,
        rec.version,
      );
      const awake = vi
        .spyOn(b.engines.forOrg(ORG_LOCAL).hibernation, 'ensureAwake')
        .mockResolvedValue();
      clock.advance(31_000);
      await b.replicas!.membership.tick();
      expect(await b.replicas!.takeover.scan()).toEqual([id]);
      expect(awake).toHaveBeenCalledWith(id);
      expect(errors).toEqual([]);
    },
  );

  slowIt(
    'shares the runner rollout: a minimum version set on one server holds back an old runner held by the other',
    async () => {
      const { a, b } = await cluster();
      const link = new RunnerLink({
        connect: memoryConnector((t) =>
          b.runners.hub.accept(t, { orgId: ORG_LOCAL, runnerId: 'rnr_old', kind: 'client' }),
        ),
        runner: { id: 'rnr_old' as `rnr_${string}`, kind: 'client', version: '1.0.0' },
        capabilities: {
          os: { platform: 'linux', arch: 'x64' },
          backends: [],
          labels: [],
          capacity: { maxAgents: 1, runningAgents: 0 },
        },
      });
      links.push(link);
      await link.start();
      await until(
        () => a.runners.hub.runner('rnr_old')?.connected === true,
        'A to hear of the runner',
      );
      expect(a.runners.hub.runner('rnr_old')?.updateRequired).toBe(false);
      // The platform administrator raises the minimum on A; B's runner is below it, and both servers know it takes no work.
      await a.runnerUpdates.update(
        { minimum: '2.0.0' },
        { id: 'u_local', name: 'Local user', memberships: [], permissions: [] } as never,
        { type: 'user', id: 'u_local', name: 'Local user' },
        ORG_LOCAL,
      );
      expect((await b.runnerUpdates.view(ORG_LOCAL, false)).minimum).toBe('2.0.0');
      await until(
        () => b.runners.hub.runner('rnr_old')?.updateRequired === true,
        'B to hold the runner back',
      );
      await until(
        () => a.runners.hub.runner('rnr_old')?.updateRequired === true,
        'A to see it held back',
      );
      expect(errors).toEqual([]);
    },
  );

  slowIt(
    'takes over at once, on its goodbye, what a server that shut down cleanly was driving',
    async () => {
      const { a, b } = await cluster();
      const id = await startOn(a);
      await a.close();
      open.splice(open.indexOf(a), 1);
      // Its goodbye is enough: the other server looks for what lapsed as soon as a replica leaves.
      await until(() => sentTo(id).length === 2, 'the other server to restart the orchestrator');
      expect(await b.replicas!.ownership.lease(ORG_LOCAL, id)).toMatchObject({
        replicaId: 'rep_b',
        token: 2,
      });
      expect(b.runner.isDriving(id)).toBe(true);
    },
  );

  slowIt(
    'leaves a run that nobody drives alone when its server shut down and the run was finished or is waiting on a person',
    async () => {
      const { a, b } = await cluster();
      const id = await startOn(a);
      await a.engine.runs.pause(id, user);
      await until(async () => (await statusOf(b, id)) === 'paused', 'the pause');
      await a.close();
      open.splice(open.indexOf(a), 1);
      await b.replicas!.membership.tick();
      await b.replicas!.takeover.scan();
      await quiet();
      // Taken, found paused (a person's to resume), and given back: it stays paused and nothing was sent.
      expect(await statusOf(b, id)).toBe('paused');
      expect(sentTo(id)).toHaveLength(1);
    },
  );
});

describe('what is shared between servers', () => {
  it('shows an event stream on one server the events appended on another, and takes a ticket made on the other', async () => {
    const { a, b } = await cluster();
    const config = loadConfig({
      argv: ['--home', homes[1]!, '--token', TOKEN, '--port', '0'],
      env: {},
    });
    const app = await buildApi({ krama: b, config, validateResponses: true, heartbeatMs: 40 });
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}${API_BASE_PATH}/events?topics=agents`, {
      headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' },
    });
    expect(res.status).toBe(200);
    const dec = new TextDecoder();
    const reader = res.body!.getReader();
    let text = '';
    const read = async (until_: (t: string) => boolean) => {
      const deadline = Date.now() + 4000;
      while (!until_(text) && Date.now() < deadline) {
        const r = await Promise.race([
          reader.read(),
          new Promise<'t'>((r) => setTimeout(() => r('t'), 200)),
        ]);
        if (r !== 't' && !r.done) text += dec.decode(r.value, { stream: true });
      }
    };
    await read(() => true);
    const appended: EventEnvelope[] = [];
    for (const type of ['agent.idle', 'run.created', 'agent.busy'])
      appended.push(
        await a.ports.events.append({
          type,
          subject: { type: 'agent', id: 'agt_1' },
          data: { n: 1 },
        }),
      );
    await read((t) => t.includes('agent.busy'));
    await reader.cancel();
    expect(text).toContain('agent.idle');
    expect(text).toContain('agent.busy');
    expect(text).not.toContain('run.created'); // not on the topic
    // Each once, with the cursor the database gave it.
    expect(text.split(`id: ${appended[0]!.id}\n`)).toHaveLength(2);

    // A ticket made on one server opens a stream on the other, once.
    const { ticket } = a.downloads.tickets.issue({
      id: 'u',
      name: 'U',
      memberships: [],
      permissions: [],
    } as never);
    expect(ticket).toMatch(/^tk_rep_a\./);
    expect(await b.downloads.tickets.consumeAnywhere(ticket)).toMatchObject({ id: 'u' });
    expect(await b.downloads.tickets.consumeAnywhere(ticket)).toBeUndefined();
    expect(await b.downloads.tickets.consumeAnywhere('tk_rep_zz.nope')).toBeUndefined();
  });

  slowIt(
    'answers the probes a load balancer asks, and says not ready once the server is going away',
    async () => {
      const { a } = await cluster();
      const config = loadConfig({
        argv: ['--home', homes[0]!, '--token', TOKEN, '--port', '0'],
        env: {},
      });
      const app = await buildApi({ krama: a, config });
      apps.push(app);
      expect((await app.inject({ url: '/healthz' })).json()).toEqual({ status: 'ok' });
      const ready = await app.inject({ url: '/readyz' });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toMatchObject({
        status: 'ready',
        checks: { database: 'ok', replicas: 'ok' },
      });
      const closing = a.close();
      const notReady = await app.inject({ url: '/readyz' });
      expect(notReady.statusCode).toBe(503);
      await closing;
      open.splice(open.indexOf(a), 1);
    },
  );
});

describe('runners connected to another server', () => {
  const caps = {
    os: { platform: 'linux' as const, arch: 'x64' },
    // The backend the demo orchestrator runs on: placement sends an agent only where its backend is installed.
    backends: [{ id: 'a2a-demo', installed: true, signedIn: true as const }],
    labels: [],
    capacity: { maxAgents: 4, runningAgents: 0 },
  };

  it('starts a run’s orchestrator on a runner held by the other server, and ends the runner’s link from either', async () => {
    const { a, b } = await cluster({ b: { preferClientRunner: true } });
    const asked: string[] = [];
    const link = new RunnerLink({
      connect: memoryConnector((t) =>
        a.runners.hub.accept(t, { orgId: ORG_LOCAL, runnerId: 'rnr_laptop', kind: 'client' }),
      ),
      runner: { id: 'rnr_laptop' as `rnr_${string}`, kind: 'client', version: '1.0.0' },
      capabilities: caps,
      features: [WORKSPACE_CHANGES_FEATURE],
      handlers: {
        request: (req) => {
          asked.push(req.method);
          if (req.method === 'agent.stop') return { stopped: true };
          const p = req.params as never as {
            agentInstanceId: string;
            runId: string;
            backend: string;
            role: string;
            bundle: { digest: string };
          };
          return {
            agent: {
              agentInstanceId: p.agentInstanceId,
              runId: p.runId,
              digest: p.bundle.digest,
              backend: p.backend,
              role: p.role,
              status: 'idle',
              startedAt: new Date().toISOString(),
              restarts: 0,
            },
            alreadyRunning: false,
          };
        },
        stream: (s) => {
          void (async () => {
            await s.respond(200, [['content-type', 'application/json']]);
            await s.write(JSON.stringify({ name: 'Orchestrator', url: 'http://127.0.0.1:9' }));
            await s.end();
          })();
        },
      },
    });
    links.push(link);
    await link.start();
    await until(
      () => b.runners.hub.runner('rnr_laptop')?.connected === true,
      'B to hear of the runner',
    );

    // The run is driven by B; its orchestrator lands on the laptop, which is connected to A.
    const id = await startOn(b);
    // Placement chose the laptop for the pack's agents; B starts one there, through A.
    const author = DEMO_DEFINITIONS.find((d) => d.definition.role === 'author')!.definition;
    const agent = await b.runtime.spawn({
      orgId: ORG_LOCAL,
      definition: author,
      workspace: { mode: 'shared', key: id },
      assignment: { runId: id as Run['id'] },
      placementKey: 'author',
      systemPrompt: 'Be brief',
    } as never);
    expect(agent.runnerId).toBe('rnr_laptop');
    expect(asked).toContain('agent.spawn');
    expect(await holderOf(a, id)).toBe('rep_b');

    // What an agent's turn changed, reported by the runner A holds for an agent B started: the body and the record are
    // written from A, checked against B's record of the agent, and are read through either.
    const sha = (t: string) => createHash('sha256').update(t).digest('hex');
    const body = 'the new text of notes.txt\n';
    b.runners.hub.bind({
      agentInstanceId: 'agt_chg1',
      runnerId: 'rnr_laptop',
      orgId: ORG_LOCAL,
      runId: id,
      endpoints: ['changes'],
      digest: `sha256:${'a'.repeat(64)}`,
      secretRefs: [],
      credentials: {},
    });
    const up = link.openStream({
      target: { kind: 'endpoint', endpoint: 'changes' },
      binding: { runId: id, agentInstanceId: 'agt_chg1' } as never,
      method: 'POST',
      path: changesObjectPath(sha(body)),
      headers: [['content-type', 'text/plain; charset=utf-8']],
      requestId: 'req-chg-1-xxxxxxxx',
      replay: 'idempotent',
    });
    void up.write(body).then(() => up.end());
    expect((await up.response).status).toBeLessThan(300);
    const turn = {
      turnId: 'trn_replicas0001',
      startedAt: '2026-12-16T10:00:00Z',
      endedAt: '2026-12-16T10:01:00Z',
      endedBy: 'task_state',
      state: 'completed',
      messageId: 'msg-1',
    };
    const report = {
      runId: id,
      agentInstanceId: 'agt_chg1',
      workspaceId: 'shared',
      turn,
      method: 'snapshot',
      files: [],
      omittedFiles: 0,
      limits: { maxFileBytes: 1024 * 1024 },
      at: '2026-12-16T10:01:00Z',
    };
    await link.emit('workspace.changes', report as never);
    await link.emit('workspace.changes', report as never); // sent again after a drop: still one record
    const config = loadConfig({
      argv: ['--home', homes[0]!, '--token', TOKEN, '--port', '0'],
      env: {},
    });
    const app = await buildApi({ krama: a, config, autoStartRuns: false });
    apps.push(app);
    const read = async () =>
      (
        (
          await app.inject({
            url: `${API_BASE_PATH}/runs/${id}/changes`,
            headers: { authorization: `Bearer ${TOKEN}` },
          })
        ).json() as { items: unknown[] }
      ).items;
    await until(async () => (await read()).length > 0, 'the changes to be recorded');
    expect(await read()).toHaveLength(1);
    // The body was kept by the replica that checked the upload, in its audit blob store (a shared volume in a deployment).
    expect(await b.ports.auditBlobs!.has(sha(body))).toBe(true);

    // Revoked through the server that does not hold it: its link ends.
    b.runners.hub.revoke('rnr_laptop');
    await until(() => link.state === 'stopped', 'the runner’s link to end');
    await until(() => a.runners.hub.runner('rnr_laptop') === undefined, 'A to forget it');
    expect(errors).toEqual([]);
  });
});

describe('configuration', () => {
  const argv = () => {
    const home = mkdtempSync(join(tmpdir(), 'krama-cfg-'));
    homes.push(home);
    return ['--home', home, '--token', TOKEN, '--port', '0'];
  };
  it('turns replicas on only with a shared database, and reads their timing', () => {
    expect(loadConfig({ argv: argv(), env: {} }).replicas).toBeUndefined();
    expect(() => loadConfig({ argv: argv(), env: { KRAMA_REPLICAS: '1' } })).toThrow(
      /shared Postgres/,
    );
    const c = loadConfig({
      argv: argv(),
      env: {
        KRAMA_REPLICAS: '1',
        KRAMA_DATABASE_URL: 'postgres://u:p@db/krama',
        KRAMA_REPLICA_NAME: 'krama-7d9f.pod 1',
        KRAMA_REPLICA_LEASE_SECONDS: '45',
      },
    });
    expect(c.replicas).toEqual({ name: 'krama-7d9f-pod-1', leaseMs: 45_000 });
    expect(() =>
      loadConfig({
        argv: argv(),
        env: {
          KRAMA_REPLICAS: '1',
          KRAMA_DATABASE_URL: 'postgres://db/k',
          KRAMA_REPLICA_LEASE_SECONDS: '0',
        },
      }),
    ).toThrow(/positive number of seconds/);
    // Each server would make a token of its own, and refuse what the others gave out.
    const home = mkdtempSync(join(tmpdir(), 'krama-cfg-'));
    homes.push(home);
    expect(() =>
      loadConfig({
        argv: ['--home', home],
        env: { KRAMA_REPLICAS: '1', KRAMA_DATABASE_URL: 'postgres://db/k' },
      }),
    ).toThrow(/set KRAMA_TOKEN/);
  });
});

// Real Postgres, with each server on a connection pool of its own and the bus on LISTEN/NOTIFY between them.
const pgUrl = process.env.KRAMA_TEST_POSTGRES_URL;
const pgIt = it.skipIf(process.env.KRAMA_SLOW_TESTS !== '1' || !pgUrl);
describe('on Postgres', () => {
  // A database of its own. The store's tests use the one in KRAMA_TEST_POSTGRES_URL at the same time and seal its
  // identity secrets with their own key, so a server with this file's key would refuse to start on it.
  const database = `krama_replicas_${randomBytes(6).toString('hex')}`;
  const admin = async (statement: string) => {
    const client = new pg.Client({ connectionString: pgUrl });
    await client.connect();
    try {
      await client.query(statement);
    } finally {
      await client.end();
    }
  };
  afterAll(async () => {
    if (process.env.KRAMA_SLOW_TESTS === '1' && pgUrl)
      await admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  });

  pgIt(
    'drives a run on one server, takes commands for it from the other, and moves it when the lease lapses',
    async () => {
      await admin(`CREATE DATABASE ${database}`);
      const own = new URL(pgUrl!);
      own.pathname = `/${database}`;
      const { a, b } = await cluster({ postgres: own.toString() });
      const id = await startOn(a);
      expect(await holderOf(b, id)).toBe('rep_a');
      await b.engine.runs.pause(id, user);
      await until(async () => (await statusOf(a, id)) === 'paused', 'the pause');
      await b.runner.resume(id, user, ORG_LOCAL);
      await until(() => sentTo(id).length === 2, 'the orchestrator to be told to carry on');
      clock.advance(31_000);
      await b.replicas!.membership.tick();
      expect(await b.replicas!.takeover.scan()).toContain(id);
      await until(() => sentTo(id).length === 3, 'the new owner to restart the orchestrator');
      expect(await b.replicas!.ownership.lease(ORG_LOCAL, id)).toMatchObject({
        replicaId: 'rep_b',
      });
      expect(errors).toEqual([]);
    },
    120_000,
  );
});

export type { Run };
