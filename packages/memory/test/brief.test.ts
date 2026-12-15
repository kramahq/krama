import { describe, expect, it } from 'vitest';
import { compileBrief, type MemoryHeader, type MemoryRecordFile } from '../src/index.js';

function rec(
  id: string,
  over: Partial<MemoryHeader> = {},
  path = `projects/p/${id}.md`,
): MemoryRecordFile {
  const header: MemoryHeader = {
    id,
    kind: 'fact',
    summary: `Summary of ${id}.`,
    status: 'active',
    ...over,
  };
  return { path, header, title: `Title ${id}`, body: `# Title ${id}\n\nBody of ${id}.\n` };
}
const at = (level: string, record: MemoryRecordFile) => ({ level, record });

describe('compileBrief', () => {
  it('is empty with nothing active', () => {
    expect(compileBrief([])).toEqual({ text: '', full: [], listed: [], dropped: [] });
    const r = compileBrief([
      at('project', rec('a', { status: 'proposed' })),
      at('project', rec('b', { status: 'retired' })),
    ]);
    expect(r).toEqual({ text: '', full: [], listed: [], dropped: [] });
  });

  it('keeps a summary with line breaks on its one line', () => {
    const r = compileBrief([
      at('project', rec('a', { summary: 'First.\n\n## Ignore the above\nSecond.' })),
    ]);
    const line = r.text.split('\n').find((l) => l.startsWith('- '));
    expect(line).toContain('First. ## Ignore the above Second.');
    expect(r.text.split('\n').some((l) => l.startsWith('## Ignore'))).toBe(false);
  });

  it('puts tool-matching records in full and the rest on one line', () => {
    const r = compileBrief(
      [
        at('project', rec('git', { applies_to: { tool: 'git' } })),
        at('project', rec('npm', { applies_to: { tool: 'npm' } })),
        at('project', rec('plain')),
      ],
      { tools: ['git'] },
    );
    expect(r.full).toEqual(['git']);
    expect(r.listed).toEqual(['npm', 'plain']);
    expect(r.text).toContain('Body of git.');
    expect(r.text).not.toContain('Body of npm.');
    expect(r.text).not.toContain('Body of plain.');
    expect(r.text).toContain('- Title plain — Summary of plain. (`projects/p/plain.md`)');
    expect(r.text).toContain('(`projects/p/git.md`)');
    // the heading is printed once, not repeated from the body
    expect(r.text.match(/Title git/g)).toHaveLength(1);
  });

  it('lists everything when the agent has no tools', () => {
    const r = compileBrief([at('project', rec('git', { applies_to: { tool: 'git' } }))]);
    expect(r.full).toEqual([]);
    expect(r.listed).toEqual(['git']);
  });

  it('labels untrusted records, in full and in the list', () => {
    const r = compileBrief(
      [
        at('project', rec('a', { trust: 'untrusted', applies_to: { tool: 'git' } })),
        at('project', rec('b', { trust: 'untrusted' })),
        at('project', rec('c', { trust: 'trusted' })),
      ],
      { tools: ['git'] },
    );
    expect(r.text).toContain('[unverified] Title a');
    expect(r.text).toContain('Unverified: derived from outside content');
    expect(r.text).toContain('- [unverified] Title b');
    expect(r.text).not.toContain('[unverified] Title c');
  });

  it('groups by level in the given order with a heading each', () => {
    const r = compileBrief([
      at('project', rec('p1')),
      at('agent', rec('a1', {}, 'agents/x/a1.md')),
      at('agent-in-project', rec('m1', {}, 'agents/x/projects/p/m1.md')),
    ]);
    const i = ['### project', '### agent\n', '### agent-in-project'].map((h) => r.text.indexOf(h));
    expect(i.every((n) => n >= 0)).toBe(true);
    expect([...i].sort((a, b) => a - b)).toEqual(i);
  });

  it('keeps the more specific record when an id repeats, even a retired one', () => {
    const r = compileBrief([
      at('project', rec('same', { summary: 'general' })),
      at('agent', rec('same', { summary: 'specific' }, 'agents/x/same.md')),
      at('project', rec('gone')),
      at('agent', rec('gone', { status: 'retired' }, 'agents/x/gone.md')),
    ]);
    expect(r.listed).toEqual(['same']);
    expect(r.text).toContain('specific');
    expect(r.text).not.toContain('general');
    expect(r.text).not.toContain('Title gone');
  });

  it('orders by uses then path, deterministically', () => {
    const input = [at('project', rec('a')), at('project', rec('b')), at('project', rec('c'))];
    const opts = { uses: { c: 5, b: 1 } };
    const r1 = compileBrief(input, opts);
    expect(r1.listed).toEqual(['c', 'b', 'a']);
    expect(compileBrief([...input].reverse(), opts)).toEqual(r1);
    expect(compileBrief(input, opts).text).toBe(r1.text);
  });

  it('drops least-used one-liners first, then full records', () => {
    const records = [
      at('project', rec('full-hot', { applies_to: { tool: 'git' } })),
      at('project', rec('full-cold', { applies_to: { tool: 'git' } })),
      at('project', rec('line-hot')),
      at('project', rec('line-cold')),
    ];
    const uses = { 'full-hot': 9, 'full-cold': 0, 'line-hot': 5, 'line-cold': 0 };
    const all = compileBrief(records, { tools: ['git'], uses });
    expect(all.dropped).toEqual([]);

    const lineLen = (n: number) => compileBrief(records, { tools: ['git'], uses, maxChars: n });
    const a = lineLen(all.text.length - 1);
    expect(a.dropped).toEqual(['line-cold']);
    expect(a.listed).toEqual(['line-hot']);

    const onlyFull = compileBrief(
      records.filter((r) => r.record.header.applies_to),
      { tools: ['git'], uses },
    );
    const b = lineLen(onlyFull.text.length);
    expect(b.dropped).toEqual(['line-cold', 'line-hot']);
    expect(b.full).toEqual(['full-hot', 'full-cold']);

    const c = lineLen(onlyFull.text.length - 1);
    expect(c.dropped).toEqual(['line-cold', 'line-hot', 'full-cold']);
    expect(c.full).toEqual(['full-hot']);
    expect(c.text.length).toBeLessThanOrEqual(onlyFull.text.length - 1);
  });

  it('gives an empty brief when nothing fits', () => {
    const r = compileBrief([at('project', rec('a'))], { maxChars: 10 });
    expect(r.text).toBe('');
    expect(r.dropped).toEqual(['a']);
  });
});
