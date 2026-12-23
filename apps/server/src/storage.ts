import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rmdir,
  stat,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { ORG_LOCAL, type OrgId } from '@kramahq/contract';
import { requireOrgId } from '@kramahq/engine';
import { copyFilesToStorage, type ObjectStorage } from '@kramahq/object-store';

/**
 * Where an organisation's files live (ADR-0036): everything outside the database that belongs to an organisation is
 * under `<home>/orgs/<orgId>/`, and nothing there is shared with another organisation.
 *
 *   orgs/<orgId>/artifacts/    artifact bytes, content-addressed
 *   orgs/<orgId>/audit-blobs/  audit and transcript bodies, content-addressed
 *   orgs/<orgId>/packs/        the registry of installed packs
 *   orgs/<orgId>/agent-pool/   the registry of installed agent definitions
 *   orgs/<orgId>/sources/      git mirrors, pinned work trees and the lock file
 *   orgs/<orgId>/snapshots/    what was saved of hibernated runs, until each is put back (ADR-0035)
 *   orgs/<orgId>/studio/       the packs its people make here: one git repository each (ADR-0015, ADR-0022)
 *   orgs/<orgId>/git-home/     the repositories its people's agents and packs are kept in: the settings, and a clone of each
 *
 * What is not an organisation's own stays where it was: the database (`db/`, `audit-db/`) holds every organisation under
 * row-level security, and `agents-data/` is the agent runtime's.
 */
export const ORG_STORES = ['artifacts', 'audit-blobs', 'packs', 'agent-pool', 'sources'] as const;
export type OrgStore = (typeof ORG_STORES)[number];

/** The directory of one organisation. The id is checked, so it can name nothing outside `<home>/orgs`. */
export function orgDir(home: string, orgId: OrgId): string {
  return join(home, 'orgs', requireOrgId(orgId));
}

/**
 * Where what was saved of an organisation's hibernated runs is kept. It is not one of `ORG_STORES`: those are the kinds a
 * server had before organisations had places of their own, and snapshots never lived anywhere else.
 */
export function orgSnapshotsPath(home: string, orgId: OrgId): string {
  return join(orgDir(home, orgId), 'snapshots');
}

/** Where the packs an organisation's people make are kept, each a git repository of its own. */
export function orgStudioPath(home: string, orgId: OrgId): string {
  return join(orgDir(home, orgId), 'studio');
}

/** Where an organisation's git home is kept: which repositories it names, and the clone Krama keeps of each. */
export function orgGitHomePath(home: string, orgId: OrgId): string {
  return join(orgDir(home, orgId), 'git-home');
}

/** The directory of one kind of an organisation's files. */
export function orgStorePath(home: string, orgId: OrgId, store: OrgStore): string {
  return join(orgDir(home, orgId), store);
}

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const isDir = (path: string): Promise<boolean> =>
  stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );

/** Whether two paths are files with the same bytes. */
async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [sa, sb] = await Promise.all([stat(a), stat(b)]);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
    const [ba, bb] = await Promise.all([readFile(a), readFile(b)]);
    return ba.equals(bb);
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Windows can briefly refuse a rename (`EBUSY`/`EPERM`, antivirus, indexers): retry with backoff. */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 8 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw e;
      await sleep(25 * (i + 1));
    }
  }
}

/**
 * Moves what is in `from` into `to`, one entry at a time: an entry `to` lacks is renamed over; a folder both have is merged
 * the same way. A file both have is left where it is and reported as a conflict (a blob has the same bytes wherever its
 * hash puts it, so it is only ever a registry or lock file that can differ, and nothing here picks which to keep).
 */
async function mergeInto(from: string, to: string, conflicts: string[]): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const name of await readdir(from)) {
    const src = join(from, name);
    const dest = join(to, name);
    if (!(await exists(dest))) await renameRetry(src, dest);
    else if ((await isDir(src)) && (await isDir(dest))) await mergeInto(src, dest, conflicts);
    else if (await sameFile(src, dest))
      await unlink(src); // a content-addressed duplicate: one copy is enough
    else conflicts.push(src);
  }
  if ((await readdir(from)).length === 0) await rmdir(from);
}

/**
 * Git records where a work tree and its mirror are in two small files, as absolute paths. Moving the `sources` folder
 * leaves both pointing at the old place, so they are rewritten to the new one. The rewrite keys on the tail of the path
 * (`mirrors/<name>.git/worktrees/<n>`, `worktrees/<sha>/.git`), which is the same wherever the folder was, and changes
 * nothing that already points where it should.
 */
export async function repairWorktreeLinks(sourcesRoot: string): Promise<number> {
  let fixed = 0;
  const slashes = (p: string) => p.replace(/\\/g, '/');
  const root = slashes(sourcesRoot);
  const rewrite = async (file: string, make: (text: string) => string | undefined) => {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return;
    }
    const next = make(text);
    if (next !== undefined && next !== text) {
      // A pinned work tree is read-only, and its link file with it.
      const { mode } = await stat(file);
      await chmod(file, mode | 0o200);
      try {
        // Opened for update and not created anew: Windows refuses to re-create a hidden file such as `.git`.
        const fh = await open(file, 'r+');
        try {
          await fh.truncate(0);
          await fh.write(next, 0);
        } finally {
          await fh.close();
        }
      } finally {
        await chmod(file, mode);
      }
      fixed++;
    }
  };
  // `<worktrees>/<sha>/.git` is `gitdir: <root>/mirrors/<mirror>.git/worktrees/<name>`
  const trees = join(sourcesRoot, 'worktrees');
  for (const sha of await readdir(trees).catch(() => [] as string[]))
    await rewrite(join(trees, sha, '.git'), (text) => {
      const m =
        /^gitdir:\s*.*?[/\\](mirrors[/\\][^/\\\r\n]+\.git[/\\]worktrees[/\\][^/\\\r\n]+?)\s*$/m.exec(
          text,
        );
      return m ? `gitdir: ${root}/${slashes(m[1]!)}\n` : undefined;
    });
  // `<mirror>/worktrees/<name>/gitdir` is `<root>/worktrees/<sha>/.git`
  const mirrors = join(sourcesRoot, 'mirrors');
  for (const mirror of await readdir(mirrors).catch(() => [] as string[]))
    for (const name of await readdir(join(mirrors, mirror, 'worktrees')).catch(
      () => [] as string[],
    ))
      await rewrite(join(mirrors, mirror, 'worktrees', name, 'gitdir'), (text) => {
        const m = /(worktrees[/\\][0-9a-fA-F]+[/\\]\.git)\s*$/.exec(text.trim());
        return m ? `${root}/${slashes(m[1]!)}\n` : undefined;
      });
  return fixed;
}

export interface StorageMigration {
  /** Folders (or entries of folders) moved into `org_local`'s place. */
  moved: OrgStore[];
  /** Files both the old place and the new one had; the old one was left where it was. */
  conflicts: string[];
  /** Git work-tree links that were rewritten. */
  repaired: number;
}

/**
 * Moves what a server kept before organisations had places of their own (`<home>/artifacts`, `audit-blobs`, `packs`,
 * `agent-pool`, `sources`) into the built-in organisation's (`<home>/orgs/org_local/...`), so a local install keeps all it
 * had. Run at start-up, before anything opens those folders. It renames, never copies or deletes, so it is quick and loses
 * nothing; and it is safe to run again (after a crash half way, or on every start): what is already moved is not there to
 * move, and what is left is moved the same way.
 */
export async function migrateLocalStorage(home: string): Promise<StorageMigration> {
  const out: StorageMigration = { moved: [], conflicts: [], repaired: 0 };
  for (const store of ORG_STORES) {
    const old = join(home, store);
    if (!(await isDir(old))) continue;
    await mergeInto(old, orgStorePath(home, ORG_LOCAL, store), out.conflicts);
    out.moved.push(store);
  }
  const sources = orgStorePath(home, ORG_LOCAL, 'sources');
  if (await isDir(sources)) out.repaired = await repairWorktreeLinks(sources);
  return out;
}

/**
 * Copies what a server kept in files into the object storage it is now given, once: a note in the home says where it went,
 * so later starts do not look at every file again. The files stay. A start without object storage removes the note, since
 * files are written again from then on and would have to be copied too. Run after `migrateLocalStorage`.
 */
export async function moveToObjectStorage(
  home: string,
  storage: ObjectStorage | undefined,
): Promise<{ copied: number; skipped: number } | undefined> {
  const note = join(home, 'object-storage.json');
  if (!storage) {
    await rm(note, { force: true });
    return undefined;
  }
  const was = await readFile(note, 'utf8').then(
    (t) => (JSON.parse(t) as { location?: string }).location,
    (e: unknown) => {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    },
  );
  if (was === storage.location) return undefined;
  const done = await copyFilesToStorage(home, storage);
  await mkdir(home, { recursive: true });
  await writeFile(note, `${JSON.stringify({ location: storage.location, ...done }, null, 2)}\n`);
  return done;
}
