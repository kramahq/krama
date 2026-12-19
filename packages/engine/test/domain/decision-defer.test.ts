import { describe, expect, it } from 'vitest';
import {
  DomainError,
  deferDecision,
  isDeferred,
  openDecision,
  reassignDecision,
  type DecisionRecord,
} from '../../src/index.js';

const NOW = '2026-12-01T10:00:00.000Z';
const by = { type: 'user' as const, id: 'u_ana', name: 'Ana' };

const open = (extra: object = {}): DecisionRecord =>
  openDecision({
    decision: {
      id: 'dec_1',
      kind: 'approval',
      runId: 'run_1',
      title: 'Ship the notes',
      question: 'Ship it?',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
      createdAt: NOW,
      links: {},
      ...extra,
    },
  });

const fieldOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    if (e instanceof DomainError)
      return (e.details?.['errors'] as { field: string }[] | undefined)?.[0]?.field ?? e.code;
    throw e;
  }
  return undefined;
};

describe('deferring a decision', () => {
  it('snoozes it until a later time, keeping it pending', () => {
    const next = deferDecision(open(), '2026-12-02T09:00:00+01:00', by, NOW);
    expect(next.decision.status).toBe('pending');
    expect(next.decision.deferredUntil).toBe('2026-12-02T08:00:00.000Z');
    expect(next.decision.deferredBy).toEqual(by);
    expect(isDeferred(next.decision, NOW)).toBe(true);
    expect(isDeferred(next.decision, '2026-12-02T08:00:00.000Z')).toBe(false);
  });

  it('refuses a time in the past, too far ahead, or at or after the deadline', () => {
    expect(fieldOf(() => deferDecision(open(), '2026-12-01T09:59:59Z', by, NOW))).toBe('until');
    expect(fieldOf(() => deferDecision(open(), NOW, by, NOW))).toBe('until');
    expect(fieldOf(() => deferDecision(open(), '2027-01-05T10:00:00Z', by, NOW))).toBe('until');
    const due = open({ deadline: '2026-12-01T12:00:00.000Z' });
    expect(fieldOf(() => deferDecision(due, '2026-12-01T12:00:00Z', by, NOW))).toBe('until');
    expect(deferDecision(due, '2026-12-01T11:00:00Z', by, NOW).decision.deferredUntil).toBe(
      '2026-12-01T11:00:00.000Z',
    );
  });

  it('cannot snooze a decision that is no longer pending', () => {
    const rec = open();
    const done = { ...rec, decision: { ...rec.decision, status: 'resolved' as const } };
    expect(fieldOf(() => deferDecision(done, '2026-12-02T10:00:00Z', by, NOW))).toBe(
      'decision_resolved',
    );
  });

  it('a resolved decision is never counted as snoozed', () => {
    const rec = deferDecision(open(), '2026-12-02T10:00:00Z', by, NOW);
    expect(isDeferred({ ...rec.decision, status: 'resolved' }, NOW)).toBe(false);
  });
});

describe('reassigning a decision', () => {
  it('replaces who may answer it, trimmed and without repeats', () => {
    const rec = open({ assignees: { roles: ['approver'], users: ['u_old'] } });
    const next = reassignDecision(rec, { users: [' u_bo ', 'u_bo', ''], roles: [] });
    expect(next.decision.assignees).toEqual({ users: ['u_bo'] });
  });

  it('needs at least one role or person, and a pending decision', () => {
    expect(fieldOf(() => reassignDecision(open(), { users: [' '], roles: [] }))).toBe('users');
    const rec = open();
    const gone = { ...rec, decision: { ...rec.decision, status: 'expired' as const } };
    expect(fieldOf(() => reassignDecision(gone, { roles: ['operator'] }))).toBe(
      'decision_resolved',
    );
  });
});
