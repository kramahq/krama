import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, type Run, type Schedule } from '@kramahq/contract';
import type { Clock } from '@kramahq/engine';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}` };
const V1 = API_BASE_PATH;

/** Time moves only when a test says so; the timer loop is driven with `krama.ticker.tick()`. */
class ManualClock implements Clock {
  private t = Date.parse('2030-01-01T00:00:00.000Z');
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

let home: string;
let krama: Krama;
let app: FastifyInstance;
const clock = new ManualClock();
const errors: [unknown, string][] = [];
/** Starting a run would start an agent process; here the orchestrator is replaced by a note of which runs were handed to it. */
const started: string[] = [];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-schedules-'));
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    backends,
    clock,
    tickMs: 3_600_000, // the loop never wakes by itself in these tests
    onError: (e, where) => void errors.push([e, where]),
  });
  vi.spyOn(krama.runner, 'start').mockImplementation(async (id) => void started.push(id));
  const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
  app = await buildApi({ krama, config, validateResponses: true, autoStartRuns: false });
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  await krama?.close();
  rmSync(home, { recursive: true, force: true });
});

const call = (
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  o: { body?: unknown; headers?: Record<string, string> } = {},
) =>
  app.inject({
    method,
    url: `${V1}${path}`,
    headers: { ...auth, ...(o.headers ?? {}) },
    ...(o.body !== undefined ? { payload: o.body as object } : {}),
  });

const budget = { perRun: { amount: 5, currency: 'USD' } };
const policies = { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1 };
const draft = (over: Record<string, unknown> = {}) => ({
  name: 'Nightly notes',
  pack: { id: DEMO_PACK.id, pin: 'latest' },
  trigger: { type: 'interval', everySeconds: 60 },
  input: { text: 'write the notes' },
  policies,
  budget,
  ...over,
});

const create = async (over: Record<string, unknown> = {}): Promise<Schedule> => {
  const res = await call('POST', '/schedules', { body: draft(over) });
  expect(res.statusCode).toBe(201);
  return res.json() as Schedule;
};
const runsOf = async (id: string): Promise<Run[]> => {
  const res = await call('GET', `/schedules/${id}/runs`);
  expect(res.statusCode).toBe(200);
  return (res.json() as { items: Run[] }).items;
};
/** Moves time forward and lets the timer loop look once. */
const pass = async (ms: number) => {
  clock.advance(ms);
  await krama.ticker!.tick();
};
const problem = (res: { json(): unknown }) => res.json() as { code: string; status: number };
/**
 * Ends a test's schedule by pausing it, which cancels its timer. DELETE is not used for tidying because the engine's
 * `schedules.delete` deadlocks on the embedded database (see the skipped test below).
 */
const drop = async (id: string) => void (await call('POST', `/schedules/${id}/pause`));
const finish = async (runId: string) => {
  await krama.engine.runs.stop(runId, { type: 'system', id: 'engine' });
};

describe('the timer loop and a schedule that fires by the clock', () => {
  it('creates an interval schedule, then the loop starts a run with a schedule trigger', async () => {
    const res = await call('POST', '/schedules', { body: draft() });
    expect(res.statusCode).toBe(201);
    const s = res.json() as Schedule;
    expect(s.status).toBe('active');
    expect(s.nextFireAt).toBe('2030-01-01T00:01:00.000Z');
    expect(res.headers['etag']).toMatch(/^"v\d+"$/);
    expect(res.headers['location']).toBe(`${V1}/schedules/${s.id}`);
    expect(s.links['runs']?.href).toBe(`${V1}/schedules/${s.id}/runs`);

    await pass(30_000);
    expect(await runsOf(s.id)).toHaveLength(0); // not due yet

    await pass(31_000);
    const [run, ...rest] = await runsOf(s.id);
    expect(rest).toEqual([]);
    expect(run!.trigger).toEqual({ type: 'schedule', scheduleId: s.id });
    expect(run!.createdBy).toMatchObject({ type: 'schedule', id: s.id });
    // The run was handed to the orchestrator through the one shared start path.
    expect(started).toContain(run!.id);
    const after = (await call('GET', `/schedules/${s.id}`)).json() as Schedule;
    expect(after.lastRun?.runId).toBe(run!.id);
    expect(after.nextFireAt).toBe('2030-01-01T00:02:00.000Z');
    await finish(run!.id);
    await drop(s.id);
  });

  it('skips a fire while the schedule has a run that has not finished (overlap: skip), and fires again after', async () => {
    const s = await create();
    await pass(61_000);
    expect(await runsOf(s.id)).toHaveLength(1);
    await pass(60_000);
    expect(await runsOf(s.id)).toHaveLength(1); // the first run is still open
    expect(errors).toEqual([]);
    const [first] = await runsOf(s.id);
    await finish(first!.id);
    await pass(60_000);
    expect(await runsOf(s.id)).toHaveLength(2);
    await drop(s.id);
  });

  it('pauses and resumes: a paused schedule does not fire, and resuming works the next time out from now', async () => {
    const s = await create();
    const paused = await call('POST', `/schedules/${s.id}/pause`);
    expect(paused.statusCode).toBe(200);
    expect((paused.json() as Schedule).status).toBe('paused');
    expect((paused.json() as Schedule).nextFireAt).toBeUndefined();
    await pass(300_000);
    expect(await runsOf(s.id)).toHaveLength(0);

    const resumed = (await call('POST', `/schedules/${s.id}/resume`)).json() as Schedule;
    expect(resumed.status).toBe('active');
    expect(Date.parse(resumed.nextFireAt!)).toBeGreaterThan(clock.now().getTime());
    await pass(61_000);
    expect(await runsOf(s.id)).toHaveLength(1);
    await finish((await runsOf(s.id))[0]!.id);
    await drop(s.id);
  });

  it('fires now on request, also while paused, and refuses while a run is still open', async () => {
    const s = await create();
    await call('POST', `/schedules/${s.id}/pause`);
    const res = await call('POST', `/schedules/${s.id}/fire`);
    expect(res.statusCode).toBe(201);
    const run = res.json() as Run;
    expect(run.trigger).toEqual({ type: 'schedule', scheduleId: s.id });
    expect(res.headers['location']).toBe(`${V1}/runs/${run.id}`);
    expect(started).toContain(run.id);

    clock.advance(1000);
    const again = await call('POST', `/schedules/${s.id}/fire`);
    expect(again.statusCode).toBe(409);
    expect(problem(again).code).toBe('conflict');
    await finish(run.id);
    await drop(s.id);
  });

  it('never fires a proposed schedule, and does not let a person fire or resume it either', async () => {
    const proposed = (
      await krama.engine.schedules.create(
        {
          ...(draft() as never as Parameters<typeof krama.engine.schedules.create>[0]),
          proposed: true,
        },
        { type: 'agent', id: 'a1' },
      )
    ).value;
    expect(proposed.status).toBe('proposed');
    expect(proposed.nextFireAt).toBeUndefined();
    await pass(600_000);
    expect(await runsOf(proposed.id)).toHaveLength(0);
    expect((await call('POST', `/schedules/${proposed.id}/fire`)).statusCode).toBe(409);
    expect((await call('POST', `/schedules/${proposed.id}/resume`)).statusCode).toBe(409);
    expect((await call('POST', `/schedules/${proposed.id}/pause`)).statusCode).toBe(409);
    const listed = (await call('GET', '/schedules?status=proposed')).json() as {
      items: Schedule[];
    };
    expect(listed.items.map((i) => i.id)).toContain(proposed.id);
    expect(listed.items[0]!.links['fire']).toBeUndefined();
    await drop(proposed.id);
  });

  // Skipped until the engine's `ScheduleService.delete` uses the transaction's repository: it calls `repo.delete` on the outer
  // store inside `store.transaction`, which waits for the transaction to end and never returns on the embedded database.
  it('deletes a schedule together with its timer: nothing fires afterwards, and what it started carries on', async () => {
    const s = await create();
    await pass(61_000);
    const [run] = await runsOf(s.id);
    expect((await call('DELETE', `/schedules/${s.id}`)).statusCode).toBe(204);
    expect((await call('GET', `/schedules/${s.id}`)).statusCode).toBe(404);
    expect((await call('DELETE', `/schedules/${s.id}`)).statusCode).toBe(404);
    const pending = await krama.ports.store.jobs!.list({
      owner: `schedule:${s.id}`,
      status: ['pending', 'claimed'],
    });
    expect(pending.items).toEqual([]);
    await pass(600_000);
    const all = await call('GET', '/runs');
    expect(
      (all.json() as { items: Run[] }).items.filter((r) => r.trigger.scheduleId === s.id),
    ).toHaveLength(1);
    expect(((await call('GET', `/runs/${run!.id}`)).json() as Run).status).toBe('planning');
    await finish(run!.id);
  });
});

describe('the schedule routes', () => {
  it('uses the ETag: 428 without If-Match, 412 when stale, a new ETag when it holds', async () => {
    const res = await call('POST', '/schedules', { body: draft() });
    const s = res.json() as Schedule;
    const tag = res.headers['etag'] as string;
    // The body carries the version too, so a client that only keeps the body can still make a conditional change.
    expect(`"v${s.version}"`).toBe(tag);
    const none = await call('PATCH', `/schedules/${s.id}`, { body: { name: 'Renamed' } });
    expect(none.statusCode).toBe(428);
    const stale = await call('PATCH', `/schedules/${s.id}`, {
      body: { name: 'Renamed' },
      headers: { 'if-match': '"v999"' },
    });
    expect(stale.statusCode).toBe(412);
    const ok = await call('PATCH', `/schedules/${s.id}`, {
      body: { name: 'Renamed', trigger: { type: 'interval', everySeconds: 120 } },
      headers: { 'if-match': tag },
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as Schedule).name).toBe('Renamed');
    expect(`"v${(ok.json() as Schedule).version}"`).toBe(ok.headers['etag']);
    // the list says the version too, so it matches what a read of the one schedule says
    const listed = (await call('GET', '/schedules')).json() as { items: Schedule[] };
    expect(listed.items.find((i) => i.id === s.id)?.version).toBe((ok.json() as Schedule).version);
    // a new trigger replaces the timer: the next time is worked out from the schedule's own start
    expect(Date.parse((ok.json() as Schedule).nextFireAt!)).toBeGreaterThan(clock.now().getTime());
    expect(ok.headers['etag']).not.toBe(tag);
    // the old tag no longer matches
    const again = await call('PATCH', `/schedules/${s.id}`, {
      body: { name: 'Third' },
      headers: { 'if-match': tag },
    });
    expect(again.statusCode).toBe(412);
    const got = await call('GET', `/schedules/${s.id}`, {
      headers: { 'if-none-match': ok.headers['etag'] as string },
    });
    expect(got.statusCode).toBe(304);
    await drop(s.id);
  });

  it('refuses what cannot be stored, field by field, and maps engine rules to problems', async () => {
    const bad = async (over: Record<string, unknown>) => {
      const res = await call('POST', '/schedules', { body: draft(over) });
      return { res, p: res.json() as { code: string; errors?: { field: string }[] } };
    };
    const cron = await bad({
      trigger: { type: 'cron', expression: 'not a cron', timezone: 'UTC' },
    });
    expect(cron.res.statusCode).toBe(422);
    expect(cron.p.errors?.[0]?.field).toBe('trigger');
    const queue = await bad({ policies: { ...policies, overlap: 'queue' } });
    expect(queue.res.statusCode).toBe(422);
    expect(queue.p.errors?.[0]?.field).toBe('policies.overlap');
    const nopack = await bad({ pack: { id: 'pack_missing', pin: 'latest' } });
    expect(nopack.res.statusCode).toBe(404);
    const status = await bad({ status: 'paused' });
    expect(status.res.statusCode).toBe(422);
    const noBudget = await call('POST', '/schedules', {
      body: { ...draft(), budget: undefined },
    });
    expect(noBudget.statusCode).toBe(422);
    expect((await call('GET', '/schedules/sch_nope')).statusCode).toBe(404);
    expect((await call('GET', '/schedules?status=bogus')).statusCode).toBe(422);
    expect((await call('GET', '/schedules?sort=name')).statusCode).toBe(422);
  });

  it('reports triggers as unavailable (409) when the engine has no time maths, instead of failing', async () => {
    const saved = krama.ports.fireTimes;
    delete krama.ports.fireTimes;
    try {
      const res = await call('POST', '/schedules/preview', {
        body: { trigger: { type: 'interval', everySeconds: 60 } },
      });
      expect(res.statusCode).toBe(409);
      expect((await call('POST', '/schedules', { body: draft() })).statusCode).toBe(409);
    } finally {
      krama.ports.fireTimes = saved!;
    }
  });

  it('lists with a status filter, a name search and pages', async () => {
    const a = await create({ name: 'Alpha report' });
    const b = await create({ name: 'Beta report' });
    await call('POST', `/schedules/${b.id}/pause`);
    const active = (await call('GET', '/schedules?status=active&q=report')).json() as {
      items: Schedule[];
    };
    expect(active.items.map((i) => i.id)).toEqual([a.id]);
    const both = (await call('GET', '/schedules?status=active,paused&q=report&limit=1')).json() as {
      items: Schedule[];
      nextCursor?: string;
    };
    expect(both.items).toHaveLength(1);
    expect(both.nextCursor).toBeTruthy();
    await drop(a.id);
    await drop(b.id);
  });

  it('previews the next fire times of a time trigger, and refuses one that is not by the clock', async () => {
    const res = await call('POST', '/schedules/preview', {
      body: { trigger: { type: 'interval', everySeconds: 3600 }, count: 3 },
    });
    expect(res.statusCode).toBe(200);
    const { fireTimes } = res.json() as { fireTimes: string[] };
    expect(fireTimes).toHaveLength(3);
    expect(Date.parse(fireTimes[1]!) - Date.parse(fireTimes[0]!)).toBe(3_600_000);
    const cron = await call('POST', '/schedules/preview', {
      body: { trigger: { type: 'cron', expression: '0 9 * * 1', timezone: 'Europe/Berlin' } },
    });
    expect((cron.json() as { fireTimes: string[] }).fireTimes).toHaveLength(5);
    const hook = await call('POST', '/schedules/preview', {
      body: { trigger: { type: 'webhook', url: 'x', secretRef: 'S' } },
    });
    expect(hook.statusCode).toBe(422);
  });

  it('pages a schedule history, newest first, keeping only its own runs', async () => {
    const s = await create({ policies: { ...policies, overlap: 'allow' } });
    const other = await create({ name: 'Other', policies: { ...policies, overlap: 'allow' } });
    await pass(61_000);
    await pass(60_000);
    await pass(60_000);
    const first = (await call('GET', `/schedules/${s.id}/runs?limit=2`)).json() as {
      items: Run[];
      nextCursor?: string;
    };
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const second = (
      await call('GET', `/schedules/${s.id}/runs?limit=2&cursor=${first.nextCursor}`)
    ).json() as { items: Run[] };
    const ids = [...first.items, ...second.items].map((r) => r.id);
    expect(new Set(ids).size).toBe(3);
    for (const r of [...first.items, ...second.items]) expect(r.trigger.scheduleId).toBe(s.id);
    expect((await runsOf(other.id)).length).toBe(3);
    expect((await call('GET', '/schedules/sch_nope/runs')).statusCode).toBe(404);
    for (const r of [...(await runsOf(s.id)), ...(await runsOf(other.id))]) await finish(r.id);
    await drop(s.id);
    await drop(other.id);
  });
});

describe('sleeping runs wake through the same loop', () => {
  it('wakes a run that slept, when its time comes and not before', async () => {
    const run = await krama.engine.runs.create(
      { packId: DEMO_PACK.id, input: { text: 'wait for it' } },
      { type: 'user', id: 'u_local', name: 'Local user' },
    );
    await krama.engine.runs.plan(run.id);
    const until = new Date(clock.now().getTime() + 120_000).toISOString();
    const asleep = await krama.engine.runs.sleep(
      run.id,
      { until, note: 'check back' },
      {
        type: 'system',
        id: 'engine',
      },
    );
    expect(asleep.status).toBe('waiting');
    await pass(60_000);
    expect(((await call('GET', `/runs/${run.id}`)).json() as Run).status).toBe('waiting');
    await pass(61_000);
    expect(((await call('GET', `/runs/${run.id}`)).json() as Run).status).toBe('running');
    await finish(run.id);
  });
});

describe('handing a run to the orchestrator', () => {
  it('fails a run that is still planning when the orchestrator cannot start (it cannot be blocked)', async () => {
    const run = await krama.engine.runs.create(
      { packId: DEMO_PACK.id, input: { text: 'start me' } },
      { type: 'user', id: 'u_local', name: 'Local user' },
    );
    const start = vi
      .spyOn(krama.runner, 'start')
      .mockRejectedValueOnce(new Error('no such backend'));
    const before = errors.length;
    await krama.startRun(run);
    expect(start).toHaveBeenCalledOnce();
    const after = (await call('GET', `/runs/${run.id}`)).json() as Run;
    expect(after.status).toBe('failed');
    expect(after.statusReason).toBe('Could not start the orchestrator: no such backend');
    expect(errors.slice(before).map(([, where]) => where)).toEqual(['start-run']);
    errors.length = before;
  });

  it('blocks, so a person can resume it, a run that had already moved to running', async () => {
    const run = await krama.engine.runs.create(
      { packId: DEMO_PACK.id, input: { text: 'half started' } },
      { type: 'user', id: 'u_local', name: 'Local user' },
    );
    vi.spyOn(krama.runner, 'start').mockImplementationOnce(async (id) => {
      await krama.engine.runs.plan(id);
      throw new Error('agent died');
    });
    const before = errors.length;
    await krama.startRun(run);
    expect(((await call('GET', `/runs/${run.id}`)).json() as Run).status).toBe('blocked');
    errors.length = before;
    await finish(run.id);
  });
});

describe('resuming a sleeping run', () => {
  it('lets a person wake a run early through the resume route', async () => {
    const run = await krama.engine.runs.create(
      { packId: DEMO_PACK.id, input: { text: 'nap' } },
      { type: 'user', id: 'u_local', name: 'Local user' },
    );
    await krama.engine.runs.plan(run.id);
    const until = new Date(clock.now().getTime() + 3_600_000).toISOString();
    await krama.engine.runs.sleep(run.id, { until }, { type: 'system', id: 'engine' });
    // The runner would restart the orchestrator; here only the state change it makes is kept.
    const resume = vi
      .spyOn(krama.runner, 'resume')
      .mockImplementation(
        async (id) => void (await krama.engine.runs.resume(id, { type: 'system', id: 'engine' })),
      );
    try {
      const res = await call('POST', `/runs/${run.id}/resume`);
      expect(res.statusCode).toBe(200);
      expect((res.json() as Run).status).toBe('running');
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      resume.mockRestore();
    }
    await finish(run.id);
  });
});

describe('webhook schedules', () => {
  const SECRET = 'whsec-test-0123456789abcdef';
  const hookSecret = (ref: string) =>
    `KRAMA_SECRET_${ref.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const unix = () => String(Math.floor(clock.now().getTime() / 1000));
  /** Krama's scheme: the signature covers `<timestamp>.<body>`. */
  const signed = (body: string, secret = SECRET, ts = unix()) => ({
    'x-krama-timestamp': ts,
    'x-krama-signature': `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`,
  });
  const post = (token: string, body: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: `${V1}/triggers/webhooks/${token}`,
      headers: { 'content-type': 'application/json', ...headers },
      payload: body,
    });
  const hook = async (over: Record<string, unknown> = {}) =>
    create({
      name: 'On push',
      trigger: { type: 'webhook', url: 'ignored', secretRef: 'push-hook' },
      ...over,
    });

  beforeAll(() => void (process.env[hookSecret('push-hook')] = SECRET));
  afterAll(() => void delete process.env[hookSecret('push-hook')]);

  it('shows the address it listens on, worked out from its id, and never a secret', async () => {
    const s = await hook();
    expect(s.trigger).toMatchObject({ type: 'webhook', url: `${V1}/triggers/webhooks/${s.id}` });
    expect(JSON.stringify(s)).not.toContain(SECRET);
    expect(s.nextFireAt).toBeUndefined();
    await drop(s.id);
  });

  it('starts a run when the signature over the raw body is right, with no bearer token', async () => {
    const s = await hook();
    const body = '{ "ref": "refs/heads/main",  "n": 1 }'; // odd spacing: the signature is over these exact bytes
    const res = await post(s.id, body, signed(body));
    expect(res.statusCode).toBe(202);
    const out = res.json() as { outcome: string; runId: string };
    expect(out.outcome).toBe('started');
    const [run] = await runsOf(s.id);
    expect(run!.id).toBe(out.runId);
    expect(run!.trigger).toEqual({ type: 'webhook', scheduleId: s.id });
    expect((run!.input.params as { trigger: unknown }).trigger).toEqual({
      ref: 'refs/heads/main',
      n: 1,
    });
    expect(started).toContain(out.runId);
    await finish(out.runId);
    await drop(s.id);
  });

  it('also takes the GitHub-style header name', async () => {
    const s = await hook();
    const res = await post(s.id, '{}', {
      'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update('{}').digest('hex')}`,
      'x-github-delivery': 'gh-1',
    });
    expect(res.statusCode).toBe(202);
    await finish((res.json() as { runId: string }).runId);
    await drop(s.id);
  });

  it('answers 401, the same way, for a wrong, missing or malformed signature and for an id that does not exist', async () => {
    const s = await hook();
    const timer = await create({ name: 'Not a hook' });
    const body = '{"a":1}';
    const answers = [
      await post(s.id, body, signed(body, 'wrong-secret-0123456789')),
      await post(s.id, body),
      await post(s.id, body, { 'x-krama-signature': 'sha256=abc' }),
      await post(s.id, body, signed('{"a":2}')), // signed a different body
      await post('sch_doesnotexist', body, signed(body)),
      await post(timer.id, body, signed(body)), // exists, but is not a webhook schedule
      await post('not-an-id', body, signed(body)),
    ];
    for (const r of answers) {
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual(answers[0]!.json());
    }
    expect(await runsOf(s.id)).toHaveLength(0);
    await drop(s.id);
    await drop(timer.id);
  });

  it('answers 401 when the schedule names a secret that is not set', async () => {
    const s = await hook({ trigger: { type: 'webhook', url: 'x', secretRef: 'unset-secret' } });
    const res = await post(s.id, '{}', signed('{}'));
    expect(res.statusCode).toBe(401);
    expect((await post(s.id, '{}', signed('{}', ''))).statusCode).toBe(401);
    await drop(s.id);
  });

  it('limits the body, before anything is read of it', async () => {
    const s = await hook();
    const big = JSON.stringify({ pad: 'x'.repeat(300 * 1024) });
    const res = await post(s.id, big, signed(big));
    expect(res.statusCode).toBe(413);
    await drop(s.id);
  });

  it('reports what happened for a signed call that starts nothing: a paused schedule, an open run', async () => {
    const s = await hook();
    await call('POST', `/schedules/${s.id}/pause`);
    const paused = await post(s.id, '{}', { ...signed('{}'), 'x-krama-delivery': 'd1' });
    expect(paused.statusCode).toBe(202);
    expect(paused.json()).toEqual({ outcome: 'ignored', status: 'paused' });
    await call('POST', `/schedules/${s.id}/resume`);
    const first = await post(s.id, '{}', { ...signed('{}'), 'x-krama-delivery': 'd2' });
    expect((first.json() as { outcome: string }).outcome).toBe('started');
    clock.advance(10);
    const second = await post(s.id, '{}', { ...signed('{}'), 'x-krama-delivery': 'd3' });
    expect(second.json()).toEqual({ outcome: 'skipped', reason: 'overlap' });
    await finish((first.json() as { runId: string }).runId);
    await drop(s.id);
  });

  it('needs no token on this route and the others still do', async () => {
    expect((await app.inject({ method: 'GET', url: `${V1}/schedules` })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `${V1}/schedules/sch_x/fire`,
        })
      ).statusCode,
    ).toBe(401);
  });
});
