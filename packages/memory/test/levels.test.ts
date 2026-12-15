import { describe, expect, it } from 'vitest';
import { DEFAULT_LEVELS, isSafeName, levelOf, type MemoryLevel } from '../src/index.js';

describe('isSafeName', () => {
  it('accepts plain names', () => {
    for (const n of ['krama', 'my-proj_2', 'a.b', 'A1']) expect(isSafeName(n)).toBe(true);
  });
  it('rejects anything that could leave the folder', () => {
    for (const n of [
      '',
      '.',
      '..',
      '.hidden',
      'a/b',
      'a\\b',
      'a..b',
      '../x',
      '/abs',
      'C:\\x',
      'a b',
      'é',
      'x.',
      'a\0b',
    ]) {
      expect(isSafeName(n)).toBe(false);
    }
    expect(isSafeName(undefined)).toBe(false);
    expect(isSafeName('a'.repeat(101))).toBe(false);
  });
});

describe('DEFAULT_LEVELS', () => {
  const dirs = (ctx: { project?: string; agent?: string }) => DEFAULT_LEVELS.map((l) => l.dir(ctx));
  it('is ordered general to specific', () => {
    expect(DEFAULT_LEVELS.map((l) => l.name)).toEqual(['project', 'agent', 'agent-in-project']);
  });
  it('gives folders only when the context reaches them', () => {
    expect(dirs({ project: 'p', agent: 'a' })).toEqual([
      'projects/p',
      'agents/a',
      'agents/a/projects/p',
    ]);
    expect(dirs({ project: 'p' })).toEqual(['projects/p', undefined, undefined]);
    expect(dirs({ agent: 'a' })).toEqual([undefined, 'agents/a', undefined]);
    expect(dirs({})).toEqual([undefined, undefined, undefined]);
  });
  it('refuses unsafe names', () => {
    expect(dirs({ project: '../x', agent: 'a/b' })).toEqual([undefined, undefined, undefined]);
  });
});

describe('levelOf', () => {
  it('finds the level and the names in the folder', () => {
    expect(levelOf('projects/p/a.md')).toEqual({ level: 'project', project: 'p' });
    expect(levelOf('agents/a/a.md')).toEqual({ level: 'agent', agent: 'a' });
    expect(levelOf('agents/a/projects/p/a.md')).toEqual({
      level: 'agent-in-project',
      agent: 'a',
      project: 'p',
    });
  });
  it('returns undefined for anything else', () => {
    for (const p of [
      'a.md',
      'other/x.md',
      'projects/p/sub/a.md',
      '../projects/p/a.md',
      '/projects/p/a.md',
      'projects\\p\\a.md',
      'projects/../a.md',
      'projects/p/',
    ]) {
      expect(levelOf(p)).toBeUndefined();
    }
  });
  it('works with an added level', () => {
    const org: MemoryLevel = { name: 'org', dir: () => 'org' };
    expect(levelOf('org/a.md', [org, ...DEFAULT_LEVELS])).toEqual({ level: 'org' });
  });
});
