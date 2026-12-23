import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { once } from 'node:events';
import { dirname, join, resolve, sep } from 'node:path';
import { createGunzip, createGzip } from 'node:zlib';
import { INPUTS_DIR, type SnapshotPart } from '@kramahq/runner-protocol';
import { RunnerError } from './errors.js';

/**
 * Saving a run and putting it back (the `run.snapshot` feature, ADR-0035). A run's workspaces and its agents' session
 * files are written as **parts**: one archive per workspace and per set of session folders. The control plane keeps the
 * bytes and never looks inside; only a runner writes and reads them.
 *
 * The archive (`KRSNAP1`) is a gzip stream of records. A record is a four-byte length, that many bytes of JSON, and for
 * a file its content. Records are `root` (a folder the entries after it belong to), `dir`, `file`, `link` and `end`
 * (which carries the number of files, so a cut-off archive is refused). Entry paths are relative, with `/`.
 *
 * Unpacking never trusts the archive: a path that is absolute, has `..` or an empty segment is refused; each root is
 * unpacked into a new folder beside its place and moved there when whole; links are made last, so no entry is ever
 * written through one; and a root is a place this runner worked out itself (a workspace of the run, or a session
 * folder its own backend descriptor lists), never a path the archive or the control plane gave.
 */

const MAGIC = 'KRSNAP1';
const SAFE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_HEADER = 64 * 1024;

type Header =
  | { t: 'magic'; v: typeof MAGIC; backend?: string }
  | { t: 'root'; key: string }
  | { t: 'dir'; path: string; mode: number }
  | { t: 'file'; path: string; mode: number; size: number; mtimeMs: number }
  | { t: 'link'; path: string; target: string }
  | { t: 'end'; files: number };

/** A folder (or one file) that goes into a part, under the key it is found by again. */
export interface SnapshotRoot {
  /** `workspace`, or the descriptor's template of a session folder (`{home}/.claude/projects`). */
  key: string;
  /** Where it is on this machine. */
  path: string;
  /** Top-level names left out (the attached files, which are placed again when an agent starts). */
  skip?: readonly string[];
}

export interface SnapshotAgent {
  id: string;
  backend: string;
}

export interface RunSnapshotsOptions {
  /** Where parts are written before the control plane reads them, and where it is noted what was put back. */
  stagingDir: string;
  /** The folder every workspace lives under (`<root>/runs/<runId>/...`). */
  workspaceRoot: string;
  /** The folder each agent's own directory is in (`<agentsDir>/<agent id>`). */
  agentsDir: string;
  /** The home directory of the account the wrappers run as. */
  home: string;
  /** The session folders of a backend, as its descriptor on this runner lists them (`sessionState.paths`). */
  sessionPaths: (backend: string) => readonly string[] | undefined;
}

const TEMPLATE = /^\{(home|agentDir)\}((?:\/[A-Za-z0-9._-]+)+)$/;

/** Parts of runs on this machine: made, read in ranges, and put back. */
export class RunSnapshots {
  constructor(private readonly o: RunSnapshotsOptions) {}

  private dir(runId: string, snapshotId: string): string {
    if (!SAFE.test(runId) || !SAFE.test(snapshotId))
      throw new RunnerError('invalid_params', 'Not a run or snapshot id');
    return join(this.o.stagingDir, runId, snapshotId);
  }

  private runDir(runId: string): string {
    if (!SAFE.test(runId)) throw new RunnerError('invalid_params', 'Not a run id');
    return join(this.o.workspaceRoot, 'runs', runId);
  }

  /** Where a session template is on this machine, or `undefined` for one that is not a session folder of its own. */
  private sessionRoot(template: string, agentId?: string): string | undefined {
    const m = TEMPLATE.exec(template);
    if (!m || m[2]!.split('/').includes('..')) return undefined;
    if (m[1] === 'home') return agentId ? undefined : join(this.o.home, ...m[2]!.split('/'));
    return agentId ? join(this.o.agentsDir, agentId, ...m[2]!.split('/')) : undefined;
  }

  /** Where a workspace of the run is, by the name `workspace.list` gives it. */
  private workspaceRoot(runId: string, name: string): SnapshotRoot {
    if (!SAFE.test(name) || name.includes('..'))
      throw new RunnerError('invalid_params', `Not a workspace: ${name}`);
    return name === 'shared'
      ? { key: 'workspace', path: join(this.runDir(runId), 'shared'), skip: [INPUTS_DIR] }
      : { key: 'workspace', path: join(this.runDir(runId), 'agents', name) };
  }

  /**
   * The session folders of a backend on this machine, by the descriptor's own templates: the ones under the home
   * directory, or (with `agentId`) the ones under that agent's own directory.
   */
  private sessionRoots(backend: string, agentId?: string): SnapshotRoot[] {
    if (agentId !== undefined && !SAFE.test(agentId))
      throw new RunnerError('invalid_params', 'Not an agent id');
    return (this.o.sessionPaths(backend) ?? []).flatMap((t) => {
      const path = this.sessionRoot(t, agentId);
      return path ? [{ key: t, path }] : [];
    });
  }

  /**
   * Makes the parts of a run: its workspaces, and the session folders of the given agents' backends. Asked again with
   * the same id, it answers with what it made. Nothing may be running in those folders; the caller checks.
   */
  async take(
    runId: string,
    snapshotId: string,
    agents: readonly SnapshotAgent[],
    maxBytes: number,
  ): Promise<SnapshotPart[]> {
    const dir = this.dir(runId, snapshotId);
    const index = join(dir, 'parts.json');
    const made = await readFile(index, 'utf8').catch(() => undefined);
    if (made) return JSON.parse(made) as SnapshotPart[];
    // A part-made snapshot (the runner stopped half way) is started over.
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });

    const wanted: {
      id: string;
      kind: SnapshotPart['kind'];
      roots: SnapshotRoot[];
      backend?: string;
    }[] = [];
    const run = this.runDir(runId);
    if (await isDir(join(run, 'shared')))
      wanted.push({
        id: 'workspace.shared',
        kind: 'workspace',
        roots: [this.workspaceRoot(runId, 'shared')],
      });
    for (const name of await names(join(run, 'agents')))
      wanted.push({
        id: `workspace.${name}`,
        kind: 'workspace',
        roots: [this.workspaceRoot(runId, name)],
      });
    for (const backend of [...new Set(agents.map((a) => a.backend))].sort())
      wanted.push({
        id: `session.backend.${backend}`,
        kind: 'session',
        roots: this.sessionRoots(backend),
        backend,
      });
    for (const a of agents)
      wanted.push({
        id: `session.agent.${a.id}`,
        kind: 'session',
        roots: this.sessionRoots(a.backend, a.id),
        backend: a.backend,
      });

    const parts: SnapshotPart[] = [];
    let total = 0;
    try {
      for (const w of wanted) {
        const present: SnapshotRoot[] = [];
        for (const r of w.roots) if (await exists(r.path)) present.push(r);
        // A session folder that is not there yet has nothing to save; a workspace is saved even when empty.
        if (w.kind === 'session' && present.length === 0) continue;
        const file = join(dir, `${w.id}.krsnap`);
        const made = await pack(file, present, maxBytes - total, w.backend);
        total += made.sizeBytes;
        parts.push({ id: w.id, kind: w.kind, ...made });
      }
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    }
    const tmp = `${index}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(parts));
    await rename(tmp, index);
    return parts;
  }

  /** A range of a part made by `take`. */
  async read(
    runId: string,
    snapshotId: string,
    partId: string,
    offset: number,
    maxBytes: number,
  ): Promise<{ sizeBytes: number; offset: number; data: string; eof: boolean }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(partId) || partId.includes('..'))
      throw new RunnerError('invalid_params', 'Not a snapshot part');
    const file = join(this.dir(runId, snapshotId), `${partId}.krsnap`);
    const fh = await open(file, 'r').catch(() => undefined);
    if (!fh) throw new RunnerError('not_found', `No such part: ${partId}`);
    try {
      const { size } = await fh.stat();
      const length = Math.max(0, Math.min(maxBytes, size - offset));
      const buf = Buffer.alloc(length);
      const { bytesRead } = length ? await fh.read(buf, 0, length, offset) : { bytesRead: 0 };
      return {
        sizeBytes: size,
        offset,
        data: buf.subarray(0, bytesRead).toString('base64'),
        eof: offset + bytesRead >= size,
      };
    } finally {
      await fh.close();
    }
  }

  /**
   * Puts parts back. Each is fetched into the staging folder, checked against its size and hash, and unpacked where its
   * name says. A snapshot already put back here is left alone.
   */
  async restore(
    runId: string,
    snapshotId: string,
    parts: readonly SnapshotPart[],
    fetch: (part: SnapshotPart, offset: number) => Promise<{ data: Buffer; eof: boolean }>,
  ): Promise<{ restored: string[]; alreadyRestored: boolean }> {
    const dir = this.dir(runId, snapshotId);
    const marker = join(dir, 'restored.json');
    const ids = parts.map((p) => p.id);
    if (await this.wasRestored(runId, snapshotId)) return { restored: ids, alreadyRestored: true };
    await mkdir(dir, { recursive: true });
    for (const part of parts) {
      const file = join(dir, `${part.id}.fetched`);
      await download(file, part, fetch);
      try {
        await unpack(file, (key, backend) => this.placeOf(runId, part.id, key, backend));
      } finally {
        await rm(file, { force: true });
      }
    }
    const tmp = `${marker}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify({ snapshotId, parts: ids }));
    await rename(tmp, marker);
    return { restored: ids, alreadyRestored: false };
  }

  /**
   * Where a root of a part goes on this machine, or `undefined` when this runner has no place for it. The part's name
   * says which workspace or whose session files; for an agent's own session files the archive says which backend it
   * ran, and only a folder this runner's descriptor of that backend lists is a place.
   */
  private placeOf(
    runId: string,
    partId: string,
    key: string,
    backend: string | undefined,
  ): string | undefined {
    const [kind, scope, ...rest] = partId.split('.');
    if (kind === 'workspace')
      return key === 'workspace'
        ? this.workspaceRoot(runId, [scope, ...rest].join('.')).path
        : undefined;
    if (kind !== 'session') return undefined;
    const roots =
      scope === 'backend'
        ? this.sessionRoots(rest.join('.'))
        : scope === 'agent' && backend && /^[a-z][a-z0-9-]{0,63}$/.test(backend)
          ? this.sessionRoots(backend, rest.join('.'))
          : [];
    return roots.find((r) => r.key === key)?.path;
  }

  /** Whether this snapshot was already put back on this machine. */
  wasRestored(runId: string, snapshotId: string): Promise<boolean> {
    return exists(join(this.dir(runId, snapshotId), 'restored.json'));
  }

  /** Removes what was staged for a run (its parts, and the note of what was put back). */
  async forget(runId: string): Promise<void> {
    if (!SAFE.test(runId)) return;
    await rm(join(this.o.stagingDir, runId), { recursive: true, force: true });
  }
}

const exists = (p: string): Promise<boolean> =>
  lstat(p).then(
    () => true,
    () => false,
  );
const isDir = (p: string): Promise<boolean> =>
  stat(p).then(
    (s) => s.isDirectory(),
    () => false,
  );
const names = async (dir: string): Promise<string[]> =>
  (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory() && SAFE.test(e.name))
    .map((e) => e.name)
    .sort();

// ---- writing ---------------------------------------------------------------------------------------------------------

/** Writes the roots into one archive. Throws `too_large` as soon as the archive passes `budget` bytes. */
async function pack(
  file: string,
  roots: readonly SnapshotRoot[],
  budget: number,
  backend?: string,
): Promise<{ sizeBytes: number; sha256: string; files: number }> {
  const gzip = createGzip({ level: 6 });
  const out = createWriteStream(file, { flags: 'wx' });
  const hash = createHash('sha256');
  let sizeBytes = 0;
  let over = false;
  gzip.on('data', (chunk: Buffer) => {
    sizeBytes += chunk.length;
    if (sizeBytes > budget) over = true;
    hash.update(chunk);
  });
  gzip.pipe(out);
  const failed = new Promise<never>((_, reject) => {
    out.once('error', reject);
    gzip.once('error', reject);
  });
  failed.catch(() => undefined);
  const tooLarge = () =>
    new RunnerError('too_large', 'The run is larger than the limit for a snapshot.');
  const push = async (chunk: Buffer): Promise<void> => {
    if (over) throw tooLarge();
    if (!gzip.write(chunk)) await Promise.race([once(gzip, 'drain'), failed]);
  };
  const header = (h: Header): Promise<void> => {
    const json = Buffer.from(JSON.stringify(h), 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(json.length);
    return push(Buffer.concat([len, json]));
  };
  let files = 0;
  const walk = async (abs: string, rel: string, skip: readonly string[]): Promise<void> => {
    const s = await lstat(abs);
    if (s.isSymbolicLink()) {
      await header({ t: 'link', path: rel, target: await readlink(abs) });
    } else if (s.isDirectory()) {
      if (rel) await header({ t: 'dir', path: rel, mode: s.mode & 0o777 });
      const entries = (await readdir(abs)).sort();
      for (const name of entries) {
        if (!rel && skip.includes(name)) continue;
        await walk(join(abs, name), rel ? `${rel}/${name}` : name, skip);
      }
    } else if (s.isFile()) {
      await header({
        t: 'file',
        path: rel,
        mode: s.mode & 0o777,
        size: s.size,
        mtimeMs: s.mtimeMs,
      });
      let sent = 0;
      if (s.size > 0)
        for await (const chunk of createReadStream(abs, { end: s.size - 1 })) {
          sent += (chunk as Buffer).length;
          await push(chunk as Buffer);
        }
      // A file that shrank while it was read would leave the archive out of step: nothing may write during a snapshot.
      if (sent !== s.size)
        throw new RunnerError('conflict', `${rel || abs} changed while it was being saved.`);
      files++;
    }
    // Sockets, pipes and devices are not part of a workspace worth keeping.
  };
  try {
    await header({ t: 'magic', v: MAGIC, ...(backend ? { backend } : {}) });
    for (const r of roots) {
      await header({ t: 'root', key: r.key });
      await walk(r.path, '', r.skip ?? []);
    }
    await header({ t: 'end', files });
    gzip.end();
    await Promise.race([once(out, 'close'), failed]);
    if (over) throw tooLarge();
  } catch (e) {
    gzip.destroy();
    out.destroy();
    await rm(file, { force: true, maxRetries: 5, retryDelay: 50 });
    throw e;
  }
  return { sizeBytes, sha256: hash.digest('hex'), files };
}

// ---- reading ---------------------------------------------------------------------------------------------------------

async function download(
  file: string,
  part: SnapshotPart,
  fetch: (part: SnapshotPart, offset: number) => Promise<{ data: Buffer; eof: boolean }>,
): Promise<void> {
  await rm(file, { force: true });
  const out = createWriteStream(file, { flags: 'wx' });
  const failed = new Promise<never>((_, reject) => out.once('error', reject));
  failed.catch(() => undefined);
  const hash = createHash('sha256');
  let offset = 0;
  try {
    for (;;) {
      const r = await fetch(part, offset);
      offset += r.data.length;
      if (offset > part.sizeBytes)
        throw new RunnerError('digest_mismatch', `${part.id} is larger than it should be.`);
      hash.update(r.data);
      if (r.data.length && !out.write(r.data)) await Promise.race([once(out, 'drain'), failed]);
      if (r.eof || r.data.length === 0) break;
    }
    out.end();
    await Promise.race([once(out, 'close'), failed]);
    if (offset !== part.sizeBytes || hash.digest('hex') !== part.sha256)
      throw new RunnerError('digest_mismatch', `${part.id} does not match its size and hash.`);
  } catch (e) {
    // The file may still be being opened: removed before that, it would be made afterwards and stay.
    if (!out.closed) {
      const closed = new Promise<void>((resolve) => out.once('close', resolve));
      out.destroy();
      await closed;
    }
    await rm(file, { force: true, maxRetries: 5, retryDelay: 50 });
    throw e;
  }
}

/** One path segment at a time: relative, no `.` or `..`, nothing empty, no NUL, no backslash or drive. */
function checkEntryPath(path: string): string[] {
  if (path === '') return [];
  const parts = path.split('/');
  if (
    path.length > 4096 ||
    parts.some(
      (p) => p === '' || p === '.' || p === '..' || /[\0\\]/.test(p) || /^[A-Za-z]:/.test(p),
    )
  )
    throw new RunnerError('invalid_params', 'The snapshot holds a path that is not allowed.');
  return parts;
}

/** Reads exactly `n` bytes from a stream of chunks. */
class ByteReader {
  private buf: Buffer = Buffer.alloc(0);
  private readonly it: AsyncIterator<Buffer>;
  constructor(source: AsyncIterable<Buffer>) {
    this.it = source[Symbol.asyncIterator]();
  }
  async take(n: number): Promise<Buffer | undefined> {
    while (this.buf.length < n) {
      const next = await this.it.next();
      if (next.done) return undefined;
      this.buf = this.buf.length ? Buffer.concat([this.buf, next.value]) : next.value;
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  /** Passes `n` bytes to `sink` without holding them all. */
  async pipe(n: number, sink: (chunk: Buffer) => Promise<void>): Promise<boolean> {
    let left = n;
    while (left > 0) {
      if (this.buf.length === 0) {
        const next = await this.it.next();
        if (next.done) return false;
        this.buf = next.value;
      }
      const chunk = this.buf.subarray(0, Math.min(left, this.buf.length));
      this.buf = this.buf.subarray(chunk.length);
      left -= chunk.length;
      await sink(chunk);
    }
    return true;
  }
}

/**
 * Unpacks an archive. Each root goes into a new folder beside its place and takes that place only when it is whole, so
 * a stop half way leaves what was there. `placeOf` says where each root may go; one it has no place for is refused.
 */
async function unpack(
  file: string,
  placeOf: (key: string, backend: string | undefined) => string | undefined,
): Promise<void> {
  const cut = () => new RunnerError('digest_mismatch', 'The snapshot is cut short or damaged.');
  const source = createReadStream(file).pipe(createGunzip());
  const reader = new ByteReader(source as AsyncIterable<Buffer>);
  const readHeader = async (): Promise<Header> => {
    const len = await reader.take(4);
    if (!len) throw cut();
    const n = len.readUInt32BE();
    if (n === 0 || n > MAX_HEADER) throw cut();
    const json = await reader.take(n);
    if (!json) throw cut();
    try {
      return JSON.parse(json.toString('utf8')) as Header;
    } catch {
      throw cut();
    }
  };
  /** Roots unpacked so far: where each goes, the folder it was unpacked into, and its links, made last. */
  const staged: {
    dest: string;
    tmp: string;
    links: { path: string; target: string }[];
    dirs: { abs: string; mode: number }[];
  }[] = [];
  let cur: (typeof staged)[number] | undefined;
  let files = 0;
  const at = (path: string): string => {
    if (!cur) throw cut();
    const abs = resolve(cur.tmp, ...checkEntryPath(path));
    if (abs !== cur.tmp && !abs.startsWith(cur.tmp + sep)) throw cut();
    return abs;
  };
  try {
    const first = await readHeader();
    if (first.t !== 'magic' || first.v !== MAGIC)
      throw new RunnerError('invalid_params', 'Not a snapshot this runner can read.');
    const backend = typeof first.backend === 'string' ? first.backend : undefined;
    for (;;) {
      const h = await readHeader();
      if (h.t === 'end') {
        if (h.files !== files) throw cut();
        break;
      }
      if (h.t === 'root') {
        const dest = placeOf(h.key, backend);
        if (!dest)
          throw new RunnerError(
            'policy_denied',
            `This runner has no place for "${h.key}" of the snapshot.`,
          );
        await mkdir(dirname(dest), { recursive: true });
        cur = { dest, tmp: `${dest}.krama-restore-${randomUUID()}`, links: [], dirs: [] };
        staged.push(cur);
        continue;
      }
      if (h.t === 'dir') {
        await mkdir(at(h.path), { recursive: true });
        cur!.dirs.push({ abs: at(h.path), mode: h.mode });
      } else if (h.t === 'link') {
        if (typeof h.target !== 'string' || h.target.includes('\0')) throw cut();
        at(h.path);
        cur!.links.push({ path: h.path, target: h.target });
      } else if (h.t === 'file') {
        const abs = at(h.path);
        await mkdir(dirname(abs), { recursive: true });
        const out = createWriteStream(abs, { flags: 'wx', mode: h.mode || 0o644 });
        const failed = new Promise<never>((_, reject) => out.once('error', reject));
        failed.catch(() => undefined);
        const whole = await reader.pipe(h.size, async (chunk) => {
          if (!out.write(chunk)) await Promise.race([once(out, 'drain'), failed]);
        });
        out.end();
        await Promise.race([once(out, 'close'), failed]);
        if (!whole) throw cut();
        await chmod(abs, h.mode || 0o644).catch(() => undefined);
        await utimes(abs, new Date(h.mtimeMs), new Date(h.mtimeMs)).catch(() => undefined);
        files++;
      } else {
        throw cut();
      }
    }
    for (const s of staged) {
      // A root that held nothing (an empty workspace) is still a folder.
      if (!(await exists(s.tmp))) await mkdir(s.tmp, { recursive: true });
      // Links last, and never followed: nothing was written through one.
      for (const l of s.links) {
        const abs = resolve(s.tmp, ...checkEntryPath(l.path));
        await mkdir(dirname(abs), { recursive: true });
        await symlink(l.target, abs).catch(() => undefined);
      }
      // Folder modes last, deepest first: a folder that is read-only could not have been filled.
      for (const d of s.dirs.reverse()) await chmod(d.abs, d.mode).catch(() => undefined);
    }
    for (const s of staged) {
      const old = `${s.dest}.krama-old-${randomUUID()}`;
      const had = await exists(s.dest);
      if (had) await rename(s.dest, old);
      await rename(s.tmp, s.dest);
      if (had) await rm(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } catch (e) {
    source.destroy();
    for (const s of staged)
      await rm(s.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    throw e;
  }
}
