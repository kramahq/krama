import type { RunnerState } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { RunnerRegistry } from '../../src/index.js';
import { ManualRunnerClock } from '../../src/testing/index.js';
import {
  HOUR,
  MIN,
  create,
  eventTypes,
  pending,
  priya,
  setup,
  stored,
  tick,
} from './trigger-helpers.js';

const RUNNER = 'rnr_laptop';
const target = { type: 'runner' as const, runnerId: RUNNER };
const SYSTEM = { type: 'system' as const, id: 'engine', name: 'Engine' };

function rig() {
  const h = setup();
  const registry = new RunnerRegistry({ clock: new ManualRunnerClock(undefined, h.p.clock) });
  h.p.runners = registry;
  const report = (
    signal: 'link_up' | 'link_down',
    o: { unattended?: boolean; state?: RunnerState } = {},
  ) =>
    registry.report({
      runnerId: RUNNER,
      orgId: h.engine.orgId,
      signal,
      kind: 'client',
      unattended: o.unattended ?? true,
    });
  const notified = () => h.p.notifier.sent.map((e) => e.type);
  /** The wait is looked at again every half minute; this moves the clock and works through what is due. */
  const later = async (ms: number) => {
    h.p.clock.advance(ms);
    await tick(h);
  };
  return { h, registry, report, notified, later };
}

describe('a schedule that targets a laptop', () => {
  it('runs on it when it is connected and accepts unattended runs, and records where', async () => {
    const t = rig();
    t.report('link_up');
    const s = await create(t.h, { target });
    const out = await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    expect(out.outcome).toBe('started');
    if (out.outcome !== 'started') return;
    expect(out.run.target).toEqual(target);
    expect(out.run.trigger.type).toBe('schedule');
  });

  it('holds the fire while the laptop is offline, tells its owner once, and starts it when it is back', async () => {
    const t = rig();
    const s = await create(t.h, { target });
    const out = await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    expect(out).toMatchObject({ outcome: 'waiting', reason: 'offline' });
    // Nothing started, and the schedule says what it waits for.
    expect((await t.h.p.store.runs.list({})).items).toHaveLength(0);
    const held = (await stored(t.h, s.id)).waiting!;
    expect(held).toMatchObject({ reason: 'offline' });
    expect(Date.parse(held.until) - Date.parse(held.since)).toBe(4 * HOUR);
    expect(t.notified()).toEqual(['schedule.waiting']);

    // Looked at again every half minute; the owner is not told again.
    await t.later(30_000);
    await t.later(30_000);
    expect(t.notified()).toEqual(['schedule.waiting']);
    expect((await t.h.p.store.runs.list({})).items).toHaveLength(0);
    expect(await pending(t.h, `schedule:${s.id}`, 'schedule.fire.retry')).toHaveLength(1);

    t.report('link_up');
    await t.later(30_000);
    const runs = (await t.h.p.store.runs.list({})).items;
    expect(runs).toHaveLength(1);
    expect(runs[0]!.value.run).toMatchObject({
      target,
      trigger: { type: 'schedule', scheduleId: s.id },
    });
    expect((await stored(t.h, s.id)).waiting).toBeUndefined();
    expect((await stored(t.h, s.id)).lastRun?.runId).toBe(runs[0]!.value.run.id);
    // It is started once, however often it was looked at.
    await t.later(MIN);
    expect((await t.h.p.store.runs.list({})).items).toHaveLength(1);
  });

  it('gives up when the wait is over: the fire is skipped and the owner is told', async () => {
    const t = rig();
    const s = await create(t.h, { target, offline: { policy: 'wait', waitMinutes: 2 } });
    await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    await t.later(MIN);
    await t.later(MIN);
    await t.later(MIN);
    expect((await t.h.p.store.runs.list({})).items).toHaveLength(0);
    expect((await stored(t.h, s.id)).waiting).toBeUndefined();
    expect(await eventTypes(t.h)).toContain('schedule.skipped');
    expect(t.notified()).toEqual(['schedule.waiting', 'schedule.skipped']);
    expect(await pending(t.h, `schedule:${s.id}`, 'schedule.fire.retry')).toHaveLength(0);
  });

  it('waits for a laptop that is on but does not accept unattended runs, and says so', async () => {
    const t = rig();
    t.report('link_up', { unattended: false });
    const s = await create(t.h, { target });
    const out = await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    expect(out).toMatchObject({ outcome: 'waiting', reason: 'not_accepting' });
    // The owner turns it on; the runner tells the control plane; the next look starts the run.
    t.registry.setUnattended(RUNNER, true);
    await t.later(30_000);
    expect((await t.h.p.store.runs.list({})).items).toHaveLength(1);
  });

  it('skips at once under the skip policy, records it, and keeps the schedule going', async () => {
    const t = rig();
    const s = await create(t.h, { target, offline: { policy: 'skip' } });
    const out = await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    expect(out).toEqual({ outcome: 'skipped', reason: 'offline' });
    expect(t.notified()).toEqual(['schedule.skipped']);
    expect((await stored(t.h, s.id)).status).toBe('active');
    expect((await t.h.p.store.audit.list()).items.map((a) => a.action)).toContain(
      'schedule.skipped',
    );
  });

  it('does not tell anyone about a skipped overlap, which is ordinary', async () => {
    const t = rig();
    t.report('link_up');
    const s = await create(t.h);
    await t.h.engine.schedules.fire(s.id, { at: new Date(Date.now() - 1000) }, SYSTEM);
    expect(await t.h.engine.schedules.fire(s.id, {}, SYSTEM)).toMatchObject({
      outcome: 'skipped',
      reason: 'overlap',
    });
    expect(t.notified()).not.toContain('schedule.skipped');
  });

  it('falls back to a hosted sandbox when the schedule says so and hosted is allowed', async () => {
    const t = rig();
    t.h.p.hostedFallback = async () => ({ ok: true });
    const s = await create(t.h, { target, offline: { policy: 'hosted' } });
    const out = await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    expect(out.outcome).toBe('started');
    if (out.outcome !== 'started') return;
    expect(out.run.target).toEqual({ type: 'hosted' });
    expect(t.notified()).toEqual(['schedule.hosted_fallback']);
  });

  it('never falls back to hosted when the agents would need a subscription login: it waits instead', async () => {
    const t = rig();
    t.h.p.hostedFallback = async () => ({
      ok: false,
      message: 'Reviewer needs an API key to run hosted.',
    });
    const s = await create(t.h, { target, offline: { policy: 'hosted' } });
    const out = await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    expect(out).toMatchObject({ outcome: 'waiting' });
    expect((await stored(t.h, s.id)).waiting?.message).toMatch(
      /cannot run hosted: Reviewer needs an API key/,
    );
    expect((await t.h.p.store.runs.list({})).items).toHaveLength(0);
  });

  it('does not fall back to hosted on an installation with no hosted runs', async () => {
    const t = rig();
    const s = await create(t.h, { target, offline: { policy: 'hosted' } });
    expect(await t.h.engine.schedules.fire(s.id, {}, SYSTEM)).toMatchObject({ outcome: 'waiting' });
  });

  it('forgets a held fire when the schedule is paused', async () => {
    const t = rig();
    const s = await create(t.h, { target });
    await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    await t.h.engine.schedules.pause(s.id, priya);
    expect((await stored(t.h, s.id)).waiting).toBeUndefined();
    t.report('link_up');
    await t.later(MIN);
    expect((await t.h.p.store.runs.list({})).items).toHaveLength(0);
  });

  it('a newer fire replaces an older held one, which is recorded as missed', async () => {
    const t = rig();
    const s = await create(t.h, { target });
    await t.h.engine.schedules.fire(s.id, { at: new Date('2026-10-03T09:00:00.000Z') }, SYSTEM);
    t.h.p.clock.advance(HOUR);
    await t.h.engine.schedules.fire(s.id, { at: new Date('2026-10-03T10:00:00.000Z') }, SYSTEM);
    expect((await stored(t.h, s.id)).waiting?.fireAt).toBe('2026-10-03T10:00:00.000Z');
    expect(t.notified().filter((x) => x === 'schedule.waiting')).toHaveLength(2);
    expect(t.notified()).not.toContain('schedule.skipped');
  });
});

describe('telling the owner how an unattended run ended', () => {
  it('tells it for a run a schedule started, and not for one a person started', async () => {
    const t = rig();
    t.report('link_up');
    const s = await create(t.h, { target });
    const out = await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    if (out.outcome !== 'started') throw new Error('not started');
    const manual = await t.h.engine.runs.create(
      { packId: 'pack_demo', input: { text: 'x' }, budget: { max: 10 } },
      priya,
    );
    await t.h.engine.runs.stop(out.run.id, priya, 'enough');
    await t.h.engine.runs.stop(manual.id, priya, 'enough');
    const told = t.h.p.notifier.sent.filter((e) => e.type === 'run.unattended_outcome');
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      runId: out.run.id,
      data: { outcome: 'stopped', trigger: 'schedule', scheduleId: s.id },
    });
  });

  it('tells it when an agent of an unattended run needs approval nobody can give', async () => {
    const t = rig();
    t.report('link_up');
    const s = await create(t.h, { target });
    const out = await t.h.engine.schedules.fire(s.id, {}, SYSTEM);
    if (out.outcome !== 'started') throw new Error('not started');
    await t.h.engine.runs.noteUnattendedApproval(out.run.id, {
      name: 'Reviewer',
      machine: 'Ana’s laptop',
      code: '7KQ-2PD',
      message: 'Reviewer needs your approval on Ana’s laptop.',
    });
    expect(t.notified()).toContain('run.approval_needed_unattended');
  });
});
