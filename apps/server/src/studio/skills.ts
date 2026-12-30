import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import type { FindStudioSkills, FoundStudioSkills, StudioChange } from '@kramahq/contract';
import { readSkill, skillNameOf } from '@kramahq/builder';
import { redactUrls, type Sources } from '@kramahq/git';
import { StudioError } from './error.js';

/*
 * Skills of other people's repositories, read to be copied into a pack. A copy, because a pack is allowed for what it
 * holds: a skill fetched when an agent starts could be another one by then, and a sandbox may reach no repository at all.
 */

type SkillFolder = Extract<StudioChange, { op: 'addSkillFolder' }>;

/** What one skill may hold. More than that is a repository with a skill in it, not a skill. */
const MAX_FILES = 200;
const MAX_BYTES = 6 * 1024 * 1024;
/** How many skills are listed, and how many folders are looked into to find them. */
const MAX_LISTED = 100;
const MAX_FOLDERS = 2000;
/** Skills sit near the top: `skills/pdf`, `plugins/office/skills/pdf`. */
const MAX_DEPTH = 5;

/** The address of a repository as git takes it: `owner/repo` is one on GitHub. */
export const repositoryUrl = (typed: string): string => {
  const url = typed.trim();
  return /^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/.test(url) ? `https://github.com/${url}` : url;
};

interface Files {
  files: { path: string; size: number }[];
  tooMuch: boolean;
}

/** The files of a folder. Links are left out: what they lead to is not part of the skill. */
async function filesUnder(dir: string): Promise<Files> {
  const files: Files['files'] = [];
  let bytes = 0;
  const walk = async (at: string): Promise<boolean> => {
    const entries = await readdir(join(dir, at), { withFileTypes: true });
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name === '.git') continue;
      const path = at ? `${at}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!(await walk(path))) return false;
      } else if (e.isFile()) {
        const { size } = await lstat(join(dir, path));
        files.push({ path, size });
        bytes += size;
        if (files.length > MAX_FILES || bytes > MAX_BYTES) return false;
      }
    }
    return true;
  };
  return { tooMuch: !(await walk('')), files };
}

const TOO_MUCH = `it is too big to copy: a skill holds at most ${MAX_FILES} files and ${MAX_BYTES / 1024 / 1024} MB`;

const invalid = (field: string, message: string): StudioError =>
  new StudioError('invalid', message, [{ field, message }]);

/** The commits that were read for one request, so that ten skills of a repository do not fetch it ten times. */
export type Looked = Map<string, string>;

/** A repository at a commit, or a reason in words a person can act on. */
async function look(
  sources: Sources,
  from: { git: string; ref: string; path: string },
  looked: Looked = new Map(),
): Promise<{ url: string; path: string; dir: string; sha: string }> {
  const path = from.path.trim().replace(/^\/+|\/+$/g, '');
  if (path.includes('\\') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..'))
    throw invalid('path', 'Name a folder inside the repository, with forward slashes');
  const url = repositoryUrl(from.git);
  // git would take either as an option of its own.
  if (url.startsWith('-') || from.ref.startsWith('-'))
    throw invalid('git', 'That is not the address of a repository');
  try {
    const key = JSON.stringify([url, from.ref]);
    const known = looked.get(key);
    if (known) return { url, path, sha: known, dir: await sources.at({ url, path }, known) };
    const { dir, sha } = await sources.peek({ url, ref: from.ref, path });
    looked.set(key, sha);
    return { url, path, dir, sha };
  } catch (e) {
    throw invalid(
      'git',
      `${redactUrls(url)} could not be read: ${redactUrls((e as Error).message)}`,
    );
  }
}

/** The skill folders of a repository, nearest the top first. A skill's own folders are not looked into. */
export async function findSkills(
  sources: Sources,
  q: FindStudioSkills,
): Promise<FoundStudioSkills> {
  const at = await look(sources, { git: q.git, ref: q.ref?.trim() || 'HEAD', path: q.path ?? '' });
  const skills: FoundStudioSkills['skills'] = [];
  let level = [''];
  let looked = 0;
  let more = false;
  for (let depth = 0; depth <= MAX_DEPTH && level.length && !more; depth++) {
    const next: string[] = [];
    for (const rel of level) {
      if (skills.length >= MAX_LISTED || ++looked > MAX_FOLDERS) {
        more = true;
        break;
      }
      const dir = join(at.dir, rel);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => {
        throw invalid('path', `There is no folder ${at.path || rel} in ${redactUrls(at.url)}`);
      });
      if (entries.some((e) => e.isFile() && e.name === 'SKILL.md')) {
        const read = readSkill(await readFile(join(dir, 'SKILL.md'), 'utf8'));
        const { files, tooMuch } = await filesUnder(dir);
        const path = posix.join(at.path, rel).replace(/^\.$/, '');
        const problem = 'problem' in read ? read.problem : tooMuch ? TOO_MUCH : undefined;
        skills.push({
          path,
          name: skillNameOf({ git: at.url, path }) || basename(at.url),
          description: 'problem' in read ? '' : read.description,
          files: files.length,
          scripts: files.some((f) => f.path.startsWith('scripts/')),
          ...(problem ? { problem } : {}),
        });
        continue;
      }
      for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1)))
        // A folder for a tool (`.claude/skills`) may hold skills; what was installed or built does not.
        if (e.isDirectory() && !['.git', 'node_modules', 'dist'].includes(e.name))
          next.push(rel ? `${rel}/${e.name}` : e.name);
    }
    level = next;
  }
  return { git: redactUrls(at.url), commit: at.sha, skills, more };
}

/** A skill of a repository as a change that carries its files. */
export async function copiedSkill(
  sources: Sources,
  change: Extract<StudioChange, { op: 'copySkill' }>,
  looked?: Looked,
): Promise<SkillFolder> {
  const at = await look(sources, change.from, looked);
  const where = at.path || 'the repository';
  const { files, tooMuch } = await filesUnder(at.dir).catch(() => {
    throw invalid('from', `There is no folder ${at.path} in ${redactUrls(at.url)}`);
  });
  if (!files.some((f) => f.path === 'SKILL.md'))
    throw invalid('from', `${where} is not a skill: it has no SKILL.md`);
  if (tooMuch) throw invalid('from', `${where} was not copied: ${TOO_MUCH}`);
  const name = change.name ?? skillNameOf({ git: at.url, path: at.path });
  if (!name) throw invalid('name', 'Give the skill a name');
  return {
    op: 'addSkillFolder',
    agent: change.agent,
    name,
    files: await Promise.all(
      files.map(async (f) => ({
        path: f.path,
        content: (await readFile(join(at.dir, f.path))).toString('base64'),
        encoding: 'base64' as const,
      })),
    ),
  };
}
