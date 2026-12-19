import { describe, expect, it } from 'vitest';
import {
  changedFields,
  cronInWords,
  describeTarget,
  durationInWords,
  intervalParts,
  stableJson,
} from '@/lib/schedule';
import { schedule } from './fixtures';

describe('cronInWords', () => {
  it('says every day', () => {
    expect(cronInWords('0 9 * * *')).toBe('Every day at 09:00');
  });

  it('says weekdays', () => {
    expect(cronInWords('30 8 * * 1-5')).toBe('Weekdays at 08:30');
  });

  it('says weekends, in either order', () => {
    expect(cronInWords('0 10 * * 0,6')).toBe('Weekends at 10:00');
    expect(cronInWords('0 10 * * 6,0')).toBe('Weekends at 10:00');
  });

  it('says one day of the week, with 0 and 7 both Sunday', () => {
    expect(cronInWords('0 9 * * 1')).toBe('Mondays at 09:00');
    expect(cronInWords('0 9 * * 0')).toBe('Sundays at 09:00');
    expect(cronInWords('0 9 * * 7')).toBe('Sundays at 09:00');
  });

  it('lists several days with commas and "and"', () => {
    expect(cronInWords('0 9 * * 1,4')).toBe('Mondays and Thursdays at 09:00');
    expect(cronInWords('15 17 * * 1,3,5')).toBe('Mondays, Wednesdays and Fridays at 17:15');
  });

  it('says every hour at a minute', () => {
    expect(cronInWords('5 * * * *')).toBe('Every hour at :05');
  });

  it('says every N minutes', () => {
    expect(cronInWords('*/15 * * * *')).toBe('Every 15 minutes');
  });

  it('says every N hours at a minute', () => {
    expect(cronInWords('0 */6 * * *')).toBe('Every 6 hours at :00');
  });

  it('says a day of the month', () => {
    expect(cronInWords('0 7 1 * *')).toBe('On day 1 of every month at 07:00');
  });

  it('pads hours and minutes', () => {
    expect(cronInWords('7 3 * * *')).toBe('Every day at 03:07');
  });

  it('reads days written by name', () => {
    expect(cronInWords('0 7 * * MON')).toBe('Mondays at 07:00');
    expect(cronInWords('0 9 * * mon-fri')).toBe('Weekdays at 09:00');
    expect(cronInWords('30 8 * * 1,MON,thu')).toBe('Mondays and Thursdays at 08:30');
  });

  it('gives nothing for what it does not fully understand', () => {
    for (const e of [
      '',
      '* * *',
      '0 9 * * * *',
      '0 9 * JAN *',
      '0 9 * 1 *',
      '0 9 * * 1-3',
      '0 9-17 * * *',
      '0 9 1 * 1',
      '*/5 9 * * *',
      '0 9 */2 * *',
      '60 9 * * *',
      '0 24 * * *',
      '0 9 32 * *',
      '0 9 * * 8',
      '0 9 * * MONDAY',
      '0 */0 * * *',
    ])
      expect(cronInWords(e), e).toBeUndefined();
  });
});

describe('describeTarget', () => {
  it('names the computer in curly quotes', () => {
    expect(describeTarget({ type: 'runner', runnerId: 'rnr_1' }, 'Laptop')).toBe(
      'Your computer “Laptop”',
    );
  });
});

describe('durationInWords', () => {
  it('says an ISO duration in words, and leaves other text alone', () => {
    expect(durationInWords('PT8H')).toBe('8 hours');
    expect(durationInWords('P1DT2H30M')).toBe('1 day 2 hours 30 minutes');
    expect(durationInWords('PT1M')).toBe('1 minute');
    expect(durationInWords('8h')).toBe('8h');
  });
});

describe('editing helpers', () => {
  it('shows an interval in the largest unit that divides it', () => {
    expect(intervalParts(900)).toEqual({ every: '15', unit: 'min' });
    expect(intervalParts(7200)).toEqual({ every: '2', unit: 'hr' });
    expect(intervalParts(172_800)).toEqual({ every: '2', unit: 'day' });
  });

  it('compares objects whatever order their keys were built in', () => {
    expect(stableJson({ b: 1, a: { d: 2, c: undefined } })).toBe(stableJson({ a: { d: 2 }, b: 1 }));
  });

  it('lists only the fields that differ, and ignores a webhook address the server owns', () => {
    const hook = schedule({
      trigger: { type: 'webhook', url: '/api/v1/triggers/webhooks/sch_1', secretRef: 'gh' },
    });
    expect(
      changedFields(hook, {
        name: 'Nightly check',
        trigger: { type: 'webhook', url: '', secretRef: 'gh' },
      }),
    ).toEqual({});
    expect(
      changedFields(hook, { trigger: { type: 'webhook', url: '', secretRef: 'other' } }),
    ).toEqual({ trigger: { type: 'webhook', url: '', secretRef: 'other' } });
  });
});
