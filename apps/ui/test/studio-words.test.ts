import { describe, expect, it } from 'vitest';
import { foldSame, lineDiff } from '@/lib/line-diff';
import {
  agentIdFrom,
  inputNameFrom,
  nameFromDescription,
  packNameProblem,
  packStateWords,
  slugify,
} from '@/lib/studio';

describe('the line diff of TextDiff', () => {
  it('marks what was taken out and put in, and keeps what is the same', () => {
    expect(lineDiff('a\nb\nc', 'a\nB\nc\nd')).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'B' },
      { kind: 'same', text: 'c' },
      { kind: 'added', text: 'd' },
    ]);
  });

  it('handles empty texts on either side', () => {
    expect(lineDiff('', 'x\ny')).toEqual([
      { kind: 'added', text: 'x' },
      { kind: 'added', text: 'y' },
    ]);
    expect(lineDiff('x', '')).toEqual([{ kind: 'removed', text: 'x' }]);
    expect(lineDiff('', '')).toEqual([]);
  });

  it('finds the longest run in common, not the first match', () => {
    const d = lineDiff('x\na\nb\nc', 'a\nb\nc\nx');
    expect(d.filter((l) => l.kind === 'same').map((l) => l.text)).toEqual(['a', 'b', 'c']);
  });

  it('folds long runs of unchanged lines, keeping two lines beside each change', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 10', 'line ten');
    const rows = foldSame(lineDiff(before, after));
    expect(rows[0]).toEqual({ kind: 'fold', count: 8 });
    expect(rows.slice(1, 3).map((r) => ('text' in r ? r.text : ''))).toEqual(['line 8', 'line 9']);
    expect(rows.at(-1)).toEqual({ kind: 'fold', count: 7 });
    // One line is never folded: the fold would take as much room.
    expect(foldSame(lineDiff('a\nb\nc\nd', 'a\nb\nc\nD'))[0]).toEqual({
      kind: 'same',
      text: 'a',
    });
  });
});

describe('Studio names and words', () => {
  it('makes a slug of what a person wrote', () => {
    expect(slugify('Fact checker!')).toBe('fact-checker');
    expect(slugify('  Ünïcode   déck  ')).toBe('unicode-deck');
    expect(slugify('a'.repeat(50))).toHaveLength(40);
  });

  it('names a pack from the first words of what it is for', () => {
    expect(nameFromDescription('Turns a brief into a presentation, with notes')).toBe(
      'turns-a-brief-into',
    );
    expect(nameFromDescription('')).toBe('');
  });

  it('checks a pack name with the server rule and the Studio length', () => {
    expect(packNameProblem('deck-two')).toBeUndefined();
    expect(packNameProblem('')).toBe('Give the pack a name');
    expect(packNameProblem('Deck')).toMatch(/lowercase/);
    expect(packNameProblem('-deck')).toMatch(/lowercase/);
    expect(packNameProblem('a'.repeat(41))).toMatch(/40/);
  });

  it('makes agent ids and question names', () => {
    expect(agentIdFrom('Fact checker')).toBe('fact-checker');
    expect(agentIdFrom('2nd reviewer')).toBe('nd-reviewer');
    expect(inputNameFrom('Who is it for?')).toBe('whoIsItFor');
    expect(inputNameFrom('3 slides')).toBe('slides');
  });

  it('says where a pack stands', () => {
    expect(packStateWords({ state: 'new' })).toEqual({ label: 'Not published', tone: 'neutral' });
    expect(packStateWords({ state: 'changed' }).label).toBe('Unpublished changes');
    expect(packStateWords({ state: 'published', latest: { number: 3 } as never }).label).toBe(
      'Published, version 3',
    );
    expect(
      packStateWords({ state: 'published', waiting: { version: 4, permissions: [] } }).label,
    ).toBe('Version 4 waits to be allowed');
  });
});
