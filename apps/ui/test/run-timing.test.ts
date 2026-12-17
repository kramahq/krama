import type { Decision } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { formatElapsed, phaseTiming, runSpan, waitingWorthSaying } from '@/lib/run-timing';

const T = Date.parse('2026-12-17T11:30:00Z');
const iso = (s: number) => new Date(T + s * 1000).toISOString();
const asked = (from: number, to: number | undefined, over: Partial<Decision> = {}) =>
  ({
    id: `dec_${from}`,
    status: to === undefined ? 'pending' : 'resolved',
    createdAt: iso(from),
    ...(to !== undefined
      ? { resolution: { optionId: 'ok', by: { id: 'u', type: 'user' }, at: iso(to) } }
      : {}),
    ...over,
  }) as Decision;

describe('how long things took', () => {
  it('says a span the way a person does', () => {
    expect(formatElapsed(44_000)).toBe('44 s');
    expect(formatElapsed(644_000)).toBe('10 min 44 s');
    expect(formatElapsed(600_000)).toBe('10 min');
    expect(formatElapsed(2 * 3600_000 + 5 * 60_000 + 9_000)).toBe('2 hr 5 min');
    expect(formatElapsed(26 * 3600_000)).toBe('1 day 2 hr');
  });

  it('measures a finished run to its end and an active one to now', () => {
    expect(runSpan({ createdAt: iso(0), startedAt: iso(0), endedAt: iso(644) })).toEqual({
      ms: 644_000,
      ended: true,
    });
    expect(runSpan({ createdAt: iso(0), startedAt: iso(0) }, T + 90_000)).toEqual({
      ms: 90_000,
      ended: false,
    });
    expect(runSpan({ createdAt: iso(0) })).toBeUndefined();
  });

  it('counts the time a question was open inside the phase, once, and only for that phase', () => {
    const phase = { id: 'outline', startedAt: iso(84), endedAt: iso(597) };
    const t = phaseTiming(phase, [
      asked(120, 586, { phaseId: 'outline' }),
      asked(130, 200, { phaseId: 'outline' }), // inside the first: not counted twice
      asked(10, 60, { phaseId: 'research' }),
      asked(590, 700), // runs past the end: only the part inside counts
    ])!;
    expect(t.ms).toBe(513_000);
    expect(t.waitingMs).toBe(466_000 + 7_000);
    expect(waitingWorthSaying(t)).toBe(true);
  });

  it('counts an open question up to now, and does not mention a short wait', () => {
    const t = phaseTiming({ id: 'p', startedAt: iso(0) }, [asked(10, undefined)], T + 100_000)!;
    expect(t).toEqual({ ms: 100_000, waitingMs: 90_000, ongoing: true });
    const short = phaseTiming({ id: 'p', startedAt: iso(0), endedAt: iso(600) }, [asked(10, 30)])!;
    expect(waitingWorthSaying(short)).toBe(false);
    expect(phaseTiming({ id: 'p' }, [])).toBeUndefined();
  });
});
