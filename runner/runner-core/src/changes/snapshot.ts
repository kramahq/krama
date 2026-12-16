import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** One regular file of a workspace as it was when it was looked at. */
export interface FileEntry {
  size: number;
  mtimeMs: number;
  /** sha256 of the content. Absent for a file too large to be worth reading (`maxHashBytes`): size and time then stand for it. */
  sha256?: string;
}

/** A workspace at one moment. */
export interface Snapshot {
  /** How its files were found: listed by git (so `.gitignore` applies), or by walking the folder. */
  method: 'git' | 'snapshot';
  files: Map<string, FileEntry>;
  /** The commit it was on, for a git workspace that has one. */
  head?: string;
  /** More files than the scan limit: what is here is a part, so it must not be compared. */
  incomplete: boolean;
  at: number;
}

export interface SnapshotOptions {
  /** The snapshot before this one: a file with the same size and time is not read again. */
  previous?: Snapshot | undefined;
  /** Most files looked at. Default 100 000. */
  maxFiles?: number;
  /** Files above this are not read; their size and time stand for them. Default 256 MiB. */
  maxHashBytes?: number;
  /** Files up to this size are handed to `keep` as they are read (to remember what they said). */
  cacheBytes?: number;
  keep?: (sha256: string, bytes: Buffer) => void;
  gitTimeoutMs?: number;
  /** Directories never entered when walking a folder that is not a repository. */
  skipDirs?: readonly string[];
  signal?: AbortSignal;
}

const DEFAULTS = { maxFiles: 100_000, maxHashBytes: 256 * 1024 * 1024, gitTimeoutMs: 20_000 };
const SKIP_DIRS = ['.git', 'node_modules'];

/**
 * Runs git in an agent's workspace. The directory belongs to the agent, so nothing from its repository configuration may
 * run: no filesystem monitor, no pager, no external diff, no text conversion, no prompts. Only commands that never run a
 * filter or a hook are used here (`ls-files`, `rev-parse`, `cat-file`).
 */
export function runGit(
  dir: string,
  args: string[],
  o: { timeoutMs?: number; maxBuffer?: number; signal?: AbortSignal } = {},
): Promise<{ ok: true; stdout: Buffer } | { ok: false; tooLarge: boolean }> {
  return new Promise((done) => {
    execFile(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', ...args],
      {
        cwd: dir,
        timeout: o.timeoutMs ?? DEFAULTS.gitTimeoutMs,
        maxBuffer: o.maxBuffer ?? 64 * 1024 * 1024,
        encoding: 'buffer',
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
        ...(o.signal ? { signal: o.signal } : {}),
      },
      (err, stdout) => {
        if (!err) return done({ ok: true, stdout });
        done({
          ok: false,
          tooLarge: (err as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        });
      },
    );
  });
}

/** Only a workspace that is itself a repository counts: a parent directory's repository says nothing about it. */
export const isRepository = (dir: string): Promise<boolean> =>
  stat(join(dir, '.git')).then(
    () => true,
    () => false,
  );

/** The paths git knows or would add (tracked, and untracked but not ignored), relative to `dir`, with `/`. */
async function gitPaths(dir: string, o: SnapshotOptions): Promise<string[] | undefined> {
  const r = await runGit(dir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    timeoutMs: o.gitTimeoutMs ?? DEFAULTS.gitTimeoutMs,
    ...(o.signal ? { signal: o.signal } : {}),
  });
  if (!r.ok) return undefined;
  return [...new Set(r.stdout.toString('utf8').split('\0').filter(Boolean))];
}

export async function gitHead(dir: string): Promise<string | undefined> {
  const r = await runGit(dir, ['rev-parse', '--verify', '-q', 'HEAD']);
  const head = r.ok ? r.stdout.toString('utf8').trim() : '';
  return /^[0-9a-f]{40,64}$/.test(head) ? head : undefined;
}

/** The content of a file in a commit, if it is no larger than `maxBytes`. */
export async function gitBlobAt(
  dir: string,
  commit: string,
  path: string,
  maxBytes: number,
): Promise<Buffer | undefined> {
  if (!/^[0-9a-f]{40,64}$/.test(commit) || path.includes('\0')) return undefined;
  const r = await runGit(dir, ['cat-file', 'blob', `${commit}:${path}`], { maxBuffer: maxBytes });
  return r.ok ? r.stdout : undefined;
}

async function walk(dir: string, o: SnapshotOptions, limit: number): Promise<string[] | undefined> {
  const skip = new Set(o.skipDirs ?? SKIP_DIRS);
  const out: string[] = [];
  const queue = [''];
  while (queue.length) {
    const rel = queue.shift()!;
    let entries;
    try {
      entries = await readdir(join(dir, rel), { withFileTypes: true });
    } catch {
      continue; // vanished
    }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      // A link is never followed: where it leads is not this workspace.
      if (e.isDirectory()) {
        if (!skip.has(e.name)) queue.push(p);
      } else if (e.isFile()) {
        out.push(p);
        if (out.length > limit) return undefined;
      }
    }
  }
  return out;
}

function hashStream(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('data', (c) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

/** Reads a file whole, if it is still `size` bytes or less when opened; `undefined` when it is not readable. */
export async function readWhole(path: string, maxBytes: number): Promise<Buffer | undefined> {
  let fh;
  try {
    fh = await open(path, 'r');
    const s = await fh.stat();
    if (!s.isFile() || s.size > maxBytes) return undefined;
    const buf = Buffer.alloc(s.size);
    let got = 0;
    while (got < s.size) {
      const r = await fh.read(buf, got, s.size - got, got);
      if (r.bytesRead === 0) break;
      got += r.bytesRead;
    }
    return buf.subarray(0, got);
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
export const sha256Of = sha;

/**
 * Looks at every file of a workspace: its size, time and the sha256 of its content. A file whose size and time are those
 * of `previous` is not read again. With `git` available and the folder a repository, git lists the files, so ignored files
 * (`node_modules`, build output) are not walked; any other folder is walked, never following a link and skipping `.git`
 * and `node_modules`.
 */
export async function takeSnapshot(dir: string, o: SnapshotOptions = {}): Promise<Snapshot> {
  const maxFiles = o.maxFiles ?? DEFAULTS.maxFiles;
  const maxHash = o.maxHashBytes ?? DEFAULTS.maxHashBytes;
  const repo = await isRepository(dir);
  const listed = repo ? await gitPaths(dir, o) : undefined;
  const method: Snapshot['method'] = listed ? 'git' : 'snapshot';
  const head = listed ? await gitHead(dir) : undefined;
  const paths = listed ?? (await walk(dir, o, maxFiles));
  const files = new Map<string, FileEntry>();
  if (!paths || paths.length > maxFiles)
    return { method, files, ...(head ? { head } : {}), incomplete: true, at: Date.now() };

  const queue = [...paths];
  const work = async (): Promise<void> => {
    for (let p = queue.pop(); p !== undefined; p = queue.pop()) {
      if (o.signal?.aborted) return;
      const full = join(dir, ...p.split('/'));
      let s;
      try {
        s = await lstat(full);
      } catch {
        continue; // listed by git, deleted in the working tree
      }
      if (!s.isFile()) continue;
      const before = o.previous?.files.get(p);
      if (before && before.size === s.size && before.mtimeMs === s.mtimeMs) {
        files.set(p, before);
        continue;
      }
      const entry: FileEntry = { size: s.size, mtimeMs: s.mtimeMs };
      try {
        if (s.size <= maxHash) {
          if (o.keep && s.size <= (o.cacheBytes ?? 0)) {
            const buf = await readWhole(full, o.cacheBytes!);
            if (buf) {
              entry.sha256 = sha(buf);
              o.keep(entry.sha256, buf);
            } else entry.sha256 = await hashStream(full);
          } else entry.sha256 = await hashStream(full);
        }
      } catch {
        continue; // vanished while it was read
      }
      files.set(p, entry);
    }
  };
  await Promise.all(Array.from({ length: 8 }, work));
  return { method, files, ...(head ? { head } : {}), incomplete: false, at: Date.now() };
}

/** Not text: a NUL byte in the first 8000 bytes (as git decides), or bytes that are not UTF-8. */
export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}
