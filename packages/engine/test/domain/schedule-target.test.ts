import { describe, expect, it } from 'vitest';
import { decideOffline, targetReadiness, type OfflineInput } from '../../src/index.js';

const FIRE = new Date('2026-10-03T02:00:00.000Z');
const at = (min: number) => new Date(FIRE.getTime() + min * 60_000);
const laptop = { type: 'runner' as const, runnerId: 'rnr_laptop' };
const up = { state: 'connected' as const, unattended: true };

const input = (over: Partial<OfflineInput> = {}): OfflineInput => ({
  target: laptop,
  offline: undefined,
  runner: undefined,
  fireAt: FIRE,
  now: FIRE,
  ...over,
});

describe('is the machine a schedule targets ready to take its run', () => {
  it('needs nothing of a schedule that names no machine or a hosted sandbox', () => {
    expect(targetReadiness(undefined, undefined)).toEqual({ ready: true });
    expect(targetReadiness({ type: 'hosted' }, undefined)).toEqual({ ready: true });
  });

  it('needs the machine connected and willing to take runs nobody started', () => {
    expect(targetReadiness(laptop, up)).toEqual({ ready: true });
    expect(targetReadiness(laptop, { state: 'reset', unattended: true })).toEqual({ ready: true });
    expect(targetReadiness(laptop, undefined)).toEqual({ ready: false, reason: 'offline' });
    expect(targetReadiness(laptop, { state: 'disconnected', unattended: true })).toEqual({
      ready: false,
      reason: 'offline',
    });
    expect(targetReadiness(laptop, { state: 'connected', unattended: false })).toEqual({
      ready: false,
      reason: 'not_accepting',
    });
  });
});

describe('what a fire does when its machine cannot take it', () => {
  it('starts on the machine when it is ready, and anywhere when none is named', () => {
    expect(decideOffline(input({ runner: up }))).toEqual({ action: 'start', target: laptop });
    expect(decideOffline(input({ target: undefined }))).toEqual({ action: 'start' });
  });

  it('waits four hours by default, and says so in plain words', () => {
    const d = decideOffline(input());
    expect(d).toMatchObject({ action: 'wait', until: at(240), reason: 'offline' });
    expect(d.action === 'wait' && d.message).toMatch(/not online.*waiting for it/);
  });

  it('keeps counting from the fire time, not from each look, and gives up when the wait is over', () => {
    expect(decideOffline(input({ now: at(239) })).action).toBe('wait');
    expect(decideOffline(input({ now: at(240) }))).toMatchObject({
      action: 'skip',
      reason: 'wait_expired',
    });
  });

  it('takes the deadline the schedule names', () => {
    const offline = { policy: 'wait' as const, waitMinutes: 30 };
    expect(decideOffline(input({ offline }))).toMatchObject({ action: 'wait', until: at(30) });
    expect(decideOffline(input({ offline, now: at(31) })).action).toBe('skip');
  });

  it('says why a machine that is on will not take it', () => {
    const d = decideOffline(input({ runner: { state: 'connected', unattended: false } }));
    expect(d).toMatchObject({ action: 'wait', reason: 'not_accepting' });
    expect(d.action === 'wait' && d.message).toMatch(/not set to accept scheduled runs/);
  });

  it('skips at once under the skip policy', () => {
    expect(decideOffline(input({ offline: { policy: 'skip' } }))).toMatchObject({
      action: 'skip',
      reason: 'offline',
    });
    expect(
      decideOffline(
        input({
          offline: { policy: 'skip' },
          runner: { state: 'connected', unattended: false },
        }),
      ),
    ).toMatchObject({ action: 'skip', reason: 'not_accepting' });
  });

  it('falls back to a hosted sandbox only when it is allowed', () => {
    const offline = { policy: 'hosted' as const };
    expect(decideOffline(input({ offline, hosted: { ok: true } }))).toMatchObject({
      action: 'hosted',
      target: { type: 'hosted' },
      reason: 'offline',
    });
    const refused = decideOffline(
      input({
        offline,
        hosted: { ok: false, message: 'Reviewer needs an API key to run hosted.' },
      }),
    );
    // A refusal never loses the run: it waits for the machine and says why it could not go hosted.
    expect(refused).toMatchObject({ action: 'wait', until: at(240) });
    expect(refused.action === 'wait' && refused.message).toMatch(
      /cannot run hosted: Reviewer needs/,
    );
    expect(decideOffline(input({ offline })).action).toBe('wait');
  });

  it('does not fall back when the machine is ready', () => {
    expect(
      decideOffline(input({ offline: { policy: 'hosted' }, runner: up, hosted: { ok: true } })),
    ).toEqual({ action: 'start', target: laptop });
  });
});
