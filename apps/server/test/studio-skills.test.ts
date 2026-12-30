/**
 * Skills of a repository, found and copied into a pack: against a folder that stands for a checkout, so no git is needed.
 * Which repositories may be read, and the commit a branch names, are `Sources`' and tested there.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Sources } from '@kramahq/git';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { copiedSkill, findSkills, repositoryUrl } from '../src/studio/skills.js';

const SHA = 'a'.repeat(40);
let root: string;
const peek = vi.fn(async (s: { url: string; ref: string; path: string }) => {
  if (s.url.includes('missing'))
    throw new Error(`could not read https://me:hunter2@example.com/missing`);
  return { sha: SHA, refKind: 'commit', dir: join(root, s.path), checkout: root, moved: [] };
});
const sources = { peek } as unknown as Sources;
const put = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const skill = (name: string, more = '') =>
  `---\nname: ${name}\ndescription: Use ${name}\n${more}---\nHi\n`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'krama skills '));
  put('README.md', 'x');
  put('skills/pdf/SKILL.md', skill('pdf'));
  put('skills/pdf/forms.md', 'Forms');
  put('skills/pdf/scripts/fill.py', Buffer.from([0x23, 0x21, 0xff, 0x00]));
  put('skills/pdf/examples/SKILL.md', skill('not-a-skill-of-its-own'));
  put('skills/Brand Guide/SKILL.md', skill('brand'));
  put('skills/broken/SKILL.md', 'Only text');
  put('.claude/skills/review/SKILL.md', skill('review'));
  put('node_modules/x/SKILL.md', skill('installed'));
  put('big/SKILL.md', skill('big'));
  put('big/data.bin', Buffer.alloc(6 * 1024 * 1024));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('finding the skills of a repository', () => {
  it('lists each skill once with what a person chooses by, and says why one cannot be copied', async () => {
    const r = await findSkills(sources, { git: 'acme/skills' });
    expect(peek).toHaveBeenLastCalledWith({
      url: 'https://github.com/acme/skills',
      ref: 'HEAD',
      path: '',
    });
    expect(r).toMatchObject({ git: 'https://github.com/acme/skills', commit: SHA, more: false });
    expect(r.skills.map((s) => s.path)).toEqual([
      // Nearest the top first.
      'big',
      'skills/Brand Guide',
      'skills/broken',
      'skills/pdf',
      '.claude/skills/review',
    ]);
    const by = Object.fromEntries(r.skills.map((s) => [s.path, s]));
    expect(by['skills/pdf']).toEqual({
      path: 'skills/pdf',
      name: 'pdf',
      description: 'Use pdf',
      files: 4,
      scripts: true,
    });
    expect(by['skills/Brand Guide']).toMatchObject({ name: 'brand-guide', scripts: false });
    expect(by['skills/broken']!.problem).toMatch(/two lines of ---/);
    expect(by['big']!.problem).toMatch(/too big/);
  });

  it('looks in one folder when asked, and takes a repository that is a skill itself', async () => {
    const r = await findSkills(sources, { git: 'acme/skills', path: '/skills/pdf/', ref: 'v1' });
    expect(peek).toHaveBeenLastCalledWith(
      expect.objectContaining({ ref: 'v1', path: 'skills/pdf' }),
    );
    expect(r.skills.map((s) => [s.path, s.name])).toEqual([['skills/pdf', 'pdf']]);
  });

  it('says what is wrong in words, and never a password', async () => {
    const find = (q: object) => findSkills(sources, { git: 'acme/skills', ...q });
    const e = (await find({ git: 'https://me:hunter2@example.com/missing' }).catch(
      (x) => x,
    )) as Error;
    expect(e.message).toMatch(/could not be read/);
    expect(e.message).not.toContain('hunter2');
    await expect(find({ path: 'nowhere' })).rejects.toThrow(/no folder nowhere/);
    await expect(find({ path: '../..' })).rejects.toThrow(/inside the repository/);
    await expect(find({ git: '--upload-pack=x' })).rejects.toThrow(/not the address/);
    await expect(find({ ref: '--output=x' })).rejects.toThrow(/not the address/);
  });

  it('takes owner/repo as one on GitHub, and any other address as it is', () => {
    expect(repositoryUrl(' acme/skills ')).toBe('https://github.com/acme/skills');
    for (const url of ['git@github.com:acme/skills.git', 'https://x.example/a/b', 'ssh://g@h/a'])
      expect(repositoryUrl(url)).toBe(url);
  });
});

describe('copying one', () => {
  const copy = (path: string, more = {}) =>
    copiedSkill(sources, {
      op: 'copySkill',
      agent: 'writer',
      from: { git: 'acme/skills', ref: SHA, path },
      ...more,
    });

  it('carries every file of the skill, byte for byte', async () => {
    const c = await copy('skills/pdf');
    expect(c).toMatchObject({ op: 'addSkillFolder', agent: 'writer', name: 'pdf' });
    expect(c.files.map((f) => f.path).sort()).toEqual([
      'SKILL.md',
      'examples/SKILL.md',
      'forms.md',
      'scripts/fill.py',
    ]);
    const script = c.files.find((f) => f.path === 'scripts/fill.py')!;
    expect([...Buffer.from(script.content, 'base64')]).toEqual([0x23, 0x21, 0xff, 0x00]);
    expect((await copy('skills/pdf', { name: 'forms' })).name).toBe('forms');
  });

  it('refuses what is no skill, and one that is too big', async () => {
    await expect(copy('skills')).rejects.toThrow(/has no SKILL\.md/);
    await expect(copy('nowhere')).rejects.toThrow(/no folder nowhere/);
    await expect(copy('big')).rejects.toThrow(/too big/);
  });
});
