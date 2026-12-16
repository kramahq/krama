import {
  DEFAULT_MAX_CHANGE_FILE_BYTES,
  MAX_CHANGE_BODY_BYTES,
  MAX_CHANGE_FILES,
  type ChangeOmitReason,
  type WorkspaceChanges,
  type WorkspaceFileChange,
} from '@kramahq/runner-protocol';
import { binaryDiff, unifiedDiff } from './diff.js';
import {
  gitBlobAt,
  type FileEntry,
  looksBinary,
  readWhole,
  sha256Of,
  takeSnapshot,
  type Snapshot,
} from './snapshot.js';
import { join } from 'node:path';

/**
 * What this machine lets a runner upload of a workspace's changes. The size limit is the one the person is told about
 * (the upload notice); the policy file of the machine (M13.3c, `runner.yaml`) narrows it here, and may name files that are
 * never uploaded.
 */
export interface ChangeUploadPolicy {
  /** The largest file whose content is uploaded. It can only lower the limit the runner was started with. */
  maxFileBytes?: number | (() => number);
  /** `false`: the content of this file is not uploaded (its name, size and hash still are). Called with a `/` path. */
  allowContent?: (path: string) => boolean;
}

export interface ChangeCaptureOptions {
  /** `false` turns the capture off. Default on. */
  enabled?: boolean;
  /** The largest file whose content is uploaded; larger ones go up as a hash and a size. Default 1 MiB. */
  maxFileBytes?: number;
  /** Most content bytes of one turn. Default 16 MiB. */
  maxTurnBytes?: number;
  /** Most bytes of a turn's diff. Default 512 KiB. */
  maxPatchBytes?: number;
  /** Most files looked at in one workspace; a larger one is not followed. Default 100 000. */
  maxScanFiles?: number;
  /** Bytes of earlier file contents kept to show what changed in a file. Default 64 MiB. */
  cacheBytes?: number;
  /** Bytes the runner holds for sending while the control plane is away. Default 64 MiB. */
  spoolBytes?: number;
  /** Turns held for sending while the control plane is away. Default 500. */
  spoolEntries?: number;
  /** What this machine allows (the local policy file's upload limits). */
  policy?: ChangeUploadPolicy;
  /** Most files one turn lists; the rest are counted. Default and largest: what the protocol allows (2000). */
  maxListedFiles?: number;
  /** Longest wait for one git command. Default 20 s. */
  gitTimeoutMs?: number;
  /** How long a message to an agent waits for its workspace to be looked at. Default 15 s. */
  beginWaitMs?: number;
}

export interface ChangeLimits {
  maxFileBytes: number;
  maxTurnBytes: number;
  maxPatchBytes: number;
  maxScanFiles: number;
  cacheBytes: number;
  spoolBytes: number;
  spoolEntries: number;
  maxListedFiles: number;
}

/** The limits in force: the options, narrowed by the machine's policy, and never beyond what the control plane takes. */
export function resolveChangeLimits(o: ChangeCaptureOptions = {}): ChangeLimits {
  const file = Math.min(
    o.maxFileBytes ?? DEFAULT_MAX_CHANGE_FILE_BYTES,
    (typeof o.policy?.maxFileBytes === 'function'
      ? o.policy.maxFileBytes()
      : o.policy?.maxFileBytes) ?? Number.POSITIVE_INFINITY,
    MAX_CHANGE_BODY_BYTES,
  );
  return {
    maxFileBytes: Math.max(0, Math.floor(file)),
    maxTurnBytes: o.maxTurnBytes ?? 16 * 1024 * 1024,
    maxPatchBytes: o.maxPatchBytes ?? 512 * 1024,
    maxScanFiles: o.maxScanFiles ?? 100_000,
    cacheBytes: o.cacheBytes ?? 64 * 1024 * 1024,
    spoolBytes: o.spoolBytes ?? 64 * 1024 * 1024,
    spoolEntries: o.spoolEntries ?? 500,
    maxListedFiles: Math.min(Math.max(1, o.maxListedFiles ?? MAX_CHANGE_FILES), MAX_CHANGE_FILES),
  };
}

/** What one turn changed, before it is sent: the event without the hashes of bodies, and the bodies themselves. */
export interface ChangeSetDraft {
  data: Omit<WorkspaceChanges, 'files' | 'patch'> & { files: WorkspaceFileChange[] };
  /** Content of changed files, by path. A file listed without one went up as a hash only. */
  bodies: Map<string, Uint8Array>;
  /** The diff of the text files. */
  patch?: { bytes: Uint8Array; truncated: boolean };
}

/** A remembered state of a workspace: what it looked like when a turn began. */
export interface Baseline {
  dir: string;
  snapshot: Snapshot;
}

/** Keeps the content of small files by hash, oldest forgotten first, up to a number of bytes. */
export class ContentCache {
  private readonly items = new Map<string, Buffer>();
  private bytes = 0;
  constructor(private readonly max: number) {}

  put(sha256: string, bytes: Buffer): void {
    if (this.max <= 0 || bytes.length > this.max / 4 || this.items.has(sha256)) return;
    this.items.set(sha256, bytes);
    this.bytes += bytes.length;
    while (this.bytes > this.max) {
      const oldest = this.items.keys().next().value!;
      this.bytes -= this.items.get(oldest)!.length;
      this.items.delete(oldest);
    }
  }

  get(sha256: string): Buffer | undefined {
    return this.items.get(sha256);
  }
}

const decode = (b: Uint8Array): string => new TextDecoder().decode(b);

/**
 * Finds what an agent turn changed in its workspace: a snapshot when the turn begins, another when it ends, and the
 * difference between them (file by file, with a rename found by equal content), the content of the changed text files up
 * to the size limit, and a unified diff. Nothing here changes the workspace, and nothing in a repository's configuration
 * runs: git is only asked which files exist and for a file's last committed content.
 */
export class ChangeCapture {
  /** The limits in force now: a policy that is a function (the machine's live policy file) is read each time. */
  get limits(): ChangeLimits {
    return resolveChangeLimits(this.o);
  }
  private readonly cache: ContentCache;
  private readonly last = new Map<string, Snapshot>();

  constructor(private readonly o: ChangeCaptureOptions = {}) {
    this.cache = new ContentCache(this.limits.cacheBytes);
  }

  private snap(dir: string, previous: Snapshot | undefined): Promise<Snapshot> {
    return takeSnapshot(dir, {
      previous,
      maxFiles: this.limits.maxScanFiles,
      cacheBytes: Math.min(this.limits.maxFileBytes, this.limits.cacheBytes / 4),
      keep: (sha, bytes) => {
        if (!looksBinary(bytes)) this.cache.put(sha, bytes);
      },
      ...(this.o.gitTimeoutMs ? { gitTimeoutMs: this.o.gitTimeoutMs } : {}),
    });
  }

  /** Looks at the workspace as a turn begins. */
  async begin(dir: string): Promise<Baseline> {
    const snapshot = await this.snap(dir, this.last.get(dir));
    this.last.set(dir, snapshot);
    return { dir, snapshot };
  }

  /** Forgets what is kept of a workspace (its run is over). */
  forget(dir: string): void {
    this.last.delete(dir);
  }

  /**
   * What changed since `baseline`. `undefined` when nothing did, or when the workspace is too large to follow.
   * The caller supplies the turn and the workspace id.
   */
  async finish(
    baseline: Baseline,
    meta: Pick<ChangeSetDraft['data'], 'runId' | 'agentInstanceId' | 'workspaceId' | 'turn'>,
  ): Promise<{ draft?: ChangeSetDraft; reason: 'changed' | 'unchanged' | 'too_large' }> {
    const { dir } = baseline;
    const now = await this.snap(dir, baseline.snapshot);
    this.last.set(dir, now);
    const before = baseline.snapshot;
    if (before.incomplete || now.incomplete) return { reason: 'too_large' };

    interface Raw {
      path: string;
      change: WorkspaceFileChange['change'];
      from?: string;
      now?: FileEntry;
      was?: FileEntry;
    }
    const raws: Raw[] = [];
    const added: string[] = [];
    const deleted: string[] = [];
    for (const [path, e] of now.files) {
      const was = before.files.get(path);
      if (!was) added.push(path);
      else if (
        was.sha256 !== e.sha256 ||
        (was.sha256 === undefined && (was.size !== e.size || was.mtimeMs !== e.mtimeMs))
      )
        raws.push({ path, change: 'modified', now: e, was });
    }
    for (const path of before.files.keys()) if (!now.files.has(path)) deleted.push(path);

    // A deleted file and an added one with the same content, once each, are a rename.
    const goneBySha = new Map<string, string[]>();
    for (const p of deleted) {
      const sha = before.files.get(p)!.sha256;
      if (sha) goneBySha.set(sha, [...(goneBySha.get(sha) ?? []), p]);
    }
    const renamedFrom = new Set<string>();
    for (const p of added) {
      const e = now.files.get(p)!;
      const from = e.sha256 ? goneBySha.get(e.sha256)?.shift() : undefined;
      if (from) {
        renamedFrom.add(from);
        raws.push({ path: p, change: 'renamed', from, now: e, was: before.files.get(from)! });
      } else raws.push({ path: p, change: 'added', now: e });
    }
    for (const p of deleted)
      if (!renamedFrom.has(p)) raws.push({ path: p, change: 'deleted', was: before.files.get(p)! });

    const gitChanged = before.head !== now.head;
    if (raws.length === 0 && !gitChanged) return { reason: 'unchanged' };
    raws.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const listed = raws.slice(0, this.limits.maxListedFiles);
    const files: WorkspaceFileChange[] = [];
    const bodies = new Map<string, Uint8Array>();
    const patches: string[] = [];
    let patchBytes = 0;
    let patchTruncated = false;
    let turnBytes = 0;
    const addPatch = (text: string) => {
      if (!text) return;
      if (patchBytes + text.length > this.limits.maxPatchBytes) {
        patchTruncated = true;
        return;
      }
      patches.push(text);
      patchBytes += text.length;
    };

    for (const r of listed) {
      const f: WorkspaceFileChange = {
        path: r.path,
        change: r.change,
        ...(r.from ? { from: r.from } : {}),
        binary: false,
        ...(r.now ? { size: r.now.size, ...(r.now.sha256 ? { sha256: r.now.sha256 } : {}) } : {}),
        ...(r.was
          ? {
              previousSize: r.was.size,
              ...(r.was.sha256 ? { previousSha256: r.was.sha256 } : {}),
            }
          : {}),
      };
      files.push(f);
      if (!r.now || r.change === 'renamed') {
        // Nothing to upload for a deleted file, nor for one that only moved; its diff is the removal of the old text.
        if (r.change === 'deleted') {
          const prior = await this.contentBefore(dir, r, before);
          if (prior !== undefined) addPatch(unifiedDiff(r.path, prior, undefined));
        }
        continue;
      }
      const omit = (why: ChangeOmitReason) => {
        f.omitted = why;
      };
      if (r.now.size > this.limits.maxFileBytes) {
        omit('too_large');
        continue;
      }
      if (this.o.policy?.allowContent && !this.o.policy.allowContent(r.path)) {
        omit('policy');
        continue;
      }
      if (turnBytes + r.now.size > this.limits.maxTurnBytes) {
        omit('turn_limit');
        continue;
      }
      const bytes = await readWhole(join(dir, ...r.path.split('/')), this.limits.maxFileBytes);
      if (!bytes) {
        omit('unreadable');
        continue;
      }
      // The file may have changed between the snapshot and now: what is sent is what was read.
      const actual = sha256Of(bytes);
      f.size = bytes.length;
      f.sha256 = actual;
      if (looksBinary(bytes)) {
        f.binary = true;
        omit('binary');
        addPatch(binaryDiff(r.path, r.change === 'modified' ? 'modified' : 'added'));
        continue;
      }
      turnBytes += bytes.length;
      bodies.set(r.path, bytes);
      const prior = await this.contentBefore(dir, r, before);
      if (r.change === 'added' || prior !== undefined)
        addPatch(unifiedDiff(r.path, r.change === 'added' ? undefined : prior, decode(bytes)));
    }

    const data: ChangeSetDraft['data'] = {
      ...meta,
      method: now.method,
      ...(now.method === 'git' && (before.head || now.head)
        ? {
            git: {
              ...(before.head ? { before: before.head } : {}),
              ...(now.head ? { after: now.head } : {}),
            },
          }
        : {}),
      files,
      omittedFiles: Math.max(0, raws.length - listed.length),
      limits: { maxFileBytes: this.limits.maxFileBytes },
      at: new Date().toISOString(),
    };
    const draft: ChangeSetDraft = { data, bodies };
    if (patches.length)
      draft.patch = {
        bytes: new TextEncoder().encode(patches.join('')),
        truncated: patchTruncated,
      };
    else if (patchTruncated) draft.patch = { bytes: new Uint8Array(), truncated: true };
    return { draft, reason: 'changed' };
  }

  /** The text of a file as it was when the turn began, from what was read then or from the last commit. */
  private async contentBefore(
    dir: string,
    r: { path: string; from?: string; was?: { sha256?: string; size: number } },
    before: Snapshot,
  ): Promise<string | undefined> {
    const was = r.was;
    if (!was?.sha256 || was.size > this.limits.maxFileBytes) return undefined;
    const cached = this.cache.get(was.sha256);
    if (cached) return decode(cached);
    if (before.method !== 'git' || !before.head) return undefined;
    const blob = await gitBlobAt(dir, before.head, r.from ?? r.path, this.limits.maxFileBytes);
    if (blob && sha256Of(blob) === was.sha256 && !looksBinary(blob)) return decode(blob);
    return undefined;
  }
}
