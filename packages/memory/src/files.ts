import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { DEFAULT_LEVELS, isSafeName } from './levels.js';
import { findSecrets, headerIssues, parseRecord, serializeRecord } from './record.js';
import type {
  MemoryContext,
  MemoryHeader,
  MemoryLevel,
  MemoryProblem,
  MemoryRecordFile,
} from './types.js';

/** The folder on disk for a relative `dir`, or undefined when it is not strictly inside `root`. */
function resolveInside(root: string, dir: string): string | undefined {
  if (
    dir === '' ||
    dir.includes('\\') ||
    dir.includes('\0') ||
    isAbsolute(dir) ||
    /^[A-Za-z]:/.test(dir)
  ) {
    return undefined;
  }
  if (dir.split('/').some((p) => p === '' || p === '.' || p === '..')) return undefined;
  const abs = resolve(root, dir);
  const rel = relative(resolve(root), abs);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return abs;
}

/** Reads the `*.md` files directly in `<root>/<dir>`. Sub-folders are other levels and are not entered. */
export async function readLevel(
  root: string,
  dir: string,
): Promise<{ records: MemoryRecordFile[]; problems: MemoryProblem[] }> {
  const records: MemoryRecordFile[] = [];
  const problems: MemoryProblem[] = [];
  const abs = resolveInside(root, dir);
  if (!abs) {
    problems.push({
      path: dir,
      code: 'bad_path',
      message: 'the folder must be a relative path inside the memory root',
    });
    return { records, problems };
  }
  let entries;
  try {
    entries = await readdir(abs, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { records, problems };
    throw e;
  }
  const names = entries
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const path = `${dir}/${name}`;
    const parsed = parseRecord(path, await readFile(resolve(abs, name), 'utf8'));
    if (parsed.record) records.push(parsed.record);
    problems.push(...parsed.problems);
  }
  return { records, problems };
}

/** Records of every level the context reaches, in level order (most general first). */
export async function readForContext(
  root: string,
  ctx: MemoryContext,
  levels: MemoryLevel[] = DEFAULT_LEVELS,
): Promise<{ records: { level: string; record: MemoryRecordFile }[]; problems: MemoryProblem[] }> {
  const records: { level: string; record: MemoryRecordFile }[] = [];
  const problems: MemoryProblem[] = [];
  // An unsafe name would otherwise just make its levels vanish, which looks like "no memory".
  for (const [key, value] of Object.entries(ctx)) {
    if (value !== undefined && !isSafeName(value)) {
      problems.push({
        path: `${key}:${String(value)}`,
        code: 'bad_path',
        message: `the ${key} name is not a safe folder name`,
      });
    }
  }
  for (const level of levels) {
    const dir = level.dir(ctx);
    if (dir === undefined) continue;
    const read = await readLevel(root, dir);
    for (const record of read.records) records.push({ level: level.name, record });
    problems.push(...read.problems);
  }
  return { records, problems };
}

/** Writes `<dir>/<id>.md` after checking the header and for credentials. Refuses, and writes nothing, on any problem. */
export async function writeRecord(
  root: string,
  dir: string,
  header: MemoryHeader,
  body: string,
): Promise<{ path: string; problems: MemoryProblem[] }> {
  const problems: MemoryProblem[] = [];
  const label = `${dir}/${String(header?.id)}.md`;
  const add = (code: MemoryProblem['code'], message: string) =>
    problems.push({ path: label, code, message });

  for (const issue of headerIssues(header)) add(issue.code, issue.message);
  const abs = resolveInside(root, dir);
  if (!abs) add('bad_path', 'the folder must be a relative path inside the memory root');
  // The id becomes the file name, so it must not carry folders.
  if (typeof header?.id === 'string' && header.id !== '' && !isSafeName(header.id)) {
    add('bad_path', 'the id must be a plain file name');
  }
  if (problems.length > 0 || !abs) return { path: '', problems };

  const text = serializeRecord(header, body);
  for (const s of findSecrets(text)) add('secret', `looks like a credential (${s}); remove it`);
  if (problems.length > 0) return { path: '', problems };

  const file = resolve(abs, `${header.id}.md`);
  await mkdir(abs, { recursive: true });
  // Write to a temp name then rename, so a reader never sees half a file.
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return { path: `${dir}/${header.id}.md`, problems };
}
