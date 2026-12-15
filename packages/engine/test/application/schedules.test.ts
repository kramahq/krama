import { describe, expect, it } from 'vitest';
import { DomainError, VersionConflictError, createEngine, type Store } from '../../src/index.js';
import { authorReviewerPack, createFakePorts } from '../../src/testing/index.js';
import {
  HOUR,
  MIN,
  auditActions,
  create,
  draft,
  eventTypes,
  pending,
  priya,
  setup,
  stored,
  tick,
} from './trigger-helpers.js';
import { arjun } from './helpers.js';

const T0 = '2026-10-03T09:00:00.000Z';
const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();

describe('creating a schedule', () => {
  it('stores it active, sets the next time, enqueues the first job and records who did it', async () => {
    const h = setup();
    const s = await create(h);
    expect(s).toMatchObject({ status: 'active', nextFireAt: at(HOUR), owner: { id: 'u_priya' } });

    const jobs = await pending(h, `schedule:${s.id}`);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      kind: 'schedule.fire',
      dueAt: at(HOUR),
      payload: { scheduleId: s.id, fireAt: at(HOUR) },
      dedupeKey: `sch:${s.id}:${at(HOUR)}`,
    });
    expect(await auditActions(h)).toContain('schedule.created');
  });

  it('a proposed schedule has no time and no job, never fires, and starts when a person activates it', async () => {
    const h = setup();
    const s = await create(h, { proposed: true });
    expect(s.status).toBe('proposed');
    expect(s.nextFireAt).toBeUndefined();
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(0);

    // Not even a manual fire starts it.
    expect(await h.engine.schedules.fire(s.id, { manual: true }, priya)).toMatchObject({
      outcome: 'ignored',
      status: 'proposed',
    });
    await expect(h.engine.schedules.pause(s.id, priya)).rejects.toMatchObject({
      code: 'invalid_transition',
    });

    h.p.clock.advance(10 * MIN);
    const active = (await h.engine.schedules.activate(s.id, arjun)).value;
    expect(active.status).toBe('active');
    // An interval keeps to the grid from when the schedule was created.
    expect(active.nextFireAt).toBe(at(HOUR));
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(1);
    expect(await auditActions(h)).toContain('schedule.activated');
    // Activating one that is already active changes nothing; one that was never proposed is refused.
    await h.engine.schedules.activate(s.id, arjun);
    const paused = await create(h);
    await h.engine.schedules.pause(paused.id, priya);
    await expect(h.engine.schedules.activate(paused.id, arjun)).rejects.toMatchObject({
      code: 'invalid_transition',
    });
  });

  it('refuses what cannot work: queue and cancel_previous, an unknown pack, a bad or past trigger', async () => {
    const h = setup();
    const policies = {
      overlap: 'queue' as const,
      missedFire: 'catch_up' as const,
      maxConcurrent: 1,
    };
    await expect(h.engine.schedules.create(draft({ policies }), priya)).rejects.toMatchObject({
      code: 'invalid_option',
    });
    await expect(
      h.engine.schedules.create(
        draft({ policies: { ...policies, overlap: 'cancel_previous' } }),
        priya,
      ),
    ).rejects.toBeInstanceOf(DomainError);
    await expect(
      h.engine.schedules.create(draft({ pack: { id: 'pack_nope', pin: 'latest' } }), priya),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      h.engine.schedules.create(draft({ pack: { id: 'pack_demo', pin: 'sha' } }), priya),
    ).rejects.toMatchObject({ code: 'invalid_option' });
    await expect(
      h.engine.schedules.create(draft({ trigger: { type: 'interval', everySeconds: -5 } }), priya),
    ).rejects.toMatchObject({ code: 'invalid_option' });
    await expect(
      h.engine.schedules.create(draft({ trigger: { type: 'once', at: at(-HOUR) } }), priya),
    ).rejects.toMatchObject({ code: 'invalid_option' });
    await expect(
      h.engine.schedules.create(draft({ projectId: 'proj_nope' }), priya),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect((await h.p.store.schedules.list()).items).toHaveLength(0);
    expect((await h.p.store.jobs.list()).items).toHaveLength(0);
  });

  it('uses the injected cron function and refuses cron when there is none', async () => {
    const h = setup();
    const trigger = { type: 'cron' as const, expression: '0 * * * *', timezone: 'UTC' };
    await expect(h.engine.schedules.create(draft({ trigger }), priya)).rejects.toMatchObject({
      code: 'invalid_option',
    });
    h.p.fireTimes.cron = (_t, after) => new Date(after.getTime() + 15 * MIN);
    const s = await create(h, { trigger });
    expect(s.nextFireAt).toBe(at(15 * MIN));
  });

  it('pins the pack version a schedule starts runs with', async () => {
    const h = setup();
    const sha = authorReviewerPack().source.sha;
    const s = await create(h, { pack: { id: 'pack_demo', pin: 'sha', sha } });
    const out = await h.engine.schedules.fire(s.id, { manual: true }, priya);
    expect(out).toMatchObject({ outcome: 'started' });
    if (out.outcome !== 'started') return;
    expect(out.run.pack.sha).toBe(sha);
    await expect(
      h.engine.schedules.create(
        draft({ pack: { id: 'pack_demo', pin: 'sha', sha: 'f'.repeat(40) } }),
        priya,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('previews the next times without storing anything', async () => {
    const h = setup();
    expect(h.engine.schedules.preview({ type: 'interval', everySeconds: 600 }, 3)).toEqual([
      at(10 * MIN),
      at(20 * MIN),
      at(30 * MIN),
    ]);
    expect(h.engine.schedules.preview({ type: 'once', at: at(HOUR) }, 5)).toEqual([at(HOUR)]);
    expect(() => h.engine.schedules.preview({ type: 'interval', everySeconds: 0 }, 2)).toThrow(
      DomainError,
    );
    expect((await h.p.store.jobs.list()).items).toHaveLength(0);
  });
});

describe('the fire job', () => {
  it('starts a run from the schedule, notes it, and enqueues the next job', async () => {
    const h = setup();
    const s = await create(h, {
      input: { text: 'summarise', topic: 'sales' },
      projectId: undefined,
    });
    h.p.clock.advance(HOUR);

    const handled = await tick(h);
    expect(handled.map((j) => j.kind)).toEqual(['schedule.fire']);

    const runs = (await h.p.store.runs.list()).items.map((r) => r.value);
    expect(runs).toHaveLength(1);
    const run = runs[0]!.run;
    expect(run).toMatchObject({
      title: 'Hourly digest',
      trigger: { type: 'schedule', scheduleId: s.id },
      input: { text: 'summarise', params: { topic: 'sales', trigger: {} } },
      budget: { max: { amount: 5, currency: 'USD' } },
      createdBy: { type: 'schedule', id: s.id },
    });
    expect(runs[0]!.idempotencyKey).toBe(`sch:${s.id}:${at(HOUR)}`);

    const after = await stored(h, s.id);
    expect(after.lastRun).toMatchObject({ runId: run.id, status: 'planning', at: at(HOUR) });
    expect(after.nextFireAt).toBe(at(2 * HOUR));
    expect(after.status).toBe('active');

    const fired = (await h.p.events.read({})).filter((e) => e.type === 'schedule.fired');
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      subject: { id: s.id },
      data: { runId: run.id, fireAt: at(HOUR), manual: false },
    });
    expect(await auditActions(h)).toContain('schedule.fired');

    const jobs = await pending(h, `schedule:${s.id}`);
    expect(jobs.map((j) => j.dueAt)).toEqual([at(2 * HOUR)]);
  });

  it('is safe to run twice for the same job: one run, one event, one next job', async () => {
    const h = setup();
    const s = await create(h);
    h.p.clock.advance(HOUR);
    const [job] = await h.p.store.jobs.claimDue(h.p.clock.now(), 5, 1000);
    const handler = h.engine.jobHandlers()['schedule.fire']!;

    await handler(job!);
    await handler(job!);

    expect((await h.p.store.runs.list()).items).toHaveLength(1);
    expect((await eventTypes(h)).filter((t) => t === 'schedule.fired')).toHaveLength(1);
    // The job being handled is still claimed; what matters is that only one is waiting for the next time.
    const next = (await pending(h, `schedule:${s.id}`, 'schedule.fire')).filter(
      (j) => j.status === 'pending',
    );
    expect(next.map((j) => j.dueAt)).toEqual([at(2 * HOUR)]);
  });

  it('notes a run that was created before the process stopped, and still creates no second one', async () => {
    const h = setup();
    const s = await create(h);
    h.p.clock.advance(HOUR);
    // The run exists (as if the first attempt died right after creating it) but the schedule never heard of it.
    const first = await h.engine.runs.create({ packId: 'pack_demo', input: {} }, priya, {
      idempotencyKey: `sch:${s.id}:${at(HOUR)}`,
      trigger: { type: 'schedule', scheduleId: s.id },
    });
    await tick(h);
    expect((await h.p.store.runs.list()).items).toHaveLength(1);
    expect((await stored(h, s.id)).lastRun?.runId).toBe(first.id);
  });

  it('skips while a run of the same schedule is not finished, and fires again once it is', async () => {
    const h = setup();
    const s = await create(h);
    h.p.clock.advance(HOUR);
    await tick(h);
    const [{ value: first }] = (await h.p.store.runs.list()).items as [
      { value: { run: { id: string } } },
    ];

    h.p.clock.advance(HOUR);
    await tick(h);
    expect((await h.p.store.runs.list()).items).toHaveLength(1);
    const skipped = (await h.p.events.read({})).filter((e) => e.type === 'schedule.skipped');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.data).toMatchObject({ reason: 'overlap', runId: first.run.id });
    expect(await auditActions(h)).toContain('schedule.skipped');
    // The schedule keeps its rhythm.
    expect((await stored(h, s.id)).nextFireAt).toBe(at(3 * HOUR));

    await h.engine.runs.stop(first.run.id, priya);
    h.p.clock.advance(HOUR);
    await tick(h);
    expect((await h.p.store.runs.list()).items).toHaveLength(2);
  });

  it('starts another run when overlap is allow', async () => {
    const h = setup();
    await create(h, {
      policies: { overlap: 'allow', missedFire: 'catch_up', maxConcurrent: 3 },
    });
    h.p.clock.advance(HOUR);
    await tick(h);
    h.p.clock.advance(HOUR);
    await tick(h);
    expect((await h.p.store.runs.list()).items).toHaveLength(2);
    expect(await eventTypes(h)).not.toContain('schedule.skipped');
  });

  it('catch_up: everything missed while the server was down is one fire, then the next time ahead', async () => {
    const h = setup();
    const s = await create(h);
    h.p.clock.advance(5 * HOUR + 10 * MIN); // five fire times passed
    await tick(h);

    const runs = (await h.p.store.runs.list()).items;
    expect(runs).toHaveLength(1);
    // The run is for the time that was due, so a repeat of this job finds it.
    expect(runs[0]!.value.idempotencyKey).toBe(`sch:${s.id}:${at(HOUR)}`);
    expect((await stored(h, s.id)).nextFireAt).toBe(at(6 * HOUR));
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(1);
    // Nothing else is due, so the loop finds nothing to catch up on.
    expect(await tick(h)).toHaveLength(0);
  });

  it('drop: a job handled more than a minute late starts nothing and only schedules the next', async () => {
    const h = setup();
    const s = await create(h, {
      policies: { overlap: 'skip', missedFire: 'drop', maxConcurrent: 1 },
    });
    h.p.clock.advance(HOUR + 2 * MIN);
    await tick(h);

    expect((await h.p.store.runs.list()).items).toHaveLength(0);
    const skipped = (await h.p.events.read({})).filter((e) => e.type === 'schedule.skipped');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.data).toMatchObject({ reason: 'missed', fireAt: at(HOUR) });
    expect((await stored(h, s.id)).nextFireAt).toBe(at(2 * HOUR));
  });

  it('drop: a job only a few seconds late still fires', async () => {
    const h = setup();
    await create(h, { policies: { overlap: 'skip', missedFire: 'drop', maxConcurrent: 1 } });
    h.p.clock.advance(HOUR + 30_000);
    await tick(h);
    expect((await h.p.store.runs.list()).items).toHaveLength(1);
  });

  it('a once schedule fires once, then pauses with nothing left to do', async () => {
    const h = setup();
    const s = await create(h, { trigger: { type: 'once', at: at(HOUR) } });
    expect(s.nextFireAt).toBe(at(HOUR));
    h.p.clock.advance(HOUR);
    await tick(h);

    expect((await h.p.store.runs.list()).items).toHaveLength(1);
    const after = await stored(h, s.id);
    expect(after.status).toBe('paused');
    expect(after.nextFireAt).toBeUndefined();
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(0);
    expect(await eventTypes(h)).toContain('schedule.paused');
    // It has no future time, so it cannot be resumed.
    await expect(h.engine.schedules.resume(s.id, priya)).rejects.toMatchObject({
      code: 'invalid_option',
    });
  });

  it('an interval counts from when the schedule was created', async () => {
    const h = setup();
    const s = await create(h);
    h.p.clock.advance(HOUR + 25 * MIN); // handled late
    await tick(h);
    // The grid is creation + k hours, not handling time + 1 hour.
    expect((await stored(h, s.id)).nextFireAt).toBe(at(2 * HOUR));
  });

  it('does nothing for a schedule that was paused or deleted while the job waited', async () => {
    const h = setup();
    const a = await create(h);
    const b = await create(h);
    h.p.clock.advance(HOUR);
    const jobs = await h.p.store.jobs.claimDue(h.p.clock.now(), 10, 1000);
    expect(jobs).toHaveLength(2);
    await h.engine.schedules.pause(a.id, priya);
    await h.engine.schedules.delete(b.id, priya);
    for (const j of jobs) await h.engine.jobHandlers()['schedule.fire']!(j);
    expect((await h.p.store.runs.list()).items).toHaveLength(0);
  });
});

describe('firing by hand, by a webhook or by an event', () => {
  it('does not fire a paused schedule unless a person asks for it, and then marks it manual', async () => {
    const h = setup();
    const s = await create(h);
    await h.engine.schedules.pause(s.id, priya);
    expect(await h.engine.schedules.fire(s.id, {}, priya)).toEqual({
      outcome: 'ignored',
      status: 'paused',
    });
    expect((await h.p.store.runs.list()).items).toHaveLength(0);

    const out = await h.engine.schedules.fire(s.id, { manual: true }, priya);
    expect(out.outcome).toBe('started');
    const fired = (await h.p.events.read({})).filter((e) => e.type === 'schedule.fired');
    expect(fired[0]!.data).toMatchObject({ manual: true });
    // A manual fire does not move the timer: the schedule is still paused with no job.
    expect((await stored(h, s.id)).status).toBe('paused');
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(0);
  });

  it('the same fire time twice is one run', async () => {
    const h = setup();
    const s = await create(h, { trigger: { type: 'webhook', url: '/hooks/x', secretRef: 's' } });
    const when = new Date(at(5 * MIN));
    const a = await h.engine.schedules.fire(s.id, { at: when }, priya);
    const b = await h.engine.schedules.fire(s.id, { at: when }, priya);
    expect(a.outcome).toBe('started');
    expect(b.outcome).toBe('duplicate');
    expect((await h.p.store.runs.list()).items).toHaveLength(1);
    expect((await eventTypes(h)).filter((t) => t === 'schedule.fired')).toHaveLength(1);
  });

  it('a webhook or event schedule has no timer, and its runs carry the trigger type and the payload', async () => {
    const h = setup();
    const hook = await create(h, { trigger: { type: 'webhook', url: '/hooks/x', secretRef: 's' } });
    const evt = await create(h, {
      trigger: { type: 'event', source: 'github', filter: { kind: 'push' } },
      policies: { overlap: 'allow', missedFire: 'catch_up', maxConcurrent: 5 },
    });
    expect(hook.nextFireAt).toBeUndefined();
    expect((await h.p.store.jobs.list()).items).toHaveLength(0);

    const a = await h.engine.schedules.fire(
      hook.id,
      { payload: { branch: 'main' }, at: new Date(at(MIN)) },
      priya,
    );
    const b = await h.engine.schedules.fire(evt.id, { at: new Date(at(MIN)) }, priya);
    if (a.outcome !== 'started' || b.outcome !== 'started') throw new Error('not started');
    expect(a.run.trigger).toEqual({ type: 'webhook', scheduleId: hook.id });
    expect(a.run.input.params).toMatchObject({ trigger: { branch: 'main' } });
    expect(b.run.trigger).toEqual({ type: 'event', scheduleId: evt.id });
  });

  it('a manual fire of a webhook schedule is still a schedule trigger', async () => {
    const h = setup();
    const hook = await create(h, { trigger: { type: 'webhook', url: '/hooks/x', secretRef: 's' } });
    const out = await h.engine.schedules.fire(hook.id, { manual: true }, priya);
    if (out.outcome !== 'started') throw new Error('not started');
    expect(out.run.trigger.type).toBe('schedule');
  });

  it('tells the runner to start the run it created, and blocks the run if that fails', async () => {
    const p = createFakePorts([authorReviewerPack()]);
    const started: string[] = [];
    let fail = false;
    const engine = createEngine(
      p,
      {},
      {
        startRun: async (run) => {
          started.push(run.id);
          if (fail) throw new Error('no capacity');
        },
      },
    );
    const s = (await engine.schedules.create(draft(), priya)).value;
    const a = await engine.schedules.fire(s.id, { manual: true }, priya);
    if (a.outcome !== 'started') throw new Error('not started');
    expect(started).toEqual([a.run.id]);

    fail = true;
    p.clock.advance(MIN);
    await engine.runs.stop(a.run.id, priya);
    const b = await engine.schedules.fire(s.id, { manual: true }, priya);
    if (b.outcome !== 'started') throw new Error('not started');
    const run = (await p.store.runs.get(b.run.id))!.value.run;
    expect(run.status).toBe('failed');
    expect(run.statusReason).toContain('no capacity');
  });
});

describe('a run that cannot start', () => {
  it('puts the schedule in error, stops its timer, says why, and does not fail the job', async () => {
    const h = setup();
    const s = await create(h);
    (h.p.packs as unknown as { packs: unknown[] }).packs.length = 0;
    h.p.clock.advance(HOUR);

    await expect(tick(h)).resolves.toHaveLength(1);

    const after = await stored(h, s.id);
    expect(after.status).toBe('error');
    expect(after.nextFireAt).toBeUndefined();
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(0);
    const failed = (await h.p.events.read({})).filter((e) => e.type === 'schedule.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data).toMatchObject({ fireAt: at(HOUR) });
    expect(String(failed[0]!.data.error)).toContain('pack_demo');
    expect(await auditActions(h)).toContain('schedule.failed');
    expect((await h.p.store.runs.list()).items).toHaveLength(0);
  });

  it('reports a failed manual fire without throwing', async () => {
    const h = setup();
    const s = await create(h);
    (h.p.packs as unknown as { packs: unknown[] }).packs.length = 0;
    const out = await h.engine.schedules.fire(s.id, { manual: true }, priya);
    expect(out.outcome).toBe('failed');
  });

  it('lets a person resume it once the cause is fixed', async () => {
    const h = setup();
    const s = await create(h);
    const packs = (h.p.packs as unknown as { packs: unknown[] }).packs;
    const saved = [...packs];
    packs.length = 0;
    h.p.clock.advance(HOUR);
    await tick(h);
    packs.push(...saved);
    const back = (await h.engine.schedules.resume(s.id, priya)).value;
    expect(back.status).toBe('active');
    expect(back.nextFireAt).toBe(at(2 * HOUR));
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(1);
  });
});

describe('pause, resume, change and delete', () => {
  it('pause cancels the timer and says so; resume works the next time out from now', async () => {
    const h = setup();
    const s = await create(h);
    const paused = (await h.engine.schedules.pause(s.id, priya)).value;
    expect(paused.status).toBe('paused');
    expect(paused.nextFireAt).toBeUndefined();
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(0);
    expect(await eventTypes(h)).toContain('schedule.paused');
    expect(await auditActions(h)).toContain('schedule.paused');

    h.p.clock.advance(3 * HOUR + 5 * MIN);
    // Nothing fires in the meantime.
    expect(await tick(h)).toHaveLength(0);
    const back = (await h.engine.schedules.resume(s.id, priya)).value;
    expect(back).toMatchObject({ status: 'active', nextFireAt: at(4 * HOUR) });
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(1);
  });

  it('delete cancels its jobs and removes it, but keeps the runs it started', async () => {
    const h = setup();
    const s = await create(h);
    const out = await h.engine.schedules.fire(s.id, { manual: true }, priya);
    expect(out.outcome).toBe('started');
    await h.engine.schedules.delete(s.id, priya);

    expect(await h.p.store.schedules.get(s.id)).toBeUndefined();
    expect(await pending(h, `schedule:${s.id}`)).toHaveLength(0);
    expect((await h.p.store.runs.list()).items).toHaveLength(1);
    expect(await auditActions(h)).toContain('schedule.deleted');
    await expect(h.engine.schedules.get(s.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.engine.schedules.delete(s.id, priya)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('a new trigger replaces the old timer; other changes leave it alone', async () => {
    const h = setup();
    const s = await create(h);
    const before = (await pending(h, `schedule:${s.id}`))[0]!;

    await h.engine.schedules.patch(s.id, { name: 'Renamed' }, priya);
    expect((await pending(h, `schedule:${s.id}`))[0]!.id).toBe(before.id);

    const out = await h.engine.schedules.patch(
      s.id,
      { trigger: { type: 'interval', everySeconds: 900 } },
      priya,
    );
    expect(out.value).toMatchObject({ name: 'Renamed', nextFireAt: at(15 * MIN) });
    const jobs = await pending(h, `schedule:${s.id}`);
    expect(jobs.map((j) => j.dueAt)).toEqual([at(15 * MIN)]);
    expect(await auditActions(h)).toContain('schedule.updated');
  });

  it('a change is refused when the schedule moved on, or the new values are not allowed', async () => {
    const h = setup();
    const s = await create(h);
    const seen = (await h.p.store.schedules.get(s.id))!.version;
    await h.engine.schedules.patch(s.id, { name: 'one' }, priya, seen);
    await expect(
      h.engine.schedules.patch(s.id, { name: 'two' }, priya, seen),
    ).rejects.toBeInstanceOf(VersionConflictError);
    await expect(
      h.engine.schedules.patch(
        s.id,
        { policies: { overlap: 'queue', missedFire: 'drop', maxConcurrent: 1 } },
        priya,
      ),
    ).rejects.toMatchObject({ code: 'invalid_option' });
    expect((await stored(h, s.id)).name).toBe('one');
  });

  it('lists with a status filter', async () => {
    const h = setup();
    await create(h);
    const b = await create(h);
    await h.engine.schedules.pause(b.id, priya);
    const page = await h.engine.schedules.list({ status: ['paused'] });
    expect(page.items.map((i) => i.value.id)).toEqual([b.id]);
  });
});

describe('when triggers are not available', () => {
  it('schedule and sleep methods say so, and everything else works as before', async () => {
    const p = createFakePorts([authorReviewerPack()]);
    // The same store with the trigger parts taken away, as an adapter that has not built them yet.
    const real = p.store;
    const store: Store = new Proxy(real, {
      get: (target, prop) => {
        if (prop === 'jobs' || prop === 'schedules') return undefined;
        if (prop === 'transaction')
          return (fn: (tx: Store) => unknown) => target.transaction(() => fn(store) as never);
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === 'function' ? (v as () => unknown).bind(target) : v;
      },
    });
    const bare = { ...p, store };
    const engine = createEngine(bare);
    await expect(engine.schedules.create(draft(), priya)).rejects.toMatchObject({
      code: 'triggers_unavailable',
      message: expect.stringContaining('not available'),
    });
    await expect(engine.schedules.list()).rejects.toMatchObject({ code: 'triggers_unavailable' });

    const run = await engine.runs.create({ packId: 'pack_demo', input: { text: 'x' } }, priya);
    await engine.runs.plan(run.id);
    await expect(engine.runs.sleep(run.id, { until: at(HOUR) }, priya)).rejects.toMatchObject({
      code: 'triggers_unavailable',
    });
    await engine.runs.stop(run.id, priya);
  });

  it('without fire times a time schedule is refused but a webhook one works', async () => {
    const p = createFakePorts([authorReviewerPack()]);
    const { fireTimes: _unused, ...rest } = p;
    void _unused;
    const engine = createEngine(rest);
    await expect(engine.schedules.create(draft(), priya)).rejects.toMatchObject({
      code: 'triggers_unavailable',
    });
    const hook = await engine.schedules.create(
      draft({ trigger: { type: 'webhook', url: '/h', secretRef: 's' } }),
      priya,
    );
    expect(hook.value.status).toBe('active');
  });
});
