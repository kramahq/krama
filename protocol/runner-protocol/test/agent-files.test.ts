import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MAX_AGENT_FILES,
  agentFilePathProblem,
  agentFiles,
  namedAgentFiles,
} from '../src/index.js';

const at = (dir: string) => new URL(`../fixtures/agent-files/${dir}/`, import.meta.url);
const load = (dir: 'valid' | 'invalid') =>
  readdirSync(at(dir)).map(
    (f) => [f, JSON.parse(readFileSync(new URL(f, at(dir)), 'utf8')) as unknown] as const,
  );

describe('the files of an agent (feature `bundle.files`)', () => {
  it.each(load('valid'))('accepts valid/%s', (_, files) => {
    expect(agentFiles.safeParse(files).success).toBe(true);
  });
  it.each(load('invalid'))('refuses invalid/%s', (_, files) => {
    expect(agentFiles.safeParse(files).success).toBe(false);
  });

  it('refuses more files, or more bytes, than one agent may bring', () => {
    const one = (i: number) => ({ path: `f${i}.md`, data: 'eA==' });
    const many = Array.from({ length: MAX_AGENT_FILES }, (_, i) => one(i));
    expect(agentFiles.safeParse(many).success).toBe(true);
    expect(agentFiles.safeParse([...many, one(MAX_AGENT_FILES)]).success).toBe(false);
    const megabytes = (n: number) => Buffer.alloc(n * 1024 * 1024).toString('base64');
    const two = (n: number) => [
      { path: 'a.bin', data: megabytes(n) },
      { path: 'b.bin', data: megabytes(n) },
    ];
    expect(agentFiles.safeParse(two(4)).success).toBe(true);
    expect(agentFiles.safeParse(two(5)).success).toBe(false);
  });

  it('refuses two names some systems take for one', () => {
    const ok = (...paths: string[]) =>
      agentFiles.safeParse(paths.map((path) => ({ path, data: 'eA==' }))).success;
    expect(ok('a/Notes.md', 'a/notes.md')).toBe(false);
    // A file where another needs a folder, whichever comes first.
    expect(ok('a/Foo', 'a/foo/bar')).toBe(false);
    expect(ok('a/foo/bar', 'a/Foo')).toBe(false);
    expect(ok('a/foo/bar', 'a/foo/baz', 'a/foobar')).toBe(true);
  });

  it('says why a path is refused', () => {
    expect(agentFilePathProblem('a/b.md')).toBeUndefined();
    expect(agentFilePathProblem('../b.md')).toBe('it does not stay inside its folder');
    expect(agentFilePathProblem('conin$')).toBe('not every system can hold a file of that name');
  });

  it('reads the files a config names, and nothing from one that names none', () => {
    expect(namedAgentFiles({ memory: { instructions: 'a.md', skills: ['s', 1, ''] } })).toEqual({
      instructions: 'a.md',
      skills: ['s'],
    });
    for (const memory of [undefined, null, 'x', { enabled: false }, { instructions: '' }])
      expect(namedAgentFiles({ memory })).toEqual({ skills: [] });
  });
});
