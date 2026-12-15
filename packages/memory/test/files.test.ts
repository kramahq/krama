import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readForContext,
  readLevel,
  writeRecord,
  type MemoryHeader,
  type MemoryLevel,
} from '../src/index.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'krama-memory-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const rec = (id: string, extra = '') =>
  `---\nid: ${id}\nkind: fact\nsummary: Summary ${id}.\nstatus: active\n${extra}---\n\n# T ${id}\n`;

async function put(rel: string, text: string) {
  const file = join(root, rel);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, text);
}

describe('readLevel', () => {
  it('treats a missing folder as empty', async () => {
    expect(await readLevel(root, 'projects/none')).toEqual({ records: [], problems: [] });
  });

  it('reads *.md files sorted by path, not subfolders, and reports bad files', async () => {
    await put('projects/p/b.md', rec('b'));
    await put('projects/p/a.md', rec('a'));
    await put('projects/p/notes.txt', 'ignored');
    await put('projects/p/bad.md', 'no header');
    await put('projects/p/projects/q/deep.md', rec('deep'));
    const { records, problems } = await readLevel(root, 'projects/p');
    expect(records.map((r) => r.path)).toEqual(['projects/p/a.md', 'projects/p/b.md']);
    expect(problems.map((p) => [p.path, p.code])).toEqual([['projects/p/bad.md', 'no_header']]);
  });

  it('refuses folders outside the root', async () => {
    for (const dir of ['..', '../x', 'a/../../x', '/etc', 'C:\\Windows', 'a\\b', '', '.']) {
      const r = await readLevel(root, dir);
      expect(r.records).toEqual([]);
      expect(r.problems.map((p) => p.code)).toEqual(['bad_path']);
    }
  });
});

describe('readForContext', () => {
  it('returns records in level order, tagged with their level', async () => {
    await put('agents/a/projects/p/3.md', rec('m3'));
    await put('projects/p/1.md', rec('m1'));
    await put('agents/a/2.md', rec('m2'));
    await put('projects/other/9.md', rec('m9'));
    const { records, problems } = await readForContext(root, { project: 'p', agent: 'a' });
    expect(problems).toEqual([]);
    expect(records.map((r) => [r.level, r.record.header.id])).toEqual([
      ['project', 'm1'],
      ['agent', 'm2'],
      ['agent-in-project', 'm3'],
    ]);
  });

  it('skips levels the context does not reach', async () => {
    await put('projects/p/1.md', rec('m1'));
    await put('agents/a/2.md', rec('m2'));
    const { records } = await readForContext(root, { project: 'p' });
    expect(records.map((r) => r.level)).toEqual(['project']);
  });

  it('reports an unsafe name and reads nothing for it', async () => {
    const { records, problems } = await readForContext(root, { project: '../x' });
    expect(records).toEqual([]);
    expect(problems.map((p) => p.code)).toEqual(['bad_path']);
  });

  it('uses a configured level list', async () => {
    const org: MemoryLevel = { name: 'org', dir: () => 'org' };
    await put('org/o.md', rec('o'));
    await put('projects/p/1.md', rec('m1'));
    const { records } = await readForContext(root, { project: 'p' }, [
      org,
      {
        name: 'project',
        dir: (c) => (c.project ? `projects/${c.project}` : undefined),
      },
    ]);
    expect(records.map((r) => r.level)).toEqual(['org', 'project']);
  });
});

describe('writeRecord', () => {
  const header: MemoryHeader = {
    id: 'mem_1',
    kind: 'fact',
    summary: 'S.',
    status: 'active',
    extra: 'kept',
  };

  it('writes <id>.md and reads it back', async () => {
    const r = await writeRecord(root, 'projects/p', header, '# T\n\nBody\n');
    expect(r).toEqual({ path: 'projects/p/mem_1.md', problems: [] });
    const back = await readLevel(root, 'projects/p');
    expect(back.records[0]?.header).toEqual(header);
    expect(back.records[0]?.body).toBe('# T\n\nBody\n');
  });

  it('overwrites an existing record and leaves no temp files', async () => {
    await writeRecord(root, 'projects/p', header, 'one');
    await writeRecord(root, 'projects/p', { ...header, summary: 'Two.' }, 'two');
    expect(await readdir(join(root, 'projects/p'))).toEqual(['mem_1.md']);
    expect(await readFile(join(root, 'projects/p/mem_1.md'), 'utf8')).toContain('Two.');
  });

  it('refuses invalid headers', async () => {
    const r = await writeRecord(root, 'projects/p', { ...header, status: 'nope' as never }, '');
    expect(r.path).toBe('');
    expect(r.problems.map((p) => p.code)).toEqual(['bad_field']);
    expect(await readLevel(root, 'projects/p')).toEqual({ records: [], problems: [] });
  });

  it('refuses secrets in the body or header and does not echo them', async () => {
    const secret = 'ghp_' + 'a1B2c3D4e5'.repeat(4);
    const a = await writeRecord(root, 'projects/p', header, `token ${secret}`);
    const b = await writeRecord(root, 'projects/p', { ...header, summary: `key ${secret}` }, '');
    for (const r of [a, b]) {
      expect(r.problems.map((p) => p.code)).toEqual(['secret']);
      expect(JSON.stringify(r)).not.toContain(secret);
    }
    expect(await readdir(root)).toEqual([]);
  });

  it('never writes outside the root', async () => {
    const outside = join(root, '..', 'krama-escape-check');
    for (const dir of ['..', '../x', 'a/../../x', '/tmp/x', 'C:\\x', 'a\\..\\..\\x', '']) {
      const r = await writeRecord(root, dir, header, '');
      expect(r.problems.map((p) => p.code)).toContain('bad_path');
      expect(r.path).toBe('');
    }
    for (const id of ['../evil', 'a/b', 'a\\b', '..']) {
      const r = await writeRecord(root, 'projects/p', { ...header, id }, '');
      expect(r.problems.map((p) => p.code)).toContain('bad_path');
    }
    expect(await readdir(root)).toEqual([]);
    await expect(readdir(outside)).rejects.toThrow();
  });
});
