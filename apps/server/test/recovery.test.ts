import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry, ProcessAgentRuntime } from '@kramahq/agent-runtime';
import { A2AGateway } from '@kramahq/gateway';
import { API_BASE_PATH, type Run } from '@kramahq/contract';
import type { Clock } from '@kramahq/engine';
import { firstMessage } from '@kramahq/orchestrator-mcp';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_AUTO_RECOVERIES,
  buildApi,
  createKrama,
  loadConfig,
  type Krama,
} from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';
import { serve, type RunningServer } from '../src/serve.js';

/**
 * A restart is real here: the first Krama is closed and a second one opens on the same home directory, so the embedded
 * database, the job table and the event log carry over. The orchestrator is not a model: its process and its conversation
 * are replaced, so what the runner sends it can be read, and nothing is spent.
 */
const TOKEN = 'test-token-0123456789abcdef';
const user = { type: 'user' as const, id: 'u_local', name: 'Local user' };
const SYSTEM = { type: 'system' as const, id: 'engine' };
const HOUR = 3_600_000;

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
const apps: FastifyInstance[] = [];
const servers: RunningServer[] = [];
let clock: ManualClock;
let home: string;
let errors: [unknown, string][];
/** What the stand-in orchestrator was sent, in order. */
let sent: { runId: string | undefined; text: string }[];

/**
 * The orchestrator's process and its A2A stream are replaced, for every Krama these tests open. A turn stays open until the
 * runner ends it (as a real one would while it works), unless a test says it should answer at once.
 */
let answerAtOnce = false;
beforeEach(() => {
  clock = new ManualClock();
  home = mkdtempSync(join(tmpdir(), 'krama-recovery-'));
  homes.push(home);
  errors = [];
  sent = [];
  answerAtOnce = false;
  const spawned = new Map<string, { id: string; url: string; role: string; backend: string }>();
  let n = 0;
  vi.spyOn(ProcessAgentRuntime.prototype, 'spawn').mockImplementation(async (spec) => {
    // The runner reports the agent under the instance id it was asked to start, in the protocol's shape.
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
  vi.spyOn(A2AGateway.prototype, 'send').mockImplementation(async function* (_agent, message) {
    sent.push({ runId: message.correlation?.runId, text: message.text });
    yield { kind: 'state', state: 'working', taskId: `t${sent.length}`, contextId: 'ctx' } as never;
    if (answerAtOnce) {
      yield { kind: 'state', state: 'completed', text: 'ok', taskId: `t${sent.length}` } as never;
      return;
    }
    await new Promise<void>((resolve) => {
      if (message.signal?.aborted) return resolve();
      message.signal?.addEventListener('abort', () => resolve(), { once: true });
    });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) await s.close().catch(() => undefined);
  for (const a of apps.splice(0)) await a.close().catch(() => undefined);
  for (const k of open.splice(0)) await k.close().catch(() => undefined);
});
afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

/** Starts a Krama on the test's home directory: the first start, or a restart after `crash()`. */
async function boot(recovery?: 'auto' | 'manual'): Promise<Krama> {
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  const k = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    backends,
    clock,
    tickMs: 3_600_000, // the loop never wakes by itself; tests call `tick()`
    policy: { defaultDelegation: 'krama' },
    ...(recovery ? { recovery } : {}),
    onError: (e, where) => void errors.push([e, where]),
  });
  open.push(k);
  return k;
}
/** The process dies: the Krama closes, and nothing about the runs is changed on the way out. */
const crash = async (k: Krama) => {
  await k.close();
  open.splice(open.indexOf(k), 1);
};
const statusOf = async (k: Krama, id: string) =>
  (await k.ports.store.runs.get(id))?.value.run.status;
const runOf = async (k: Krama, id: string): Promise<Run> =>
  (await k.ports.store.runs.get(id))!.value.run;
const until = async (cond: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const quiet = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const newRunning = async (k: Krama, text = 'work'): Promise<string> => {
  const run = await k.engine.runs.create({ packId: DEMO_PACK.id, input: { text } }, user);
  await k.engine.runs.plan(run.id);
  return run.id;
};
const sentTo = (id: string) => sent.filter((s) => s.runId === id);
const asleepFor = async (k: Krama, id: string, ms: number, note?: string) =>
  k.engine.runs.sleep(
    id,
    { until: new Date(clock.now().getTime() + ms).toISOString(), ...(note ? { note } : {}) },
    SYSTEM,
  );

/** Restart flows each start and stop a server twice: they run with KRAMA_SLOW_TESTS=1, as CI and releases do. */
const slow = process.env.KRAMA_SLOW_TESTS === '1';
const slowIt = it.skipIf(!slow);

describe('a run of a pack given with --pack', () => {
  // `serve` used to add these packs after `createKrama` had already recovered the runs: "Pack ... not found".
  slowIt('is recovered when the server starts again with the same --pack', async () => {
    const dir = join(home, 'my-pack');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'krama-pack.yaml'),
      `name: "from-disk"
version: "0.1.0"
description: "A pack named on the command line"
engine: ">=0.0.0"
orchestrator: "lead"
agents:
  lead:
    role: "orchestrator"
    description: "Leads"
    config:
      agentCard:
        name: "lead"
        description: "Leads"
      claude:
        model: "claude-sonnet-5-5"
`,
    );
    const start = async () => {
      const s = await serve({
        argv: ['--home', home, '--token', TOKEN, '--port', '0', '--no-ui', '--pack', dir],
        env: {},
        krama: { clock, tickMs: 3_600_000 },
        onError: (e, where) => void errors.push([e, where]),
      });
      servers.push(s);
      return s;
    };

    const first = await start();
    const pack = (await first.krama.packs.list()).find((p) => p.id.includes('from-disk'));
    expect(pack, JSON.stringify(errors.map(String))).toBeDefined();
    const run = await first.krama.engine.runs.create(
      { packId: pack!.id, input: { text: 'work' } },
      user,
    );
    await first.krama.engine.runs.plan(run.id);
    await first.close();

    const second = await start();
    await until(() => sentTo(run.id).length === 1, 'the orchestrator to be sent the brief');
    expect(sentTo(run.id)[0]!.text).toBe(firstMessage('resume'));
    const after = await runOf(second.krama, run.id);
    expect(after.status).toBe('running');
    expect(after.statusReason ?? '').not.toContain('not found');
  });
});

describe('a run that was running when the server died', () => {
  it('is marked interrupted and restarted with the brief that says it is a new process (auto, the default)', async () => {
    const k1 = await boot();
    const id = await newRunning(k1);
    expect(await statusOf(k1, id)).toBe('running');
    await crash(k1);

    const k2 = await boot();
    await until(() => sentTo(id).length === 1, 'the orchestrator to be sent the brief');
    // The brief, as the runner words it for a replaced orchestrator.
    expect(sentTo(id)[0]!.text).toBe(firstMessage('resume'));
    // Marked by the engine, then resumed: the run is running again and nobody had to ask.
    expect(await statusOf(k2, id)).toBe('running');
    const events = await k2.ports.events.read({ topics: [`run:${id}`], limit: 100 });
    const states = events
      .filter((e) => e.type === 'run.updated')
      .map((e) => (e.data as { status: string }).status);
    expect(states).toContain('interrupted');
    expect(errors).toEqual([]);
  });

  it('is left interrupted in manual mode, and a person resumes it through the API', async () => {
    const k1 = await boot();
    const id = await newRunning(k1);
    await crash(k1);

    const k2 = await boot('manual');
    await quiet();
    const run = await runOf(k2, id);
    expect(run.status).toBe('interrupted');
    expect(run.statusReason).toContain('restarted');
    expect(sentTo(id)).toEqual([]);

    const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
    const app = await buildApi({
      krama: k2,
      config,
      validateResponses: true,
      autoStartRuns: false,
    });
    apps.push(app);
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: `${API_BASE_PATH}/runs/${id}/resume`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Run).status).toBe('running');
    await until(() => sentTo(id).length === 1, 'the orchestrator to be sent the brief');
    expect(sentTo(id)[0]!.text).toBe(firstMessage('resume'));
  });

  slowIt(
    'settles the steps that were in flight (their agents are gone), in either mode, and sends nothing again',
    async () => {
      for (const mode of ['auto', 'manual'] as const) {
        const k1 = await boot();
        const id = await newRunning(k1);
        const run = await runOf(k1, id);
        const stepId = k1.ports.ids.next('step') as `step_${string}`;
        await k1.ports.store.steps.put({
          id: stepId,
          runId: run.id,
          phaseId: run.currentPhaseIds[0] ?? 'main',
          agent: { id: 'agt_gone' as `agt_${string}`, role: 'author', backend: 'a2a-demo' },
          summary: 'write the notes',
          status: 'working',
          a2a: { resumed: false, taskId: 'task-1', delivery: 'sent' },
          startedAt: clock.now().toISOString(),
        });
        await crash(k1);

        const k2 = await boot(mode);
        await until(
          async () => (await k2.ports.store.steps.listByRun(id))[0]?.status === 'failed',
          'the orphaned step to be failed',
        );
        expect((await k2.ports.store.steps.listByRun(id))[0]!.endedAt).toBeDefined();
        await crash(k2);
      }
    },
  );

  slowIt(
    'does not restart a run it never marked: paused, blocked and finished runs stay as they are',
    async () => {
      const k1 = await boot();
      const paused = await newRunning(k1, 'p');
      await k1.engine.runs.pause(paused, user);
      const blocked = await newRunning(k1, 'b');
      await k1.engine.runs.block(blocked, 'needs a person');
      const stopped = await newRunning(k1, 's');
      await k1.engine.runs.stop(stopped, user);
      await crash(k1);

      const k2 = await boot();
      await quiet();
      expect(await statusOf(k2, paused)).toBe('paused');
      expect(await statusOf(k2, blocked)).toBe('blocked');
      expect(await statusOf(k2, stopped)).toBe('stopped');
      expect(sent).toEqual([]);
    },
  );
});

describe('a run that was asleep when the server died', () => {
  slowIt(
    'whose wake time passed while the server was down is woken after the restart, and the orchestrator gets its note',
    async () => {
      const k1 = await boot();
      const id = await newRunning(k1);
      await asleepFor(k1, id, HOUR, 'Check the deployment, then publish');
      await crash(k1);
      clock.advance(2 * HOUR);

      const k2 = await boot();
      // Asleep still: it was not marked interrupted (that would cost it the note), and nothing is sent before the loop looks.
      expect(await statusOf(k2, id)).toBe('waiting');
      await quiet();
      expect(sent).toEqual([]);

      await k2.ticker!.tick();
      await until(() => sentTo(id).length === 1, 'the wake-up message');
      const text = sentTo(id)[0]!.text;
      expect(text).toContain('Check the deployment, then publish');
      expect(text).toContain('as planned');
      expect(await statusOf(k2, id)).toBe('running');
      expect(errors).toEqual([]);
    },
  );

  slowIt(
    'whose time has not come stays asleep, and the loop wakes it later with its note',
    async () => {
      const k1 = await boot();
      const id = await newRunning(k1);
      await asleepFor(k1, id, 3 * HOUR, 'Look at the nightly build');
      await crash(k1);
      clock.advance(HOUR);

      const k2 = await boot();
      await k2.ticker!.tick();
      await quiet();
      expect(await statusOf(k2, id)).toBe('waiting');
      expect(sent).toEqual([]);

      clock.advance(2 * HOUR + 1000);
      await k2.ticker!.tick();
      await until(() => sentTo(id).length === 1, 'the wake-up message');
      expect(sentTo(id)[0]!.text).toContain('Look at the nightly build');
      expect(await statusOf(k2, id)).toBe('running');
    },
  );

  slowIt(
    'is watched in manual mode too, so a wake-up does not leave the run running with nobody behind it',
    async () => {
      const k1 = await boot();
      const id = await newRunning(k1);
      await asleepFor(k1, id, HOUR, 'Manual mode note');
      await crash(k1);
      clock.advance(2 * HOUR);

      const k2 = await boot('manual');
      await k2.ticker!.tick();
      await until(() => sentTo(id).length === 1, 'the wake-up message');
      expect(sentTo(id)[0]!.text).toContain('Manual mode note');
    },
  );
});

describe('a run that was waiting for a person when the server died', () => {
  const ask = async (k: Krama, runId: string) =>
    k.engine.decisions.request({
      decision: {
        id: k.ports.ids.next('dec'),
        kind: 'input',
        runId: runId as Run['id'],
        title: 'Which colour?',
        question: 'Blue or green?',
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

  it.each(slow ? (['auto', 'manual'] as const) : (['auto'] as const))(
    'stays awaiting_decision, and the answer given after the restart reaches a restarted orchestrator (%s)',
    async (mode) => {
      const k1 = await boot();
      const id = await newRunning(k1);
      const decision = await ask(k1, id);
      expect(await statusOf(k1, id)).toBe('awaiting_decision');
      await crash(k1);

      const k2 = await boot(mode);
      await quiet();
      expect(await statusOf(k2, id)).toBe('awaiting_decision');
      expect(sent).toEqual([]);

      await k2.engine.decisions.resolve(decision.id, { optionId: 'answer', input: 'green' }, user);
      await until(() => sentTo(id).length === 1, 'the answer to reach the orchestrator');
      const text = sentTo(id)[0]!.text;
      expect(text).toContain('A person answered your question');
      expect(text).toContain('green');
      // It is a new process, so it is told so as well.
      expect(text).toContain(firstMessage('resume'));
      expect(await statusOf(k2, id)).toBe('running');
    },
  );
});

describe('a run that keeps crashing', () => {
  slowIt(
    `is restarted ${MAX_AUTO_RECOVERIES} times, and the next crash leaves it for a person with the reason`,
    async () => {
      let k = await boot();
      const id = await newRunning(k);
      for (let i = 1; i <= MAX_AUTO_RECOVERIES; i++) {
        await crash(k);
        k = await boot();
        await until(() => sentTo(id).length === i, `restart ${i}`);
        expect(await statusOf(k, id)).toBe('running');
      }
      await crash(k);
      k = await boot();
      await quiet();
      const run = await runOf(k, id);
      expect(run.status).toBe('blocked');
      expect(run.statusReason).toContain('not restarted again');
      expect(sentTo(id)).toHaveLength(MAX_AUTO_RECOVERIES);

      // A person can still resume it.
      await k.runner.resume(id, user);
      await until(() => sentTo(id).length === MAX_AUTO_RECOVERIES + 1, 'the manual resume');
    },
  );

  slowIt('starts counting again once a phase has an outcome between two crashes', async () => {
    let k = await boot();
    const id = await newRunning(k);
    for (let i = 1; i <= MAX_AUTO_RECOVERIES; i++) {
      await crash(k);
      k = await boot();
      await until(() => sentTo(id).length === i, `restart ${i}`);
      if (i === MAX_AUTO_RECOVERIES) {
        // Progress: the active phase is finished.
        const phase = (await runOf(k, id)).phases!.find((p) => p.status === 'active')!;
        await k.engine.runs.recordPhaseOutcome(id, phase.id, {
          status: 'success',
          reason: 'done',
          gating: 'continue',
        } as never);
      }
    }
    await crash(k);
    k = await boot();
    await until(() => sentTo(id).length === MAX_AUTO_RECOVERIES + 1, 'a restart after progress');
    expect(await statusOf(k, id)).not.toBe('blocked');
  });
});

describe('schedules that came due while the server was down', () => {
  it('fire once on the first look after the restart (catch_up), not once per missed time', async () => {
    const k1 = await boot();
    const schedule = (
      await k1.engine.schedules.create(
        {
          name: 'Every minute',
          pack: { id: DEMO_PACK.id, pin: 'latest' },
          trigger: { type: 'interval', everySeconds: 60 },
          input: { text: 'tick' },
          policies: { overlap: 'allow', missedFire: 'catch_up', maxConcurrent: 1 },
          budget: { perRun: { amount: 5, currency: 'USD' } },
        } as never,
        user,
      )
    ).value;
    await crash(k1);
    clock.advance(30 * 60_000); // thirty fire times missed

    const k2 = await boot();
    const count = async () =>
      (await k2.ports.store.runs.list({ limit: 100 })).items.filter(
        (r) => r.value.run.trigger.scheduleId === schedule.id,
      ).length;
    expect(await count()).toBe(0);
    await k2.ticker!.tick();
    expect(await count()).toBe(1);
    await k2.ticker!.tick();
    expect(await count()).toBe(1);
    // The next one is on the grid after now, not a backlog.
    const next = (await k2.ports.store.schedules!.get(schedule.id))!.value.nextFireAt!;
    expect(Date.parse(next)).toBeGreaterThan(clock.now().getTime());
    // The run it started has an orchestrator.
    const [{ value }] = (await k2.ports.store.runs.list({ limit: 10 })).items;
    await until(() => sentTo(value.run.id).length === 1, 'the scheduled run to be started');
    expect(errors).toEqual([]);
  });
});

describe('the recovery setting', () => {
  const cfg = (argv: string[], env: NodeJS.ProcessEnv = {}) =>
    loadConfig({ argv: ['--home', home, '--token', TOKEN, ...argv], env }).recovery;

  it('is auto by default, set by the flag or KRAMA_RECOVERY (the flag wins), and refuses other values', () => {
    expect(cfg([])).toBe('auto');
    expect(cfg(['--recovery', 'manual'])).toBe('manual');
    expect(cfg([], { KRAMA_RECOVERY: 'Manual' })).toBe('manual');
    expect(cfg(['--recovery', 'auto'], { KRAMA_RECOVERY: 'manual' })).toBe('auto');
    expect(() => cfg(['--recovery', 'sometimes'])).toThrow(/auto or manual/);
  });
});
