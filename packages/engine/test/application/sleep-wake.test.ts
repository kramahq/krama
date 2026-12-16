import { describe, expect, it } from 'vitest';
import { DomainError } from '../../src/index.js';
import { arjun, priya, setup, types } from './helpers.js';
import { HOUR, MIN, auditActions, pending, tick } from './trigger-helpers.js';

const DAY = 24 * HOUR;
const T0 = Date.parse('2026-10-03T09:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();

async function running(policy = {}) {
  const h = setup(undefined, policy);
  const run = await h.engine.runs.create({ packId: 'pack_demo', input: { text: 'go' } }, priya);
  await h.engine.runs.plan(run.id);
  return { h, id: run.id };
}
const get = async (h: Awaited<ReturnType<typeof running>>['h'], id: string) =>
  (await h.p.store.runs.get(id))!;

describe('sleep', () => {
  it('parks a running run, leaves a note, enqueues the wake-up and says so', async () => {
    const { h, id } = await running();
    const run = await h.engine.runs.sleep(
      id,
      { until: at(2 * HOUR), note: 'check the build' },
      priya,
    );

    expect(run.status).toBe('waiting');
    expect(run.wake).toEqual({ at: at(2 * HOUR), note: 'check the build', count: 0 });
    const jobs = await pending(h, `run:${id}`, 'run.wake');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      dueAt: at(2 * HOUR),
      payload: { runId: id, note: 'check the build' },
      dedupeKey: `wake:${id}:${at(2 * HOUR)}`,
    });
    expect(await types(h.p, id)).toContain('run.waiting');
    const event = (await h.p.events.read({ topics: [`run:${id}`] })).find(
      (e) => e.type === 'run.waiting',
    )!;
    expect(event.data).toMatchObject({ status: 'waiting', until: at(2 * HOUR), count: 0 });
    const audit = (await h.p.store.audit.list()).items.find((a) => a.action === 'run.sleep');
    expect(audit).toMatchObject({ actor: { id: 'u_priya' }, subject: { id } });
  });

  it('refuses a time that is past, too far, or not a time', async () => {
    const { h, id } = await running();
    for (const until of [at(-MIN), at(0), at(31 * DAY), 'tomorrow-ish'])
      await expect(h.engine.runs.sleep(id, { until }, priya)).rejects.toMatchObject({
        code: 'invalid_option',
      });
    // Thirty days exactly is allowed.
    await h.engine.runs.sleep(id, { until: at(30 * DAY) }, priya);
    expect((await pending(h, `run:${id}`)).length).toBe(1);
  });

  it('only a running run can sleep', async () => {
    const h = setup();
    const planning = await h.engine.runs.create({ packId: 'pack_demo', input: {} }, priya);
    await expect(
      h.engine.runs.sleep(planning.id, { until: at(HOUR) }, priya),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    expect(await pending(h, `run:${planning.id}`)).toHaveLength(0);

    const { h: h2, id } = await running();
    await h2.engine.runs.pause(id, priya);
    await expect(h2.engine.runs.sleep(id, { until: at(HOUR) }, priya)).rejects.toBeInstanceOf(
      DomainError,
    );
  });

  it('a second sleep replaces the wake-up of the first', async () => {
    const { h, id } = await running();
    await h.engine.runs.sleep(id, { until: at(HOUR) }, priya);
    await h.engine.runs.wake(id, priya, { reason: 'test' });
    await h.engine.runs.sleep(id, { until: at(5 * HOUR) }, priya);
    const jobs = await pending(h, `run:${id}`, 'run.wake');
    expect(jobs.map((j) => j.dueAt)).toEqual([at(5 * HOUR)]);
  });

  it('stops a run sleeping for ever: a cap on wake-ups per run', async () => {
    const { h, id } = await running({ maxWakes: 2 });
    for (let i = 0; i < 2; i++) {
      await h.engine.runs.sleep(id, { until: at((i + 1) * HOUR) }, priya);
      await h.engine.runs.wake(id, priya);
    }
    expect((await get(h, id)).value.wakes).toBe(2);
    await expect(h.engine.runs.sleep(id, { until: at(9 * HOUR) }, priya)).rejects.toMatchObject({
      code: 'wake_cap_reached',
    });
    expect((await get(h, id)).value.run.status).toBe('running');
  });

  it('allows 50 wake-ups by default', async () => {
    const { h, id } = await running();
    const cur = await get(h, id);
    await h.p.store.runs.put({ ...cur.value, wakes: 49 }, cur.version);
    await h.engine.runs.sleep(id, { until: at(HOUR) }, priya);
    await h.engine.runs.wake(id);
    await expect(h.engine.runs.sleep(id, { until: at(2 * HOUR) }, priya)).rejects.toMatchObject({
      code: 'wake_cap_reached',
    });
  });
});

describe('wake', () => {
  it('the wake-up job brings the run back, counts it, and tells what happened', async () => {
    const { h, id } = await running();
    await h.engine.runs.sleep(id, { until: at(2 * HOUR), note: 'look again' }, priya);
    h.p.clock.advance(2 * HOUR);

    const handled = await tick(h);
    expect(handled.map((j) => j.kind)).toEqual(['run.wake']);

    const rec = (await get(h, id)).value;
    expect(rec.run.status).toBe('running');
    expect(rec.run.wake).toBeUndefined();
    expect(rec.wakes).toBe(1);
    const woken = (await h.p.events.read({ topics: [`run:${id}`] })).find(
      (e) => e.type === 'run.woken',
    )!;
    expect(woken.data).toMatchObject({
      status: 'running',
      note: 'look again',
      sleptMs: 2 * HOUR,
      reason: 'timer',
    });
    expect(await auditActions(h)).toContain('run.wake');
    expect(await pending(h, `run:${id}`, 'run.wake')).toHaveLength(0);

    // The next sleep knows how many wake-ups came before it.
    const again = await h.engine.runs.sleep(id, { until: at(5 * HOUR) }, priya);
    expect(again.wake?.count).toBe(1);
  });

  it('a late or repeated wake-up changes nothing', async () => {
    const { h, id } = await running();
    await h.engine.runs.sleep(id, { until: at(HOUR) }, priya);
    h.p.clock.advance(HOUR);
    const [job] = await h.p.store.jobs.claimDue(h.p.clock.now(), 5, 1000);
    const handler = h.engine.jobHandlers()['run.wake']!;
    await handler(job!);
    const version = (await get(h, id)).version;
    await handler(job!);

    expect((await get(h, id)).version).toBe(version);
    expect((await types(h.p, id)).filter((t) => t === 'run.woken')).toHaveLength(1);
    expect((await get(h, id)).value.wakes).toBe(1);
  });

  it('is a no-op for a run that is not waiting, whatever its state', async () => {
    const { h, id } = await running();
    const before = (await get(h, id)).version;
    const out = await h.engine.runs.wake(id, priya);
    expect(out.status).toBe('running');
    expect((await get(h, id)).version).toBe(before);
    expect(await types(h.p, id)).not.toContain('run.woken');

    await h.engine.runs.stop(id, priya);
    expect((await h.engine.runs.wake(id, priya)).status).toBe('stopped');
    await expect(h.engine.runs.wake('run_nope', priya)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('a wake-up job left over from a sleep that was cut short does not end the next sleep early', async () => {
    const { h, id } = await running();
    await h.engine.runs.sleep(id, { until: at(HOUR) }, priya);
    h.p.clock.advance(HOUR);
    const [old] = await h.p.store.jobs.claimDue(h.p.clock.now(), 5, 1000);
    // Meanwhile a person resumed it and it went to sleep again, for longer.
    await h.engine.runs.resume(id, arjun);
    await h.engine.runs.sleep(id, { until: at(4 * HOUR) }, priya);

    await h.engine.jobHandlers()['run.wake']!(old!);
    expect((await get(h, id)).value.run.status).toBe('waiting');
  });

  it('a person resuming a sleeping run is an early wake: same bookkeeping, no job left', async () => {
    const { h, id } = await running();
    await h.engine.runs.sleep(id, { until: at(6 * HOUR), note: 'n' }, priya);
    h.p.clock.advance(HOUR);

    const run = await h.engine.runs.resume(id, arjun);
    expect(run.status).toBe('running');
    expect(run.wake).toBeUndefined();
    expect((await get(h, id)).value.wakes).toBe(1);
    const woken = (await h.p.events.read({ topics: [`run:${id}`] })).find(
      (e) => e.type === 'run.woken',
    )!;
    expect(woken.data).toMatchObject({ reason: 'resumed by a person', note: 'n', sleptMs: HOUR });
    expect(await pending(h, `run:${id}`, 'run.wake')).toHaveLength(0);
    const audit = (await h.p.store.audit.list()).items.find((a) => a.action === 'run.resume');
    expect(audit).toMatchObject({ actor: { id: 'u_arjun' } });
  });

  it('a sleeping run that is paused and resumed does not keep a stale wake-up', async () => {
    const { h, id } = await running();
    await h.engine.runs.sleep(id, { until: at(6 * HOUR) }, priya);
    await h.engine.runs.pause(id, priya);
    const run = await h.engine.runs.resume(id, priya);
    expect(run.status).toBe('running');
    expect(run.wake).toBeUndefined();
    expect(await pending(h, `run:${id}`, 'run.wake')).toHaveLength(0);
  });
});

describe('a run that ends takes its timers with it', () => {
  it('stop cancels the wake-up', async () => {
    const { h, id } = await running();
    await h.engine.runs.sleep(id, { until: at(HOUR) }, priya);
    await h.engine.runs.stop(id, priya);
    expect(await pending(h, `run:${id}`)).toHaveLength(0);
    const jobs = (await h.p.store.jobs.list({ owner: `run:${id}` })).items;
    expect(jobs.map((j) => j.status)).toEqual(['canceled']);
  });

  it('fail cancels every job of the run, not only wake-ups', async () => {
    const { h, id } = await running();
    await h.p.store.jobs.enqueue({
      kind: 'memory.curate',
      dueAt: at(HOUR),
      payload: { runId: id },
      owner: `run:${id}`,
    });
    await h.engine.runs.sleep(id, { until: at(HOUR) }, priya);
    await h.engine.runs.fail(id, 'broken', priya);
    expect(await pending(h, `run:${id}`)).toHaveLength(0);
  });

  it('a run stopped by answering its budget decision loses its jobs too', async () => {
    const { h, id } = await running();
    await h.p.store.jobs.enqueue({
      kind: 'memory.curate',
      dueAt: at(HOUR),
      payload: {},
      owner: `run:${id}`,
    });
    await h.engine.budget.record({ runId: id, cost: { amount: 1000, currency: 'USD' } });
    // The default cap pauses for a decision rather than stopping; reject it to end the run.
    const decisions = (await h.p.store.decisions.list({ runId: id, status: ['pending'] })).items;
    expect(decisions.length).toBeGreaterThan(0);
    expect(await pending(h, `run:${id}`)).toHaveLength(1);

    const stopper = decisions[0]!.value.decision.options.find((o) => o.id === 'stop');
    expect(stopper).toBeDefined();
    await h.engine.decisions.resolve(decisions[0]!.value.decision.id, { optionId: 'stop' }, priya);
    expect((await get(h, id)).value.run.status).toBe('stopped');
    expect(await pending(h, `run:${id}`)).toHaveLength(0);
  });
});

describe('a decision with a deadline', () => {
  const ask = async (
    h: Awaited<ReturnType<typeof running>>['h'],
    id: string | undefined,
    deadline: string,
    extra = {},
  ) =>
    h.engine.decisions.request({
      decision: {
        id: h.p.ids.next('dec'),
        kind: 'input',
        ...(id ? { runId: id } : {}),
        title: 'Which one?',
        question: 'q',
        options: [{ id: 'a', label: 'A' }],
        deadline,
        createdAt: h.p.clock.now().toISOString(),
        links: {},
        ...extra,
      } as never,
    });

  it('enqueues a job due at the deadline, owned by the run, and the job expires it', async () => {
    const { h, id } = await running();
    const d = await ask(h, id, at(HOUR));
    const jobs = await pending(h, `run:${id}`, 'decision.expire');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ dueAt: at(HOUR), payload: { decisionId: d.id } });

    expect(await tick(h)).toHaveLength(0); // not due yet
    h.p.clock.advance(HOUR);
    await tick(h);

    expect((await h.p.store.decisions.get(d.id))!.value.decision.status).toBe('expired');
    expect(await types(h.p, id)).toContain('decision.expired');
    expect((await get(h, id)).value.run.status).toBe('blocked');
  });

  it('leaves a decision that was answered in the meantime alone, and is safe to repeat', async () => {
    const { h, id } = await running();
    const d = await ask(h, id, at(HOUR));
    await h.engine.decisions.resolve(d.id, { optionId: 'a', input: 'x' }, priya);
    h.p.clock.advance(HOUR);
    const [job] = await h.p.store.jobs.claimDue(h.p.clock.now(), 5, 1000);
    const handler = h.engine.jobHandlers()['decision.expire']!;
    await handler(job!);
    await handler(job!);
    expect((await h.p.store.decisions.get(d.id))!.value.decision.status).toBe('resolved');
    expect(await types(h.p, id)).not.toContain('decision.expired');
  });

  it('asks the loop to try again if it runs before the deadline', async () => {
    const { h, id } = await running();
    const d = await ask(h, id, at(HOUR));
    const job = (await pending(h, `run:${id}`, 'decision.expire'))[0]!;
    await expect(h.engine.jobHandlers()['decision.expire']!(job)).rejects.toMatchObject({
      name: 'RetryLater',
      at: new Date(at(HOUR)),
    });
    expect((await h.p.store.decisions.get(d.id))!.value.decision.status).toBe('pending');
  });

  it('honours onTimeout, and an unknown decision is ignored', async () => {
    const { h, id } = await running();
    const d = await ask(h, id, at(HOUR), { onTimeout: 'auto_reject' });
    h.p.clock.advance(HOUR);
    await tick(h);
    // `input` options have no halt effect, so it expires like the sweep would.
    expect((await h.p.store.decisions.get(d.id))!.value.decision.status).toBe('expired');
    const handler = h.engine.jobHandlers()['decision.expire']!;
    await expect(
      handler({
        id: 'job_x',
        kind: 'decision.expire',
        dueAt: at(0),
        payload: { decisionId: 'dec_nope' },
        status: 'claimed',
        attempts: 1,
        createdAt: at(0),
      }),
    ).resolves.toBeUndefined();
  });

  it('a decision without a run still gets its job, and the sweep still works without the job', async () => {
    const { h } = await running();
    const free = await ask(h, undefined, at(HOUR));
    const jobs = (await h.p.store.jobs.list({ kind: 'decision.expire' })).items;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.owner).toBeUndefined();

    // Cancel the job: the periodic sweep is still there as a backstop.
    await h.p.store.jobs.cancel(jobs[0]!.id);
    h.p.clock.advance(HOUR);
    expect(await h.engine.decisions.sweepExpired()).toEqual([free.id]);
  });

  it('a decision with no deadline makes no job', async () => {
    const { h, id } = await running();
    await h.engine.decisions.request({
      decision: {
        id: h.p.ids.next('dec'),
        kind: 'input',
        runId: id,
        title: 't',
        question: 'q',
        options: [{ id: 'a', label: 'A' }],
        createdAt: h.p.clock.now().toISOString(),
        links: {},
      } as never,
    });
    expect((await h.p.store.jobs.list({ kind: 'decision.expire' })).items).toHaveLength(0);
  });
});

describe('the handlers the server hands to the timer loop', () => {
  it('names the job kinds', () => {
    const { engine } = setup();
    expect(Object.keys(engine.jobHandlers()).sort()).toEqual([
      'decision.expire',
      'run.hibernate',
      'run.wake',
      'schedule.fire',
      'schedule.fire.retry',
    ]);
  });
});
