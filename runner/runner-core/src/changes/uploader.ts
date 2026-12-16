import { createHash, randomUUID } from 'node:crypto';
import {
  changesObjectPath,
  type ChangeBody,
  type WorkspaceChangesInput,
  type WorkspaceFileChange,
} from '@kramahq/runner-protocol';
import type { Publish } from '../publish.js';
import { Spool, type SpoolStats } from '../spool.js';
import { UpstreamUnavailableError, type Upstream } from '../upstream.js';
import type { ChangeSetDraft } from './capture.js';

/** A turn's changes ready to send: the event, and the bodies it names by hash. */
interface Outgoing {
  event: WorkspaceChangesInput;
  bodies: { sha256: string; bytes: Uint8Array; mediaType: string }[];
  /** Hashes already taken by the control plane (a send that stopped half way does not start again). */
  sent: Set<string>;
}

export interface ChangeUploaderStats {
  spool: SpoolStats;
  /** Turns the control plane took. */
  delivered: number;
  /** Turns dropped: the control plane does not take them, or the spool was full. */
  dropped: number;
}

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const size = (o: Outgoing): number => 1024 + o.bodies.reduce((n, b) => n + b.bytes.length, 0);

/**
 * Sends what each turn changed: the bodies first (idempotent, by hash), then the event that names them. The changes go
 * through `publish` once, before they are held, so what is held is what may leave the machine. They wait in a bounded
 * spool while the control plane is away, in order; when the spool cannot hold a turn's content, the turn is held without it
 * (each file marked `spool_full`, hash and size kept), so a long absence loses content but not the record that it changed.
 */
export class ChangeUploader {
  private readonly spool: Spool<Outgoing>;
  private pumping = false;
  private delivered = 0;
  private dropped = 0;
  private timer: NodeJS.Timeout | undefined;
  private retryMs = 0;
  private closed = false;
  private readonly stop: () => void;

  constructor(
    private readonly o: {
      upstream: Upstream;
      publish: Publish;
      maxBytes: number;
      maxEntries: number;
      retry?: { initialMs: number; maxMs: number };
      onError?: (e: unknown, where: string) => void;
    },
  ) {
    this.spool = new Spool<Outgoing>(size, { maxBytes: o.maxBytes, maxEntries: o.maxEntries });
    this.stop = o.upstream.onAvailability((up) => {
      if (up) void this.pump();
    });
  }

  close(): void {
    this.closed = true;
    this.stop();
    if (this.timer) clearTimeout(this.timer);
  }

  stats(): ChangeUploaderStats {
    return { spool: this.spool.stats(), delivered: this.delivered, dropped: this.dropped };
  }

  /** Takes a turn's changes: publishes them, holds them, and sends them as soon as the control plane is there. */
  enqueue(draft: ChangeSetDraft): void {
    if (this.closed) return;
    const frame = this.o.publish({ kind: 'workspace.changes', changes: draft });
    if (frame.kind !== 'workspace.changes') throw new Error('publish changed the kind of a frame');
    const out = finalise(frame.changes);
    if (!this.spool.push(out)) {
      // Without the content, a turn is a few hundred bytes. Better that than nothing.
      const bare = finalise(
        { ...frame.changes, bodies: new Map(), patch: undefined },
        'spool_full',
      );
      if (!this.spool.push(bare)) {
        this.dropped++;
        this.o.onError?.(new Error('the change spool is full'), 'workspace changes');
        return;
      }
    }
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      while (this.spool.length && this.o.upstream.available && !this.closed) {
        if (this.o.upstream.changesSupported === false || !this.o.upstream.workspaceChanges) {
          // The control plane does not take them: they are not kept for ever.
          this.spool.shift();
          this.dropped++;
          continue;
        }
        const next = this.spool.peek()!;
        try {
          await this.send(next);
        } catch (e) {
          // Not sent: wait for the connection. Perhaps sent: the turn id lets the control plane drop a repeat.
          if (!(e instanceof UpstreamUnavailableError)) this.retryLater(e);
          return;
        }
        this.spool.shift();
        this.delivered++;
        this.retryMs = 0;
      }
    } finally {
      this.pumping = false;
    }
  }

  private async send(out: Outgoing): Promise<void> {
    const binding = { runId: out.event.runId, agentInstanceId: out.event.agentInstanceId };
    for (const body of out.bodies) {
      if (out.sent.has(body.sha256)) continue;
      const res = await this.o.upstream.request({
        requestId: randomUUID(),
        endpoint: 'changes',
        binding,
        method: 'POST',
        path: changesObjectPath(body.sha256),
        headers: [['content-type', body.mediaType]],
        body: body.bytes,
        replay: 'idempotent',
      });
      if (res.body) for await (const _ of res.body) void _;
      if (res.status >= 500 || res.status === 429 || res.status === 408)
        throw new Error(`the changes endpoint answered ${res.status}`);
      if (res.status >= 300) {
        // The control plane will not take this body (too large for it, or not allowed): the file goes up as a hash only.
        refuse(out, body.sha256);
      }
      out.sent.add(body.sha256);
    }
    await this.o.upstream.workspaceChanges!(out.event);
  }

  private retryLater(e: unknown): void {
    this.o.onError?.(e, 'workspace changes');
    if (this.timer || this.closed) return;
    const r = this.o.retry ?? { initialMs: 500, maxMs: 30_000 };
    this.retryMs = Math.min(r.maxMs, this.retryMs ? this.retryMs * 2 : r.initialMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.pump();
    }, this.retryMs);
    this.timer.unref();
  }
}

/** Gives each body its hash (of the bytes that will leave, after publish) and puts it in the event. */
function finalise(draft: ChangeSetDraft, omit?: 'spool_full'): Outgoing {
  const bodies: Outgoing['bodies'] = [];
  const files: WorkspaceFileChange[] = draft.data.files.map((f) => {
    const bytes = draft.bodies.get(f.path);
    const { body: _drop, ...rest } = f;
    void _drop;
    if (!bytes) {
      if (f.omitted) return rest;
      // Content that is wanted but absent after publish: the machine's rules removed it, or it was held back for room.
      return { ...rest, omitted: omit ?? 'policy' };
    }
    const ref: ChangeBody = { sha256: sha(bytes), size: bytes.length };
    if (!bodies.some((b) => b.sha256 === ref.sha256))
      bodies.push({ ...ref, bytes, mediaType: 'text/plain; charset=utf-8' });
    const { omitted: _o, ...clean } = rest;
    void _o;
    return { ...clean, body: ref };
  });
  let patch: WorkspaceChangesInput['patch'];
  if (draft.patch) {
    if (draft.patch.bytes.length > 0 && !omit) {
      const ref = { sha256: sha(draft.patch.bytes), size: draft.patch.bytes.length };
      if (!bodies.some((b) => b.sha256 === ref.sha256))
        bodies.push({ ...ref, bytes: draft.patch.bytes, mediaType: 'text/x-diff; charset=utf-8' });
      patch = { ...ref, truncated: draft.patch.truncated };
    }
  }
  return {
    event: { ...draft.data, files, ...(patch ? { patch } : {}) },
    bodies,
    sent: new Set(),
  };
}

/** The control plane refused a body: every file that named it is now a hash only. */
function refuse(out: Outgoing, sha256: string): void {
  const event = out.event;
  event.files = event.files.map((f) => {
    if (f.body?.sha256 !== sha256) return f;
    const { body: _b, ...rest } = f;
    void _b;
    return { ...rest, omitted: 'policy' as const };
  });
  if (event.patch?.sha256 === sha256) delete event.patch;
}
