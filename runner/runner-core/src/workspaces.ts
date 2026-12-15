import { execFile } from 'node:child_process';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { RunnerError } from './errors.js';

/** The same rule the agent runtime applies to the names it puts in a workspace path. */
const SAFE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** Names Windows opens as devices whatever the directory and extension. */
export const WINDOWS_DEVICE =
  /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * The id the protocol gives a workspace (`workspace.list`, `RunnerAgent.workspaceId`): `shared` for
 * `<root>/runs/<run>/shared`, or the agent's directory name for `<root>/runs/<run>/agents/<id>`. `undefined` for a path
 * that is neither (outside the root, or somewhere else in it).
 */
export function workspaceIdOf(root: string, path: string): string | undefined {
  const parts = relative(root, path).split(sep);
  if (parts[0] !== 'runs' || !parts[1]) return undefined;
  if (parts.length === 3 && parts[2] === 'shared') return 'shared';
  if (parts.length === 4 && parts[2] === 'agents' && SAFE.test(parts[3]!)) return parts[3];
  return undefined;
}

export interface WorkspaceLimits {
  /** Most entries one directory listing returns. Default 5000. */
  maxTreeEntries: number;
  /** Most bytes one answer holds before it is cut (a frame of the link is 1 MiB, and JSON escapes). Default 600 KB. */
  maxAnswerBytes: number;
  /** Most bytes of a diff. Default 384 KiB. */
  maxDiffBytes: number;
  /** Most bytes one read returns. The protocol allows 512 KiB; default 256 KiB. */
  maxReadBytes: number;
  gitTimeoutMs: number;
}

export const DEFAULT_WORKSPACE_LIMITS: WorkspaceLimits = {
  maxTreeEntries: 5000,
  maxAnswerBytes: 600_000,
  maxDiffBytes: 384 * 1024,
  maxReadBytes: 256 * 1024,
  gitTimeoutMs: 10_000,
};

export interface WorkspaceFilesOptions {
  /** The directory the runtime keeps workspaces under: `runs/<runId>/shared` and `runs/<runId>/agents/<id>`. */
  root: string;
  /** The agents this runner started for a run, to say which of them work in which workspace. */
  agentsOf: (runId: string) => { id: string; workspacePath?: string | undefined }[];
  limits?: Partial<WorkspaceLimits>;
  /** The platform, for the rules about names (tests). Default: this machine's. */
  platform?: NodeJS.Platform;
}

export type TreeEntry = { name: string; path: string; type: 'file' | 'dir'; size?: number };
export type GitFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';

/**
 * What a runner shows of an agent's workspace to the control plane (ADR-0035, `workspace.*`). The path in a request is
 * untrusted: it stays relative, has no `..`, drive letter, device name or stream suffix, and the real location, after
 * following links, must still be inside the workspace. Answers are bounded so that one never fills a link frame.
 */
export class WorkspaceFiles {
  private readonly root: string;
  private readonly limits: WorkspaceLimits;
  private readonly windows: boolean;

  constructor(private readonly o: WorkspaceFilesOptions) {
    this.root = o.root;
    this.limits = { ...DEFAULT_WORKSPACE_LIMITS, ...(o.limits ?? {}) };
    this.windows = (o.platform ?? process.platform) === 'win32';
  }

  /** The workspaces of a run on this machine: the shared one, and one private directory per agent that had its own. */
  async list(
    runId: string,
  ): Promise<{ id: string; mode: 'isolated' | 'shared'; agents: string[] }[]> {
    const base = this.runDir(runId);
    const agents = this.o.agentsOf(runId);
    const out: { id: string; mode: 'isolated' | 'shared'; agents: string[] }[] = [];
    const shared = join(base, 'shared');
    if (await isDir(shared))
      out.push({
        id: 'shared',
        mode: 'shared',
        agents: agents
          .filter((a) => a.workspacePath && samePath(a.workspacePath, shared))
          .map((a) => a.id),
      });
    let names: string[] = [];
    try {
      names = (await readdir(join(base, 'agents'), { withFileTypes: true }))
        .filter((e) => e.isDirectory() && SAFE.test(e.name))
        .map((e) => e.name)
        .sort();
    } catch {
      // no private workspaces
    }
    for (const name of names) out.push({ id: name, mode: 'isolated', agents: [name] });
    return out;
  }

  async tree(
    runId: string,
    workspaceId: string,
    rel: string,
  ): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const root = await this.workspaceDir(runId, workspaceId);
    const realRoot = await realpath(root);
    const dir = await this.inside(root, rel);
    if (!(await isDir(dir))) throw new RunnerError('invalid_params', 'The path is not a directory');
    const prefix = this.relative(realRoot, dir);
    const names = await readdir(dir, { withFileTypes: true });
    const entries: TreeEntry[] = [];
    let truncated = false;
    let bytes = 0;
    for (const e of names) {
      if (e.name === '.git') continue; // repository internals are not what a person browses
      if (entries.length >= this.limits.maxTreeEntries) {
        truncated = true;
        break;
      }
      const path = prefix ? `${prefix}/${e.name}` : e.name;
      try {
        // A link is shown only when it resolves to something inside the workspace.
        const target = await this.inside(root, path);
        const s = await stat(target);
        const entry: TreeEntry = s.isDirectory()
          ? { name: e.name, path, type: 'dir' }
          : { name: e.name, path, type: 'file', size: s.size };
        bytes += JSON.stringify(entry).length + 1;
        if (bytes > this.limits.maxAnswerBytes) {
          truncated = true;
          break;
        }
        entries.push(entry);
      } catch {
        // vanished, or leads out of the workspace
      }
    }
    entries.sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1,
    );
    return { entries, truncated };
  }

  /** At most `maxBytes` (and no more than the limit) of a file from `offset`. */
  async read(
    runId: string,
    workspaceId: string,
    rel: string,
    offset: number,
    maxBytes: number,
  ): Promise<{
    sizeBytes: number;
    offset: number;
    data: string;
    eof: boolean;
    modifiedAt: string;
  }> {
    if (rel === '') throw new RunnerError('invalid_params', 'The path is not a file');
    const real = await this.inside(await this.workspaceDir(runId, workspaceId), rel);
    const s = await stat(real);
    if (!s.isFile()) throw new RunnerError('invalid_params', 'The path is not a file');
    const want = Math.max(0, Math.min(maxBytes, this.limits.maxReadBytes, s.size - offset));
    const buf = Buffer.alloc(want);
    let got = 0;
    if (want > 0) {
      const fh = await open(real, 'r');
      try {
        while (got < want) {
          const r = await fh.read(buf, got, want - got, offset + got);
          if (r.bytesRead === 0) break;
          got += r.bytesRead;
        }
      } finally {
        await fh.close();
      }
    }
    return {
      sizeBytes: s.size,
      offset,
      data: buf.subarray(0, got).toString('base64'),
      eof: offset + got >= s.size,
      modifiedAt: new Date(Math.floor(s.mtimeMs)).toISOString(),
    };
  }

  async gitStatus(
    runId: string,
    workspaceId: string,
  ): Promise<{ branch?: string; files: { path: string; status: GitFileStatus }[] }> {
    const dir = await this.workspaceDir(runId, workspaceId);
    if (!(await isRepo(dir))) return { files: [] };
    const res = await git(dir, ['status', '--porcelain=v1', '-z', '--branch'], this.limits);
    if (!res.ok) return { files: [] };
    const parsed = parseGitStatus(res.stdout);
    // Never more than a frame holds: a change list that long is not for reading in a browser.
    let bytes = 0;
    const files = parsed.files.filter(
      (f) => (bytes += f.path.length + 40) <= this.limits.maxAnswerBytes,
    );
    return { ...(parsed.branch ? { branch: parsed.branch } : {}), files };
  }

  async diff(
    runId: string,
    workspaceId: string,
    base: string | undefined,
  ): Promise<{ base: string; diff: string; truncated: boolean }> {
    if (base !== undefined && (!REF.test(base) || base.startsWith('-')))
      throw new RunnerError('invalid_params', 'The base is not a valid reference');
    const dir = await this.workspaceDir(runId, workspaceId);
    const against = base ?? 'HEAD';
    if (!(await isRepo(dir))) return { base: against, diff: '', truncated: false };
    const res = await git(
      dir,
      ['diff', '--no-color', '--no-ext-diff', '--no-textconv', against, '--'],
      this.limits,
    );
    if (res.ok) return { base: against, diff: res.stdout, truncated: false };
    if (res.tooLarge) return { base: against, diff: '', truncated: true };
    // No such base, or no commits yet: there is nothing to compare against.
    return { base: against, diff: '', truncated: false };
  }

  // ---- paths -----------------------------------------------------------------

  private runDir(runId: string): string {
    if (!SAFE.test(runId)) throw new RunnerError('not_found', 'No such run here');
    return join(this.root, 'runs', runId);
  }

  private async workspaceDir(runId: string, workspaceId: string): Promise<string> {
    const base = this.runDir(runId);
    if (!SAFE.test(workspaceId)) throw new RunnerError('not_found', 'No such workspace');
    const dir = workspaceId === 'shared' ? join(base, 'shared') : join(base, 'agents', workspaceId);
    if (!(await isDir(dir))) throw new RunnerError('not_found', 'No such workspace');
    return dir;
  }

  /** Refuses a path that cannot be a plain relative path inside a workspace, before any file is touched. */
  private checkPath(rel: string): void {
    if (rel.includes('\0') || rel.length > 4096)
      throw new RunnerError('invalid_params', 'The path is not valid');
    if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('\\') || rel.startsWith('/'))
      throw new RunnerError('invalid_params', 'The path must be relative to the workspace');
    if (rel.includes('\\'))
      throw new RunnerError('invalid_params', 'Use forward slashes in a workspace path');
    for (const part of rel.split('/')) {
      if (part === '..') throw new RunnerError('forbidden', 'The path leaves the workspace');
      // Windows opens `name:stream` as an alternate data stream and `con`, `nul`, ... as devices.
      if (this.windows && (part.includes(':') || WINDOWS_DEVICE.test(part.replace(/[ .]+$/, ''))))
        throw new RunnerError('invalid_params', 'The path is not valid on this machine');
    }
  }

  /**
   * The real location of a path inside a workspace. The path is untrusted (a query, and the files an agent left behind):
   * after following links the location must still be inside the workspace.
   */
  private async inside(root: string, rel: string): Promise<string> {
    this.checkPath(rel);
    const realRoot = await realpath(root);
    let real: string;
    try {
      real = await realpath(join(realRoot, ...rel.split('/').filter(Boolean)));
    } catch {
      throw new RunnerError('not_found', 'No such path');
    }
    if (!contains(realRoot, real, this.windows))
      throw new RunnerError('forbidden', 'The path leaves the workspace');
    return real;
  }

  private relative(realRoot: string, dir: string): string {
    return dir === realRoot ? '' : relative(realRoot, dir).split(sep).join('/');
  }
}

/** Whether `child` is `root` or below it, comparing as the file system does (Windows ignores case). */
function contains(root: string, child: string, windows: boolean): boolean {
  const r = relative(windows ? root.toLowerCase() : root, windows ? child.toLowerCase() : child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

const samePath = (a: string, b: string): boolean =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

const isDir = async (p: string): Promise<boolean> => {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
};

// ---- git -------------------------------------------------------------------

type GitResult = { ok: true; stdout: string } | { ok: false; tooLarge: boolean };

/**
 * Runs git in a workspace. The directory belongs to an agent, so nothing from its repository configuration may run:
 * no filesystem monitor, no external diff or text conversion, no pager, and no prompts.
 */
function git(dir: string, args: string[], limits: WorkspaceLimits): Promise<GitResult> {
  return new Promise((done) => {
    execFile(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', ...args],
      {
        cwd: dir,
        timeout: limits.gitTimeoutMs,
        maxBuffer: limits.maxDiffBytes,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
      },
      (err, stdout) => {
        if (!err) return done({ ok: true, stdout });
        const code = (err as NodeJS.ErrnoException).code;
        done({ ok: false, tooLarge: code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
      },
    );
  });
}

/** Only a workspace that is itself a repository counts: a parent directory's repository says nothing about it. */
const isRepo = (dir: string): Promise<boolean> =>
  stat(join(dir, '.git')).then(
    () => true,
    () => false,
  );

const REF = /^[A-Za-z0-9._/~^@{}-]{1,200}$/;

export function parseGitStatus(out: string): {
  branch?: string;
  files: { path: string; status: GitFileStatus }[];
} {
  const parts = out.split('\0');
  let branch: string | undefined;
  const files: { path: string; status: GitFileStatus }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p === '') continue;
    if (p.startsWith('## ')) {
      const text = p.slice(3);
      if (text.startsWith('No commits yet on ')) branch = text.slice('No commits yet on '.length);
      else if (!text.startsWith('HEAD (no branch)')) branch = text.split(/\.\.\.| /)[0];
      continue;
    }
    const xy = p.slice(0, 2);
    const path = p.slice(3);
    const kind = (c: string) => xy.includes(c);
    const status: GitFileStatus =
      xy === '??'
        ? 'untracked'
        : kind('R') || kind('C')
          ? 'renamed'
          : kind('D')
            ? 'deleted'
            : kind('A')
              ? 'added'
              : 'modified';
    if (status === 'renamed') i++; // the original name follows as its own entry
    files.push({ path, status });
  }
  return { ...(branch ? { branch } : {}), files };
}
