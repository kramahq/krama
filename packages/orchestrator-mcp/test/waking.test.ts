import type { ActorRef } from '@kramahq/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { corePrompt, parseDuration, renderOrchestratorPrompt, wakeMessage } from '../src/index.js';
import { call, connect, pack, rig, type Rig } from './rig.js';

const open: Rig[] = [];
const make = async (o?: Parameters<typeof rig>[0]) => {
  const r = await rig(o);
  open.push(r);
  return r;
};
afterEach(async () => {
  await Promise.all(open.splice(0).map((r) => r.close()));
});

const user: ActorRef = { type: 'user', id: 'u1', name: 'U1' };
const HOUR = 3_600_000;
const T0 = Date.parse('2026-10-03T09:00:00.000Z'); // the fake clock's start
const at = (ms: number) => new Date(T0 + ms).toISOString();

const status = async (r: Rig, id = r.runId) => (await r.p.store.runs.get(id))!.value.run.status;

/** Another run on the same server, with its own token and client. */
async function another(r: Rig, over: { projectId?: string; mode?: 'autopilot' | 'review' } = {}) {
  const run = await r.engine.runs.create(
    {
      packId: 'pack_demo',
      input: { text: 'Another job' },
      budget: { max: 10 },
      ...(over.mode ? { mode: over.mode } : {}),
      ...(over.projectId ? { projectId: over.projectId } : {}),
    },
    user,
  );
  await r.engine.runs.plan(run.id);
  const client = await connect(r.url, r.mcp.tokens.issue(run.id));
  open.push({ ...r, close: () => client.close() } as Rig);
  return { runId: run.id, client };
}

const addProject = (r: Rig, id: string) =>
  r.p.store.projects.put({ id, name: id, createdAt: at(0), links: {} } as never);

describe('parseDuration', () => {
  it('reads a number and a unit', () => {
    expect(parseDuration('45m')).toBe(45 * 60_000);
    expect(parseDuration('6h')).toBe(6 * HOUR);
    expect(parseDuration('2d')).toBe(48 * HOUR);
    expect(parseDuration(' 1.5 H ')).toBe(1.5 * HOUR);
  });
  it('refuses anything else', () => {
    for (const bad of ['', 'soon', '5', '-3h', '0m', 'h', '2 days'])
      expect(() => parseDuration(bad), bad).toThrow(/not a duration/);
  });
});

describe('sleep_until arguments', () => {
  it('needs exactly one of until and after', async () => {
    const r = await make();
    const neither = await call(r.client, 'sleep_until', { note: 'n' });
    expect(neither).toMatchObject({ ok: false, data: { code: 'invalid_argument' } });
    const both = await call(r.client, 'sleep_until', {
      until: at(HOUR),
      after: '1h',
      note: 'n',
    });
    expect(both).toMatchObject({ ok: false, data: { code: 'invalid_argument' } });
    expect(await status(r)).toBe('running');
  });

  it('refuses a bad duration, a time without a zone, and a time that is not one', async () => {
    const r = await make();
    for (const args of [{ after: 'soon' }, { until: '2026-10-03T10:00:00' }, { until: 'later' }]) {
      const res = await call(r.client, 'sleep_until', { ...args, note: 'n' });
      expect(res, JSON.stringify(args)).toMatchObject({
        ok: false,
        data: { code: 'invalid_argument' },
      });
    }
    expect(await status(r)).toBe('running');
  });

  it('needs a note, and not a blank one', async () => {
    const r = await make();
    const missing = await r.client.callTool({ name: 'sleep_until', arguments: { after: '1h' } });
    expect(missing.isError).toBe(true);
    const blank = await call(r.client, 'sleep_until', { after: '1h', note: '   ' });
    expect(blank).toMatchObject({ ok: false, data: { code: 'invalid_argument' } });
    expect(await status(r)).toBe('running');
  });
});

describe('sleep_until', () => {
  it('puts the run to sleep with its note and tells the model to stop', async () => {
    const r = await make();
    const res = await call(r.client, 'sleep_until', { after: '45m', note: 'Check the deployment' });
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      status: 'waiting',
      until: at(45 * 60_000),
      note: 'Check the deployment',
    });
    expect(res.data.message).toContain(`asleep until ${at(45 * 60_000)}`);
    expect(res.data.message).toContain('End your turn now');
    expect(res.data.message).toContain('you will get a message');
    const run = (await r.p.store.runs.get(r.runId))!.value.run;
    expect(run.status).toBe('waiting');
    expect(run.wake).toEqual({ at: at(45 * 60_000), note: 'Check the deployment', count: 0 });
  });

  it('takes an absolute time with a zone', async () => {
    const r = await make();
    const res = await call(r.client, 'sleep_until', {
      until: '2026-10-03T12:00:00+02:00',
      note: 'n',
    });
    expect(res.data.until).toBe('2026-10-03T10:00:00.000Z');
  });

  it('a run that is not running is told why', async () => {
    const r = await make({ start: false });
    const res = await call(r.client, 'sleep_until', { after: '1h', note: 'n' });
    expect(res).toMatchObject({ ok: false, data: { code: 'invalid_transition' } });
    expect(res.data.message).toContain('planning');
    expect(res.data.message).toContain('only a running run can sleep');
  });

  it('too far ahead and in the past come back as invalid options', async () => {
    const r = await make();
    const far = await call(r.client, 'sleep_until', { after: '31d', note: 'n' });
    expect(far).toMatchObject({ ok: false, data: { code: 'invalid_option' } });
    expect(far.data.message).toContain('30 days');
    const past = await call(r.client, 'sleep_until', { until: at(-HOUR), note: 'n' });
    expect(past).toMatchObject({ ok: false, data: { code: 'invalid_option' } });
    expect(past.data.message).toContain('future');
    expect(await status(r)).toBe('running');
  });

  it('says so when the run has used all its wake-ups', async () => {
    const r = await make({ policy: { maxWakes: 1 } });
    expect((await call(r.client, 'sleep_until', { after: '1h', note: 'n' })).ok).toBe(true);
    await r.engine.runs.wake(r.runId);
    const again = await call(r.client, 'sleep_until', { after: '1h', note: 'n' });
    expect(again).toMatchObject({ ok: false, data: { code: 'wake_cap_reached' } });
    expect(again.data.message).toContain('request_decision');
    expect(await status(r)).toBe('running');
  });

  it('says so when the server has no timers', async () => {
    const r = await make();
    Object.defineProperty(r.p.store, 'jobs', { value: undefined });
    const res = await call(r.client, 'sleep_until', { after: '1h', note: 'n' });
    expect(res).toMatchObject({ ok: false, data: { code: 'triggers_unavailable' } });
    expect(res.data.message).toContain('no timers');
    expect(res.data.message).toContain('Do not wait by calling tools in a loop');
  });
});

describe('schedule_create', () => {
  const args = {
    name: 'Morning digest',
    when: 'every 6h',
    task: 'Summarise the overnight changes',
  };

  it('proposes the schedule and asks a person, in review and in autopilot alike', async () => {
    for (const mode of ['review', 'autopilot'] as const) {
      const r = await make();
      const o = await another(r, { mode });
      const res = await call(o.client, 'schedule_create', args);
      expect(res.ok, mode).toBe(true);
      expect(res.data).toMatchObject({ status: 'proposed' });
      expect(res.data.message).toContain('does not run yet');
      const s = (await r.p.store.schedules!.get(res.data.scheduleId))!.value;
      expect(s.status).toBe('proposed');
      expect(s.nextFireAt).toBeUndefined(); // never fires before confirmation
      expect(await r.p.store.jobs!.list()).toMatchObject({ items: [] });

      const d = (await r.p.store.decisions.get(res.data.decisionId))!.value.decision;
      expect(d).toMatchObject({
        status: 'pending',
        runId: o.runId,
        subject: { type: 'schedule', id: s.id },
      });
      expect(d.title).toContain('Morning digest');
      expect(d.question).toContain('Morning digest');
      expect(d.question).toContain('every 21600 s');
      expect(d.question).toContain('10 USD');
      expect(d.question).toContain('Summarise the overnight changes');
      for (const h of [6, 12, 18]) expect(d.question).toContain(at(h * HOUR));
      expect(res.data.nextFireTimes).toEqual([at(6 * HOUR), at(12 * HOUR), at(18 * HOUR)]);
      expect(await status(r, o.runId)).toBe('awaiting_decision');
    }
  });

  it('records the creating run, the pack at the run version, and the task', async () => {
    const r = await make();
    const res = await call(r.client, 'schedule_create', args);
    const s = (await r.p.store.schedules!.get(res.data.scheduleId))!.value;
    expect(s.owner).toEqual({ type: 'orchestrator', id: r.runId });
    expect(s.description).toContain(r.runId);
    expect(s.pack).toEqual({ id: 'pack_demo', pin: 'sha', sha: 'abc123' });
    expect(s.input).toEqual({ text: 'Summarise the overnight changes' });
    expect(s.trigger).toEqual({ type: 'interval', everySeconds: 21_600 });
    expect(s.policies).toMatchObject({ overlap: 'skip', maxConcurrent: 1 });
  });

  it("defaults the budget to the run's cap and never goes above it", async () => {
    const r = await make();
    const def = await call(r.client, 'schedule_create', args);
    expect(def.data.budgetPerRun).toEqual({ amount: 10, currency: 'USD' });
    expect(def.data.note).toBeUndefined();
    const lower = await call(r.client, 'schedule_create', { ...args, budgetUsd: 3 });
    expect(lower.data.budgetPerRun.amount).toBe(3);
    const higher = await call(r.client, 'schedule_create', { ...args, budgetUsd: 500 });
    expect(higher.data.budgetPerRun.amount).toBe(10);
    expect(higher.data.note).toContain('lowered');
    const stored = (await r.p.store.schedules!.get(higher.data.scheduleId))!.value;
    expect(stored.budget.perRun.amount).toBe(10);
  });

  it('takes a one-off time, and another pack when asked', async () => {
    const r = await make();
    const res = await call(r.client, 'schedule_create', {
      ...args,
      when: `at ${at(2 * HOUR)}`,
      packId: 'pack_demo',
    });
    expect(res.data.nextFireTimes).toEqual([at(2 * HOUR)]);
    const s = (await r.p.store.schedules!.get(res.data.scheduleId))!.value;
    expect(s.trigger).toEqual({ type: 'once', at: at(2 * HOUR) });
    const other = await call(r.client, 'schedule_create', { ...args, packId: 'pack_nope' });
    expect(other).toMatchObject({ ok: false, data: { code: 'not_found' } });
  });

  it('refuses a timing it cannot use, and leaves nothing behind', async () => {
    const r = await make();
    const bad: [string, string][] = [
      ['weekly', 'invalid_argument'],
      ['every 1m', 'invalid_argument'],
      ['every soon', 'invalid_argument'],
      ['at 2026-10-03T10:00:00', 'invalid_argument'],
      [`at ${at(-HOUR)}`, 'invalid_option'],
      ['cron 0 9 * * *', 'invalid_option'], // the fake has no calendar maths
    ];
    for (const [when, code] of bad) {
      const res = await call(r.client, 'schedule_create', { ...args, when });
      expect(res, when).toMatchObject({ ok: false, data: { code } });
    }
    expect((await r.p.store.schedules!.list({})).items).toHaveLength(0);
    expect((await r.p.store.decisions.list({})).items).toHaveLength(0);
  });

  it('takes a cron timing in a zone', async () => {
    const r = await make();
    (r.p.fireTimes as { cron?: unknown }).cron = (_t: unknown, after: Date) =>
      new Date(after.getTime() + HOUR);
    const res = await call(r.client, 'schedule_create', {
      ...args,
      when: 'cron 0 9 * * 1-5',
      timezone: 'Europe/London',
    });
    expect(res.ok).toBe(true);
    const s = (await r.p.store.schedules!.get(res.data.scheduleId))!.value;
    expect(s.trigger).toEqual({
      type: 'cron',
      expression: '0 9 * * 1-5',
      timezone: 'Europe/London',
    });
  });

  it('says so when the server has no scheduler', async () => {
    const r = await make();
    (r.p as { fireTimes?: unknown }).fireTimes = undefined;
    const res = await call(r.client, 'schedule_create', args);
    expect(res).toMatchObject({ ok: false, data: { code: 'triggers_unavailable' } });
    expect(res.data.message).toContain('no scheduler');
  });

  it('removes the schedule if the question to a person could not be raised', async () => {
    const r = await make();
    const request = r.engine.decisions.request.bind(r.engine.decisions);
    r.engine.decisions.request = () => Promise.reject(new Error('store down'));
    const res = await call(r.client, 'schedule_create', args);
    r.engine.decisions.request = request;
    expect(res.ok).toBe(false);
    expect((await r.p.store.schedules!.list({})).items).toHaveLength(0);
  });
});

describe('schedule_list and schedule_cancel', () => {
  const draft = (name: string, owner: ActorRef, projectId?: string) =>
    ({
      name,
      pack: { id: 'pack_demo', pin: 'latest' },
      trigger: { type: 'interval', everySeconds: 3600 },
      input: { text: name },
      policies: { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1 },
      budget: { perRun: { amount: 5, currency: 'USD' } },
      ...(projectId ? { projectId } : {}),
      proposed: true,
      owner,
    }) as never;

  async function world() {
    const r = await make();
    await addProject(r, 'proj_a');
    await addProject(r, 'proj_b');
    const a1 = await another(r, { projectId: 'proj_a' });
    const a2 = await another(r, { projectId: 'proj_a' });
    const b = await another(r, { projectId: 'proj_b' });
    const loose = await another(r); // no project
    const mine = (o: { runId: string }) => ({ type: 'orchestrator', id: o.runId }) as ActorRef;
    const make1 = async (name: string, by: ActorRef, projectId?: string) =>
      (await r.engine.schedules.create(draft(name, by, projectId), by)).value.id;
    return {
      r,
      a1,
      a2,
      b,
      loose,
      s1: await make1('a1 made', mine(a1), 'proj_a'),
      s2: await make1('a2 made', mine(a2), 'proj_a'),
      sB: await make1('b made', mine(b), 'proj_b'),
      sPerson: await make1('person made', user, 'proj_a'),
      sLoose: await make1('loose made', mine(loose)),
      sLoose2: await make1('other loose', { type: 'orchestrator', id: 'run_other' }),
    };
  }

  const names = (res: { data: Record<string, unknown> }) =>
    (res.data.schedules as { name: string }[]).map((s) => s.name).sort();

  it('lists what agents made in the same project, and nothing from other projects or by people', async () => {
    const w = await world();
    expect(names(await call(w.a1.client, 'schedule_list'))).toEqual(['a1 made', 'a2 made']);
    expect(names(await call(w.b.client, 'schedule_list'))).toEqual(['b made']);
  });

  it('with no project, lists only what this run made', async () => {
    const w = await world();
    expect(names(await call(w.loose.client, 'schedule_list'))).toEqual(['loose made']);
    const res = await call(w.loose.client, 'schedule_list');
    expect(res.data.schedules[0]).toMatchObject({
      status: 'proposed',
      trigger: 'every 3600 s',
      budgetPerRun: { amount: 5, currency: 'USD' },
    });
  });

  it("cancels one made in its project, and refuses anyone else's the same way as a missing one", async () => {
    const w = await world();
    const ok = await call(w.a1.client, 'schedule_cancel', { scheduleId: w.s2 });
    expect(ok).toMatchObject({ ok: true, data: { deleted: true, name: 'a2 made' } });
    expect(await w.r.p.store.schedules!.get(w.s2)).toBeUndefined();

    const refused = [w.sB, w.sPerson, w.sLoose, w.sLoose2];
    for (const id of refused) {
      const res = await call(w.a1.client, 'schedule_cancel', { scheduleId: id });
      expect(res, id).toMatchObject({ ok: false, data: { code: 'not_found' } });
      expect(await w.r.p.store.schedules!.get(id), id).toBeDefined();
    }
    const missing = await call(w.a1.client, 'schedule_cancel', { scheduleId: 'sch_nope' });
    expect(missing.data.code).toBe('not_found');
    expect((await call(w.loose.client, 'schedule_cancel', { scheduleId: w.s1 })).ok).toBe(false);
  });
});

describe('the orchestrator protocol', () => {
  it('teaches sleep and schedules, and forbidding busy-waiting, in both delegation modes', () => {
    for (const mode of ['krama', 'native'] as const) {
      const p = corePrompt(mode);
      expect(p, mode).toContain('`sleep_until`');
      expect(p, mode).toContain('`schedule_create`');
      expect(p, mode).toContain('`schedule_list`');
      expect(p, mode).toContain('`schedule_cancel`');
      expect(p, mode).toContain('Never pass time by looping on `get_run`');
      expect(p, mode).toContain('independent of this run');
      expect(p, mode).toContain('a deployment, a review by someone else');
      expect(p, mode).toContain('End your turn straight away');
    }
  });

  it('is in the rendered prompt of a native run too', () => {
    const run = {
      id: 'run_1',
      title: 'T',
      input: {},
      mode: 'review',
      orchestrator: { definitionId: 'o', backend: 'b', delegation: 'native' },
    } as never;
    const text = renderOrchestratorPrompt({ run, pack: pack(), roster: [], agents: [] });
    expect(text).toContain('`sleep_until`');
  });
});

describe('wakeMessage', () => {
  it('says a timer wake-up was planned, how long it slept, and repeats the note', () => {
    const m = wakeMessage({
      note: 'Check the deploy',
      sleptMs: 2 * HOUR + 5 * 60_000,
      reason: 'timer',
    });
    expect(m).toContain('waking after 2 h 5 min as planned');
    expect(m).toContain('Check the deploy');
    expect(m).not.toContain('interrupted');
  });
  it('says when a person resumed it early', () => {
    const m = wakeMessage({ note: 'n', sleptMs: 10 * 60_000, reason: 'resumed by a person' });
    expect(m).toContain('A person resumed the run early');
    expect(m).toContain('after 10 min');
    expect(m).not.toContain('as planned');
  });
  it('copes with no note, and tells a restarted orchestrator what happened', () => {
    expect(wakeMessage({ reason: 'timer' })).toContain('You left no note');
    const m = wakeMessage({ note: 'n', reason: 'timer' }, { restarted: true });
    expect(m).toContain('was interrupted and has been resumed');
    expect(m.indexOf('interrupted')).toBeLessThan(m.indexOf('as planned'));
  });
});
