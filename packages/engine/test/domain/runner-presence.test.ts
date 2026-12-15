import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RUNNER_GRACE,
  RunnerRegistry,
  awayChoices,
  awayOptions,
  decideLease,
  graceFor,
  nextRunnerState,
  normalizeRunnerGrace,
} from '../../src/index.js';
import { ManualRunnerClock } from '../../src/testing/index.js';

describe('runner states', () => {
  it('moves by what happened to the connection', () => {
    expect(nextRunnerState(undefined, 'link_up')).toBe('connected');
    expect(nextRunnerState('connected', 'link_down')).toBe('disconnected');
    expect(nextRunnerState('disconnected', 'link_up')).toBe('connected');
    expect(nextRunnerState('disconnected', 'session_reset')).toBe('reset');
    expect(nextRunnerState('connected', 'session_reset')).toBe('reset');
    expect(nextRunnerState('reset', 'link_down')).toBe('disconnected');
  });

  it('tells listeners, and a second drop does not restart the clock of the grace period', async () => {
    const clock = new ManualRunnerClock();
    const reg = new RunnerRegistry({ clock });
    const seen: string[] = [];
    reg.subscribe((s, prev) => seen.push(`${prev ?? '-'}>${s.state}`));
    reg.report({ runnerId: 'r1', orgId: 'org_local', signal: 'link_up' });
    await clock.advance(1000);
    const down = reg.report({ runnerId: 'r1', orgId: 'org_local', signal: 'link_down' });
    await clock.advance(5000);
    const again = reg.report({ runnerId: 'r1', orgId: 'org_local', signal: 'link_down' });
    expect(again.since).toBe(down.since);
    expect(down.graceEndsAt).toBe(down.since + DEFAULT_RUNNER_GRACE.graceMs);
    reg.report({ runnerId: 'r1', orgId: 'org_local', signal: 'session_reset' });
    expect(seen).toEqual(['->connected', 'connected>disconnected', 'disconnected>reset']);
  });
});

describe('the grace period', () => {
  it('is 15 minutes by default, longer for a runner that takes unattended runs', () => {
    const p = normalizeRunnerGrace();
    expect(p.graceMs).toBe(15 * 60_000);
    expect(graceFor(p, {})).toBe(15 * 60_000);
    expect(graceFor(p, { unattended: true })).toBe(p.unattendedGraceMs);
    expect(p.unattendedGraceMs).toBeGreaterThan(p.graceMs);
  });

  it('is per organisation, and an unattended runner never waits less than an attended one', () => {
    const p = normalizeRunnerGrace({ graceMs: 3_600_000, unattendedGraceMs: 60_000 });
    expect(p.unattendedGraceMs).toBe(3_600_000);
    expect(normalizeRunnerGrace({ graceMs: -5 }).graceMs).toBe(0);
    expect(normalizeRunnerGrace({ graceMs: Number.NaN }).graceMs).toBe(
      DEFAULT_RUNNER_GRACE.graceMs,
    );
    expect(normalizeRunnerGrace({ graceMs: 1e15 }).graceMs).toBe(7 * 24 * 3_600_000);

    const reg = new RunnerRegistry({
      policy: (org) => (org === 'org_slow' ? { graceMs: 60 * 60_000 } : undefined),
    });
    const a = reg.report({ runnerId: 'a', orgId: 'org_slow', signal: 'link_down' });
    const b = reg.report({ runnerId: 'b', orgId: 'org_local', signal: 'link_down' });
    const c = reg.report({
      runnerId: 'c',
      orgId: 'org_local',
      signal: 'link_down',
      unattended: true,
    });
    expect([a.graceMs, b.graceMs]).toEqual([3_600_000, 900_000]);
    expect(c.graceMs).toBe(DEFAULT_RUNNER_GRACE.unattendedGraceMs);
  });
});

describe('lease answers', () => {
  const base = {
    runId: 'run_1',
    runnerId: 'r1',
    orgId: 'org_local',
    placement: { runnerId: 'r1', orgId: 'org_local' },
    released: false,
    graceMs: 900_000,
  };

  it('holds a run for the runner it was placed on, for as long as the grace period', () => {
    expect(decideLease(base)).toEqual({ state: 'held', ttlMs: 900_000 });
  });

  it('releases only when the run is somewhere else, unknown, or the engine let it go', () => {
    expect(decideLease({ ...base, placement: { runnerId: 'r2', orgId: 'org_local' } })).toEqual({
      state: 'released',
      reason: 'not_owner',
    });
    expect(
      decideLease({ ...base, placement: { runnerId: 'r1', orgId: 'org_other' } }),
    ).toMatchObject({
      reason: 'not_owner',
    });
    expect(decideLease({ ...base, placement: undefined })).toMatchObject({ reason: 'not_owner' });
    expect(decideLease({ ...base, released: true })).toEqual({
      state: 'released',
      reason: 'run_released',
    });
  });
});

describe('what a person can do about a paused run', () => {
  it('can resume only when the runner is back, and move only if the organisation allows it and it exists', () => {
    expect(awayOptions({ allowMove: false }, 'disconnected').resume.available).toBe(false);
    expect(awayOptions({ allowMove: false }, 'connected').resume.available).toBe(true);
    expect(awayOptions({ allowMove: false }, 'reset').resume.available).toBe(true);
    expect(awayChoices(awayOptions({ allowMove: true }, 'connected'))).toEqual(['resume']);
    expect(awayOptions({ allowMove: true }, 'connected').move).toEqual({
      allowed: true,
      built: false,
    });
  });
});
