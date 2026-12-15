import { describe, expect, it } from 'vitest';
import { nextFireAt, previewFires, validateTrigger, type TimeTrigger } from '../src/index.js';

const d = (s: string) => new Date(s);
const cron = (expression: string, timezone = 'UTC'): TimeTrigger => ({
  type: 'cron',
  expression,
  timezone,
});

describe('nextFireAt once', () => {
  const t: TimeTrigger = { type: 'once', at: '2026-01-01T10:00:00.000Z' };
  it('returns at when it is in the future', () => {
    expect(nextFireAt(t, d('2026-01-01T09:00:00Z'))).toEqual(d('2026-01-01T10:00:00Z'));
  });
  it('is undefined when at is not after', () => {
    expect(nextFireAt(t, d('2026-01-01T10:00:00Z'))).toBeUndefined();
    expect(nextFireAt(t, d('2026-02-01T00:00:00Z'))).toBeUndefined();
  });
});

describe('nextFireAt interval', () => {
  const t: TimeTrigger = { type: 'interval', everySeconds: 60 };
  it('without anchor is after + everySeconds', () => {
    expect(nextFireAt(t, d('2026-01-01T00:00:10Z'))).toEqual(d('2026-01-01T00:01:10Z'));
  });
  it('with anchor stays on the grid', () => {
    const anchor = d('2026-01-01T00:00:00Z');
    expect(nextFireAt(t, d('2026-01-01T00:00:10Z'), anchor)).toEqual(d('2026-01-01T00:01:00Z'));
    expect(nextFireAt(t, d('2026-01-01T00:05:00Z'), anchor)).toEqual(d('2026-01-01T00:06:00Z'));
  });
  it('is strictly after, and starts at the anchor when after is earlier', () => {
    const anchor = d('2026-01-01T00:00:00Z');
    expect(nextFireAt(t, d('2025-12-31T00:00:00Z'), anchor)).toEqual(anchor);
    expect(nextFireAt(t, anchor, anchor)).toEqual(d('2026-01-01T00:01:00Z'));
  });
  it('rejects non-positive intervals', () => {
    expect(() => nextFireAt({ type: 'interval', everySeconds: 0 }, new Date())).toThrow(RangeError);
    expect(() => nextFireAt({ type: 'interval', everySeconds: -5 }, new Date())).toThrow(
      /positive/,
    );
    expect(() => nextFireAt({ type: 'interval', everySeconds: NaN }, new Date())).toThrow(
      RangeError,
    );
  });
});

describe('nextFireAt cron', () => {
  it('finds the next minute match in UTC', () => {
    expect(nextFireAt(cron('*/15 * * * *'), d('2026-01-01T10:07:00Z'))).toEqual(
      d('2026-01-01T10:15:00Z'),
    );
  });
  it('is strictly after', () => {
    expect(nextFireAt(cron('0 9 * * *'), d('2026-01-01T09:00:00Z'))).toEqual(
      d('2026-01-02T09:00:00Z'),
    );
  });
  it('honours the timezone', () => {
    // 09:00 in Berlin in January is 08:00 UTC.
    expect(nextFireAt(cron('0 9 * * *', 'Europe/Berlin'), d('2026-01-15T00:00:00Z'))).toEqual(
      d('2026-01-15T08:00:00Z'),
    );
    expect(nextFireAt(cron('0 9 * * *', 'America/New_York'), d('2026-01-15T00:00:00Z'))).toEqual(
      d('2026-01-15T14:00:00Z'),
    );
  });
  it('keeps local time across the Berlin spring-forward change', () => {
    // Clocks jump on 2026-03-29: 09:00 is 08:00 UTC before and 07:00 UTC after.
    const t = cron('0 9 * * *', 'Europe/Berlin');
    expect(nextFireAt(t, d('2026-03-28T08:00:00Z'))).toEqual(d('2026-03-29T07:00:00Z'));
    expect(nextFireAt(t, d('2026-03-29T07:00:00Z'))).toEqual(d('2026-03-30T07:00:00Z'));
  });
  it('keeps local time across the Berlin fall-back change', () => {
    // Clocks go back on 2026-10-25.
    const t = cron('0 9 * * *', 'Europe/Berlin');
    expect(nextFireAt(t, d('2026-10-24T07:00:00Z'))).toEqual(d('2026-10-25T08:00:00Z'));
  });
  it('throws naming the expression when it is invalid', () => {
    expect(() => nextFireAt(cron('not a cron'), new Date())).toThrow(/not a cron/);
    expect(() => nextFireAt(cron('* * * *'), new Date())).toThrow(/\* \* \* \*/);
    expect(() => nextFireAt(cron('*/5 * * * * *'), new Date())).toThrow(/5 fields/);
  });
  it('throws naming the expression when the timezone is invalid', () => {
    expect(() => nextFireAt(cron('0 9 * * *', 'Mars/Base'), new Date())).toThrow(/0 9 \* \* \*/);
  });
});

describe('previewFires', () => {
  it('lists the next fires in order', () => {
    const out = previewFires(cron('0 * * * *'), d('2026-01-01T00:30:00Z'), 3);
    expect(out).toEqual([
      d('2026-01-01T01:00:00Z'),
      d('2026-01-01T02:00:00Z'),
      d('2026-01-01T03:00:00Z'),
    ]);
  });
  it('stops early for once', () => {
    expect(
      previewFires({ type: 'once', at: '2026-01-02T00:00:00Z' }, d('2026-01-01T00:00:00Z'), 5),
    ).toHaveLength(1);
  });
  it('uses the anchor for intervals', () => {
    const out = previewFires(
      { type: 'interval', everySeconds: 3600 },
      d('2026-01-01T00:10:00Z'),
      2,
      d('2026-01-01T00:00:00Z'),
    );
    expect(out).toEqual([d('2026-01-01T01:00:00Z'), d('2026-01-01T02:00:00Z')]);
  });
  it('caps count at 50', () => {
    expect(previewFires({ type: 'interval', everySeconds: 1 }, new Date(), 500)).toHaveLength(50);
  });
  it('returns nothing for a count of 0', () => {
    expect(previewFires(cron('* * * * *'), new Date(), 0)).toEqual([]);
  });
});

describe('validateTrigger', () => {
  it('accepts good triggers', () => {
    expect(validateTrigger(cron('0 9 * * 1-5', 'Europe/Berlin'))).toBeUndefined();
    expect(validateTrigger({ type: 'interval', everySeconds: 30 })).toBeUndefined();
    expect(validateTrigger({ type: 'once', at: '2999-01-01T00:00:00Z' })).toBeUndefined();
  });
  it('returns a message instead of throwing', () => {
    expect(validateTrigger(cron('bogus'))).toMatch(/bogus/);
    expect(validateTrigger(cron('0 9 * * *', 'Nowhere/Land'))).toMatch(/0 9/);
    expect(validateTrigger({ type: 'interval', everySeconds: 0 })).toMatch(/positive/);
    expect(validateTrigger({ type: 'once', at: 'yesterday-ish' })).toMatch(/Invalid once time/);
  });
});
