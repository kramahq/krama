import { describe, expect, it } from 'vitest';
import {
  checkSummary,
  comparedWords,
  filesByFolder,
  publishNoteFrom,
  pushWords,
  refWords,
  stateWords,
} from '@/lib/studio';

describe('the words of the Changes tab, publishing and pushing', () => {
  it('names the states compared from the address', () => {
    expect(stateWords('2', 'x')).toBe('version 2');
    expect(stateWords('draft', 'x')).toBe('the draft');
    expect(stateWords('published', 'x')).toBe('the published version');
    expect(stateWords('abcdef0123456789', 'x')).toBe('the save abcdef0');
    expect(stateWords(undefined, 'the draft')).toBe('the draft');
    expect(comparedWords('1', 'draft')).toBe('Version 1 compared with the draft');
    expect(comparedWords(undefined, undefined)).toBe(
      'The published version compared with the draft',
    );
  });

  it('starts a publish note with the first three things that changed', () => {
    expect(publishNoteFrom([{ text: 'A' }, { text: 'B' }, { text: 'C' }, { text: 'D' }])).toBe(
      'A; B; C',
    );
    expect(publishNoteFrom([])).toBe('');
  });

  it('says what a push did in versions, not refs', () => {
    expect(refWords('rev/2')).toBe('version 2');
    expect(refWords('refs/tags/v3')).toBe('version 3');
    expect(refWords('refs/heads/main')).toBe('main');
    expect(pushWords({ pushed: ['main', 'rev/1', 'rev/2'], upToDate: [], rejected: [] })).toBe(
      'Pushed: main, version 1, version 2',
    );
    expect(pushWords({ pushed: [], upToDate: ['main'], rejected: [] })).toBe('Already there');
    expect(
      pushWords({ pushed: [], upToDate: [], rejected: [{ ref: 'main', reason: 'no' }] }),
    ).toBeUndefined();
  });

  it('counts what a check found missing or failed', () => {
    expect(checkSummary([{ status: 'ok' }, { status: 'skipped' }])).toBe(
      'Everything it needs is here.',
    );
    expect(checkSummary([{ status: 'missing' }, { status: 'ok' }])).toBe('1 thing is missing.');
    expect(checkSummary([{ status: 'missing' }, { status: 'failed' }])).toBe(
      '2 things are missing.',
    );
  });

  it('lists a pack’s files by folder, the pack file first', () => {
    expect(
      filesByFolder(['skills/b/SKILL.md', 'README.md', 'agents/x.md', 'krama-pack.yaml']),
    ).toEqual([
      ['', ['krama-pack.yaml', 'README.md']],
      ['agents', ['agents/x.md']],
      ['skills/b', ['skills/b/SKILL.md']],
    ]);
  });
});
