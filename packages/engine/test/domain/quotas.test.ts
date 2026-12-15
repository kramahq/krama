import { ORG_LOCAL } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import {
  UNLIMITED,
  admitRun,
  dayOf,
  effectiveLimits,
  freeSlots,
  monthOf,
  runnerRefusal,
  storageRefusal,
  type RunAdmissionInput,
} from '../../src/index.js';

const base = (over: Partial<RunAdmissionInput> = {}): RunAdmissionInput => ({
  limits: UNLIMITED,
  runsToday: 0,
  openRuns: 0,
  queuedRuns: 0,
  storageBytes: 0,
  sandboxMs: 0,
  ...over,
});

describe('quota rules', () => {
  it('start a run when nothing is limited', () => {
    expect(admitRun(base({ openRuns: 1000, runsToday: 1e6 }))).toEqual({ action: 'start' });
  });

  it('queue a run at the concurrent limit, behind the ones already waiting, and say so in plain words', () => {
    const limits = { ...UNLIMITED, concurrentRuns: 5 };
    expect(admitRun(base({ limits, openRuns: 4 }))).toEqual({ action: 'start' });
    const full = admitRun(base({ limits, openRuns: 5, queuedRuns: 2 }));
    expect(full).toMatchObject({ action: 'queue', limit: 5, position: 3 });
    expect((full as { message: string }).message).toBe(
      'Your organisation is at its limit of 5 active runs; this one starts when one finishes.',
    );
    // A slot just opened but runs are waiting for it: the new run does not jump the queue.
    expect(admitRun(base({ limits, openRuns: 3, queuedRuns: 1 }))).toMatchObject({
      action: 'queue',
      position: 2,
    });
  });

  it('refuse over the hard limits, naming which one, before it would queue', () => {
    const limits = { ...UNLIMITED, concurrentRuns: 1, runsPerDay: 10, storageBytes: 1000 };
    const day = admitRun(base({ limits, runsToday: 10, openRuns: 1 }));
    expect(day).toMatchObject({ action: 'refuse', refusal: { quota: 'runsPerDay', limit: 10 } });
    const disk = admitRun(base({ limits, storageBytes: 1000, openRuns: 1 }));
    expect(disk).toMatchObject({ action: 'refuse', refusal: { quota: 'storageBytes' } });
    const sandbox = admitRun(
      base({ limits: { ...UNLIMITED, sandboxMinutesPerMonth: 60 }, sandboxMs: 61 * 60_000 }),
    );
    expect(sandbox).toMatchObject({
      action: 'refuse',
      refusal: { quota: 'sandboxMinutesPerMonth' },
    });
  });

  it('check storage against what is about to be added', () => {
    const limits = { ...UNLIMITED, storageBytes: 1000 };
    expect(storageRefusal(limits, 900, 100)).toBeUndefined();
    expect(storageRefusal(limits, 900, 101)?.quota).toBe('storageBytes');
    expect(storageRefusal(limits, 1000, 0)?.quota).toBe('storageBytes');
    expect(storageRefusal(UNLIMITED, 1e12, 1e12)).toBeUndefined();
  });

  it('check the runner limit against the others already connected', () => {
    const limits = { ...UNLIMITED, runners: 2 };
    expect(runnerRefusal(limits, 1)).toBeUndefined();
    expect(runnerRefusal(limits, 2)?.message).toContain('limit of 2 connected runners');
    expect(runnerRefusal(UNLIMITED, 99)).toBeUndefined();
  });

  it('work out the limits that apply: own value, else the default, else none; local takes no default', () => {
    const defaults = { concurrentRuns: 3, runners: 2 };
    expect(effectiveLimits('org_acme', defaults, { concurrentRuns: 10, runners: null })).toEqual({
      ...UNLIMITED,
      concurrentRuns: 10,
      runners: null,
    });
    expect(effectiveLimits('org_acme', defaults, undefined)).toEqual({
      ...UNLIMITED,
      concurrentRuns: 3,
      runners: 2,
    });
    expect(effectiveLimits(ORG_LOCAL, defaults, undefined)).toEqual(UNLIMITED);
    expect(effectiveLimits(ORG_LOCAL, defaults, { runners: 1 }).runners).toBe(1);
  });

  it('count free slots, and periods in UTC', () => {
    expect(freeSlots({ ...UNLIMITED, concurrentRuns: 3 }, 1)).toBe(2);
    expect(freeSlots({ ...UNLIMITED, concurrentRuns: 3 }, 5)).toBe(0);
    expect(freeSlots(UNLIMITED, 5)).toBe(Number.POSITIVE_INFINITY);
    const at = new Date('2026-12-31T23:59:59.000Z');
    expect([dayOf(at), monthOf(at)]).toEqual(['2026-12-31', '2026-12']);
  });
});
