import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HIBERNATION,
  HIBERNATABLE_STATUSES,
  canTransitionHibernation,
  decideHibernation,
  normalizeHibernation,
  recoveryStep,
  transitionHibernation,
  type HibernationFacts,
  type HibernationState,
  type HibernationTrigger,
} from '../../src/index.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-16T09:00:00.000Z');
const policy = normalizeHibernation({ afterMs: 30 * MIN });

/** A run that has waited an hour for a person, in a sandbox that can go, with nothing in flight. */
const facts = (over: Partial<HibernationFacts> = {}): HibernationFacts => ({
  now: T0 + 60 * MIN,
  run: { status: 'awaiting_decision', waitingSince: T0 },
  sandbox: { releasable: true, connected: true, snapshots: true },
  turnInFlight: false,
  steps: [{ status: 'completed', delivery: 'sent', agentAlive: true }],
  agents: [{ id: 'agt_1', restorable: true }],
  ...over,
});
const run = (over: Partial<HibernationFacts['run']>): Pick<HibernationFacts, 'run'> => ({
  run: { status: 'awaiting_decision', waitingSince: T0, ...over },
});

describe('the policy', () => {
  it('defaults to on, thirty minutes, and keeping the sandbox of a backend that cannot resume', () => {
    expect(normalizeHibernation()).toEqual(DEFAULT_HIBERNATION);
    expect(DEFAULT_HIBERNATION).toMatchObject({
      enabled: true,
      afterMs: 30 * MIN,
      nonResumable: 'keep',
    });
  });

  it('keeps the wait between a minute and thirty days, and retries after the same wait unless told', () => {
    expect(normalizeHibernation({ afterMs: 5 }).afterMs).toBe(MIN);
    expect(normalizeHibernation({ afterMs: Number.NaN }).afterMs).toBe(30 * MIN);
    expect(normalizeHibernation({ afterMs: 1e15 }).afterMs).toBe(30 * 24 * 60 * MIN);
    expect(normalizeHibernation({ afterMs: 10 * MIN }).retryAfterMs).toBe(10 * MIN);
    expect(normalizeHibernation({ nonResumable: 'nonsense' as never }).nonResumable).toBe('keep');
  });
});

describe('whether a run is hibernated now', () => {
  it('hibernates a run that has waited long enough with nothing in flight, every agent resuming', () => {
    expect(decideHibernation(facts(), policy)).toEqual({
      action: 'hibernate',
      mode: 'resume',
      agents: [{ id: 'agt_1', session: 'resume' }],
    });
  });

  it('covers a decision, a sleep, a pause and a block, and nothing else', () => {
    expect([...HIBERNATABLE_STATUSES].sort()).toEqual(
      ['awaiting_decision', 'blocked', 'paused', 'waiting'].sort(),
    );
    for (const status of HIBERNATABLE_STATUSES)
      expect(decideHibernation(facts(run({ status })), policy).action).toBe('hibernate');
    for (const status of ['queued', 'planning', 'running', 'interrupted', 'completed'] as const)
      expect(decideHibernation(facts(run({ status })), policy)).toEqual({
        action: 'keep',
        reason: 'not_waiting',
      });
  });

  it('waits until the threshold has passed, and says when to look again', () => {
    expect(decideHibernation(facts({ now: T0 + 10 * MIN }), policy)).toEqual({
      action: 'wait',
      reason: 'not_yet',
      at: T0 + 30 * MIN,
    });
    expect(decideHibernation(facts({ now: T0 + 30 * MIN }), policy).action).toBe('hibernate');
  });

  it('does nothing when the organisation turned it off, or the run is already hibernated', () => {
    expect(decideHibernation(facts(), { ...policy, enabled: false })).toEqual({
      action: 'keep',
      reason: 'disabled',
    });
    expect(decideHibernation(facts(run({ hibernation: 'hibernated' })), policy)).toEqual({
      action: 'keep',
      reason: 'already_hibernated',
    });
  });

  it('keeps a run with no sandbox, one that frees nothing, and one whose runner cannot save a run', () => {
    const bare = facts();
    delete bare.sandbox;
    expect(decideHibernation(bare, policy)).toEqual({ action: 'keep', reason: 'no_sandbox' });
    const box = (o: Partial<NonNullable<HibernationFacts['sandbox']>>) =>
      facts({ sandbox: { releasable: true, connected: true, snapshots: true, ...o } });
    expect(decideHibernation(box({ releasable: false }), policy)).toEqual({
      action: 'keep',
      reason: 'sandbox_not_releasable',
    });
    expect(decideHibernation(box({ snapshots: false }), policy)).toEqual({
      action: 'keep',
      reason: 'runner_cannot_snapshot',
    });
    expect(decideHibernation(box({ connected: false }), policy)).toMatchObject({
      action: 'wait',
      reason: 'runner_away',
    });
  });

  it('never while the orchestrator is in a turn, or an agent waits for approval on its machine', () => {
    expect(decideHibernation(facts({ turnInFlight: true }), policy)).toMatchObject({
      action: 'wait',
      reason: 'turn_in_flight',
      at: T0 + 90 * MIN,
    });
    expect(decideHibernation(facts(run({ consentPending: true })), policy)).toMatchObject({
      action: 'wait',
      reason: 'consent_pending',
    });
  });

  it('never while a step is open, whatever it waits for', () => {
    for (const status of ['queued', 'working', 'waiting_on_runner', 'input_required'] as const)
      expect(
        decideHibernation(
          facts({ steps: [{ status, delivery: 'sent', agentAlive: true }] }),
          policy,
        ),
      ).toMatchObject({ action: 'wait', reason: 'step_in_flight' });
  });

  it('an open step whose task can be saved does not stand in the way', () => {
    const f = facts({
      steps: [{ status: 'input_required', delivery: 'sent', agentAlive: true, snapshotable: true }],
    });
    expect(decideHibernation(f, policy).action).toBe('hibernate');
  });

  it('never stops an agent that may be working on a message whose delivery is unknown (ADR-0030)', () => {
    const f = (agentAlive: boolean) =>
      facts({ steps: [{ status: 'failed', delivery: 'uncertain', agentAlive }] });
    expect(decideHibernation(f(true), policy)).toMatchObject({
      action: 'wait',
      reason: 'uncertain_step',
    });
    // Once that agent is gone there is nothing left to protect.
    expect(decideHibernation(f(false), policy).action).toBe('hibernate');
    // A finished step that never left (`pending`) protects nothing either.
    expect(
      decideHibernation(
        facts({ steps: [{ status: 'failed', delivery: 'pending', agentAlive: true }] }),
        policy,
      ).action,
    ).toBe('hibernate');
  });

  it('keeps the sandbox of a backend that cannot resume by default, and restarts it when the organisation says so', () => {
    const f = facts({
      agents: [
        { id: 'agt_1', restorable: true },
        { id: 'agt_2', restorable: false },
      ],
    });
    expect(decideHibernation(f, policy)).toEqual({
      action: 'keep',
      reason: 'backend_not_resumable',
    });
    expect(decideHibernation(f, { ...policy, nonResumable: 'restart' })).toEqual({
      action: 'hibernate',
      mode: 'restart',
      agents: [
        { id: 'agt_1', session: 'resume' },
        { id: 'agt_2', session: 'restart' },
      ],
    });
  });

  it('a run with no agent left is hibernated for its workspace alone', () => {
    expect(decideHibernation(facts({ agents: [] }), policy)).toEqual({
      action: 'hibernate',
      mode: 'resume',
      agents: [],
    });
  });

  it('does not hibernate a sleeper that wakes before it would have rested for the threshold', () => {
    const sleeper = (wakeIn: number) =>
      facts(run({ status: 'waiting', wakeAt: T0 + 60 * MIN + wakeIn }));
    expect(decideHibernation(sleeper(10 * MIN), policy)).toEqual({
      action: 'keep',
      reason: 'wakes_soon',
    });
    expect(decideHibernation(sleeper(6 * 60 * MIN), policy).action).toBe('hibernate');
  });

  it('tries again after an attempt that was given up, and stops after three in one wait', () => {
    const tried = (failures: number, agoMin: number) =>
      facts({ lastAttempt: { at: T0 + 60 * MIN - agoMin * MIN, failures } });
    expect(decideHibernation(tried(1, 5), policy)).toEqual({
      action: 'wait',
      reason: 'retry_later',
      at: T0 + 85 * MIN,
    });
    expect(decideHibernation(tried(1, 31), policy).action).toBe('hibernate');
    expect(decideHibernation(tried(3, 600), policy)).toEqual({
      action: 'keep',
      reason: 'attempts_exhausted',
    });
  });
});

describe('the states', () => {
  const STATES: HibernationState[] = ['active', 'hibernating', 'hibernated', 'restoring'];
  const TRIGGERS: HibernationTrigger[] = [
    'begin',
    'abort',
    'release',
    'restore',
    'restored',
    'discard',
  ];
  const allowed: Record<string, HibernationState> = {
    'active:begin': 'hibernating',
    'hibernating:abort': 'active',
    'hibernating:release': 'hibernated',
    'hibernating:discard': 'active',
    'hibernated:restore': 'restoring',
    'hibernated:discard': 'active',
    'restoring:restore': 'restoring',
    'restoring:restored': 'active',
    'restoring:discard': 'active',
  };

  it('moves hibernating, hibernated, restoring and back, and by no other way', () => {
    for (const from of STATES)
      for (const trigger of TRIGGERS) {
        const to = allowed[`${from}:${trigger}`];
        expect(canTransitionHibernation(from, trigger), `${from} ${trigger}`).toBe(
          to !== undefined,
        );
        if (to) expect(transitionHibernation(from, trigger)).toBe(to);
        else
          expect(() => transitionHibernation(from, trigger)).toThrowError(
            expect.objectContaining({ code: 'invalid_transition' }),
          );
      }
  });

  it('a saved run is never un-saved: the only way from hibernated is to restore it or to throw it away', () => {
    expect(canTransitionHibernation('hibernated', 'abort')).toBe(false);
    expect(canTransitionHibernation('restoring', 'abort')).toBe(false);
    expect(canTransitionHibernation('restoring', 'release')).toBe(false);
  });
});

describe('after a restart', () => {
  const at = (o: Partial<Parameters<typeof recoveryStep>[0]>) =>
    recoveryStep({ state: 'hibernating', stored: false, runOver: false, waiting: true, ...o });

  it('gives up a snapshot that was not finished, whatever was written of it', () => {
    expect(at({ phase: 'begun' })).toBe('abort');
    expect(at({ phase: 'quiesced' })).toBe('abort');
    expect(at({ phase: 'quiesced', stored: true })).toBe('abort');
    // On record as captured, but a part is missing from storage: not trusted.
    expect(at({ phase: 'captured', stored: false })).toBe('abort');
  });

  it('finishes a run whose every part is in storage and on record', () => {
    expect(at({ phase: 'captured', stored: true })).toBe('finish');
  });

  it('leaves a hibernated run alone while it waits, and puts it back once it carries on', () => {
    expect(at({ state: 'hibernated', stored: true })).toBe('none');
    expect(at({ state: 'hibernated', stored: true, waiting: false })).toBe('restore');
  });

  it('starts a restore again from the beginning', () => {
    expect(at({ state: 'restoring', stored: true })).toBe('restore');
    expect(at({ state: 'restoring', stored: true, waiting: false })).toBe('restore');
  });

  it('throws away what was saved of a run that is over, wherever it was', () => {
    for (const state of ['hibernating', 'hibernated', 'restoring'] as const)
      expect(at({ state, phase: 'captured', stored: true, runOver: true })).toBe('discard');
  });
});
