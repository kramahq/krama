import { randomInt } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { ConsentRequest } from '@kramahq/runner-protocol';
import type { BundleSource } from './local-policy.js';

/**
 * Consent by digest (ADR-0035). A bundle (an agent, or a pack with the agent picked) runs on this machine only after a
 * person here approved its digest, or the local policy trusts its source. The store is one JSON file in the runner's
 * config directory, readable and writable only by the user (mode 0600 where the OS has modes), written atomically,
 * and shared by the running runner and the `krama runner approve` command, which are different processes.
 *
 * It holds three things: digests that were approved (who, when, what they were), digests that were declined, and the
 * requests waiting for an answer, each with the short code the person types. Nothing on the runner link can change the
 * file; the only thing the control plane does is ask, and the runner writes down what it was asked.
 */

export const CONSENT_FILE_NAME = 'consent.json';
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** Pending requests kept, and for how long. A server that asks about many bundles cannot fill the disk or the screen. */
export const MAX_PENDING = 50;
export const PENDING_TTL_MS = 7 * 24 * 60 * 60_000;

const source = z
  .object({
    type: z.enum(['git', 'pack', 'local']),
    url: z.string().optional(),
    ref: z.string().optional(),
    name: z.string().optional(),
  })
  .optional();

const asks = z.object({
  backend: z.string(),
  model: z.string().optional(),
  mcpServers: z.array(z.string()).default([]),
  tools: z.array(z.string()).default([]),
  secrets: z.array(z.string()).default([]),
  /** The instruction and skill files the agent brings. Shown on this machine only. */
  files: z.array(z.object({ path: z.string(), executable: z.literal(true).optional() })).optional(),
});

const approved = z.object({
  digest: z.string().regex(DIGEST),
  name: z.string(),
  kind: z.enum(['agent', 'pack']),
  source,
  /** The system user who approved it on this machine. */
  by: z.string(),
  at: z.string(),
  /** `code`: approved a request the runner showed. `digest`: approved a digest typed in, before it was asked. */
  via: z.enum(['code', 'digest']),
  asks: asks.optional(),
});

const denied = z.object({
  digest: z.string().regex(DIGEST),
  name: z.string().optional(),
  by: z.string(),
  at: z.string(),
});

const pending = z.object({
  code: z.string().regex(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/),
  digest: z.string().regex(DIGEST),
  name: z.string(),
  kind: z.enum(['agent', 'pack']),
  source,
  asks,
  at: z.string(),
  unattended: z.boolean().optional(),
  /** When another agent of this name was last approved here: a changed one, or another that is called the same. */
  nameApprovedAt: z.string().optional(),
});

const fileSchema = z.object({
  version: z.literal(1),
  approved: z.array(approved).default([]),
  denied: z.array(denied).default([]),
  pending: z.array(pending).default([]),
});

export type ApprovedBundle = z.infer<typeof approved>;
export type DeclinedBundle = z.infer<typeof denied>;
export type PendingConsent = z.infer<typeof pending>;
type Data = z.infer<typeof fileSchema>;

/** The consent file is unreadable. The runner treats every digest as not approved until it is fixed or removed. */
export class ConsentFileError extends Error {
  override name = 'ConsentFileError';
}

/** What changed in the file since the last look: used to tell the control plane (`consent.updated`). */
export interface ConsentChange {
  digest: string;
  state: 'approved' | 'denied';
}

export interface ConsentStoreOptions {
  /** Who approves, for the record. Default: the system user. */
  user?: () => string;
  clock?: () => Date;
}

export interface NewPending {
  digest: string;
  name: string;
  kind: 'agent' | 'pack';
  source?: BundleSource | undefined;
  asks: PendingConsent['asks'];
  unattended?: boolean | undefined;
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = (): string => {
  const c = (n: number) =>
    Array.from({ length: n }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${c(3)}-${c(3)}`;
};
/** What a person typed, as a code: `7kq2pd`, `7KQ 2PD` and `7kq-2pd` are the same. `undefined` if it is not one. */
export function normalizeCode(text: string): string | undefined {
  const t = text.trim().toUpperCase().replace(/[\s-]/g, '');
  return /^[A-Z0-9]{6}$/.test(t) ? `${t.slice(0, 3)}-${t.slice(3)}` : undefined;
}

export class ConsentStore {
  private data: Data = { version: 1, approved: [], denied: [], pending: [] };
  private stamp = '';
  private bad: string | undefined;
  private readonly seen = new Map<string, 'approved' | 'denied'>();
  private readonly listeners = new Set<(c: ConsentChange) => void>();

  constructor(
    readonly path: string,
    private readonly o: ConsentStoreOptions = {},
  ) {
    this.refresh(true, true);
  }

  private who(): string {
    try {
      return (this.o.user ?? (() => userInfo().username))();
    } catch {
      return 'unknown';
    }
  }
  private now(): Date {
    return (this.o.clock ?? (() => new Date()))();
  }

  // ---- reading ---------------------------------------------------------------

  /** Why the file cannot be used right now, if it cannot. */
  get error(): string | undefined {
    this.refresh();
    return this.bad;
  }

  approvedList(): ApprovedBundle[] {
    this.refresh();
    return [...this.data.approved];
  }

  deniedList(): DeclinedBundle[] {
    this.refresh();
    return [...this.data.denied];
  }

  /** The requests waiting for an answer, newest first, without those that are too old. */
  pendingList(): PendingConsent[] {
    this.refresh();
    const cutoff = this.now().getTime() - PENDING_TTL_MS;
    return this.data.pending
      .filter((p) => Date.parse(p.at) >= cutoff)
      .sort((a, b) => b.at.localeCompare(a.at));
  }

  isApproved(digest: string): boolean {
    this.refresh();
    return this.data.approved.some((a) => a.digest === digest);
  }

  isDenied(digest: string): boolean {
    this.refresh();
    return this.data.denied.some((a) => a.digest === digest);
  }

  /** A request by its code (any way of typing it) or by its digest. */
  findPending(codeOrDigest: string): PendingConsent | undefined {
    const code = normalizeCode(codeOrDigest);
    return this.pendingList().find((p) => p.digest === codeOrDigest || (code && p.code === code));
  }

  /**
   * Reads the file again if it changed, and tells listeners about digests that were approved or declined by someone
   * else (the `krama runner approve` process) since the last look. Returns what changed.
   */
  refresh(force = false, quiet = false): ConsentChange[] {
    const stamp = stampOf(this.path);
    if (!force && stamp === this.stamp) return [];
    this.stamp = stamp;
    let next: Data;
    try {
      next = existsSync(this.path)
        ? fileSchema.parse(JSON.parse(readFileSync(this.path, 'utf8')))
        : { version: 1, approved: [], denied: [], pending: [] };
      this.bad = undefined;
    } catch (e) {
      this.bad = `${this.path} cannot be read (${(e as Error).message.split('\n')[0]}). No agent will run until it is fixed or removed.`;
      next = { version: 1, approved: [], denied: [], pending: [] };
    }
    this.data = next;
    const changes: ConsentChange[] = [];
    const now = new Map<string, 'approved' | 'denied'>();
    for (const a of next.approved) now.set(a.digest, 'approved');
    for (const d of next.denied) now.set(d.digest, 'denied');
    for (const [digest, state] of now)
      if (this.seen.get(digest) !== state) changes.push({ digest, state });
    this.seen.clear();
    for (const [k, v] of now) this.seen.set(k, v);
    if (!quiet) for (const c of changes) for (const l of [...this.listeners]) l(c);
    return changes;
  }

  /** Called when a digest is approved or declined, here or by another process. */
  onChange(listener: (c: ConsentChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Looks for changes made by another process every `ms` (default 1 s). Returns a function that stops it. */
  watch(ms = 1000): () => void {
    const t = setInterval(() => this.refresh(), ms);
    t.unref();
    return () => clearInterval(t);
  }

  // ---- writing ---------------------------------------------------------------

  /**
   * Records a request and returns it. Asking again about a digest that is already waiting returns the same request
   * (and the same code), so a person is never shown two codes for one thing.
   */
  addPending(n: NewPending): PendingConsent {
    let out!: PendingConsent;
    this.mutate((d) => {
      const cutoff = this.now().getTime() - PENDING_TTL_MS;
      d.pending = d.pending.filter((p) => Date.parse(p.at) >= cutoff);
      const same = d.pending.find((p) => p.digest === n.digest);
      if (same) {
        out = same;
        return false;
      }
      let code = newCode();
      while (d.pending.some((p) => p.code === code)) code = newCode();
      const before = d.approved
        .filter((a) => a.name === n.name.slice(0, 256) && a.kind === n.kind)
        .map((a) => a.at)
        .sort()
        .at(-1);
      out = {
        code,
        digest: n.digest,
        name: n.name.slice(0, 256),
        kind: n.kind,
        ...(n.source ? { source: n.source } : {}),
        asks: n.asks,
        at: this.now().toISOString(),
        ...(n.unattended ? { unattended: true } : {}),
        ...(before ? { nameApprovedAt: before } : {}),
      };
      d.pending.push(out);
      d.pending.sort((a, b) => a.at.localeCompare(b.at));
      while (d.pending.length > MAX_PENDING) d.pending.shift();
      return true;
    });
    return out;
  }

  /** Approves a waiting request by its code or digest. `undefined` if there is no such request. */
  approve(codeOrDigest: string): ApprovedBundle | undefined {
    let out: ApprovedBundle | undefined;
    this.mutate((d) => {
      const code = normalizeCode(codeOrDigest);
      const p = d.pending.find((x) => x.digest === codeOrDigest || (code && x.code === code));
      if (!p) return false;
      out = this.record(d, {
        digest: p.digest,
        name: p.name,
        kind: p.kind,
        source: p.source,
        asks: p.asks,
        via: 'code',
      });
      return true;
    });
    return out;
  }

  /** Approves a digest no request is waiting for (an administrator pre-approving). */
  approveDigest(digest: string, what: { name: string; kind?: 'agent' | 'pack' }): ApprovedBundle {
    if (!DIGEST.test(digest))
      throw new Error('A digest looks like sha256:… followed by 64 hex digits.');
    let out!: ApprovedBundle;
    this.mutate((d) => {
      out = this.record(d, {
        digest,
        name: what.name,
        kind: what.kind ?? 'agent',
        source: undefined,
        asks: undefined,
        via: 'digest',
      });
      return true;
    });
    return out;
  }

  /** Declines a waiting request by its code or digest, and remembers it, so the same digest is not asked about again. */
  deny(codeOrDigest: string): DeclinedBundle | undefined {
    let out: DeclinedBundle | undefined;
    this.mutate((d) => {
      const code = normalizeCode(codeOrDigest);
      const p = d.pending.find((x) => x.digest === codeOrDigest || (code && x.code === code));
      const digest = p?.digest ?? (DIGEST.test(codeOrDigest) ? codeOrDigest : undefined);
      if (!digest) return false;
      d.pending = d.pending.filter((x) => x.digest !== digest);
      d.approved = d.approved.filter((x) => x.digest !== digest);
      d.denied = d.denied.filter((x) => x.digest !== digest);
      out = {
        digest,
        ...(p ? { name: p.name } : {}),
        by: this.who(),
        at: this.now().toISOString(),
      };
      d.denied.push(out);
      return true;
    });
    return out;
  }

  /** Takes a digest off the approved and declined lists: it will be asked about again. */
  forget(digest: string): boolean {
    let found = false;
    this.mutate((d) => {
      const n = d.approved.length + d.denied.length;
      d.approved = d.approved.filter((x) => x.digest !== digest);
      d.denied = d.denied.filter((x) => x.digest !== digest);
      found = d.approved.length + d.denied.length < n;
      return found;
    });
    return found;
  }

  private record(
    d: Data,
    r: {
      digest: string;
      name: string;
      kind: 'agent' | 'pack';
      source: BundleSource | undefined;
      asks: PendingConsent['asks'] | undefined;
      via: 'code' | 'digest';
    },
  ): ApprovedBundle {
    d.pending = d.pending.filter((x) => x.digest !== r.digest);
    d.denied = d.denied.filter((x) => x.digest !== r.digest);
    d.approved = d.approved.filter((x) => x.digest !== r.digest);
    const a: ApprovedBundle = {
      digest: r.digest,
      name: r.name,
      kind: r.kind,
      ...(r.source ? { source: r.source } : {}),
      by: this.who(),
      at: this.now().toISOString(),
      via: r.via,
      ...(r.asks ? { asks: r.asks } : {}),
    };
    d.approved.push(a);
    return a;
  }

  /**
   * Reads the file under a lock, lets `fn` change it, and writes it back atomically (a temporary file, then a rename,
   * mode 0600). Another process doing the same waits its turn, so neither loses the other's change. A file that cannot
   * be read is never overwritten: the person has to look at it.
   */
  private mutate(fn: (d: Data) => boolean): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const lock = `${this.path}.lock`;
    acquire(lock);
    try {
      let d: Data = { version: 1, approved: [], denied: [], pending: [] };
      if (existsSync(this.path)) {
        try {
          d = fileSchema.parse(JSON.parse(readFileSync(this.path, 'utf8')));
        } catch (e) {
          throw new ConsentFileError(
            `${this.path} cannot be read (${(e as Error).message.split('\n')[0]}); it was left as it is. Fix it or remove it.`,
          );
        }
      }
      if (!fn(d)) return;
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(d, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.path);
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        /* gone already */
      }
    }
    this.refresh(true);
  }
}

/** A lock file, taken with an exclusive create. One left behind by a process that died is taken over after 10 s. */
function acquire(lock: string): void {
  const until = Date.now() + 15_000;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) unlinkSync(lock);
      } catch {
        /* someone else took it over */
      }
      if (Date.now() > until)
        throw new ConsentFileError('The consent file is locked by another process.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function stampOf(path: string): string {
  try {
    const s = statSync(path);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

export const consentPath = (configDir: string): string => join(configDir, CONSENT_FILE_NAME);

/** The request as the control plane is told about it (`consent_required`). */
export function toConsentRequest(p: PendingConsent, machine?: string): ConsentRequest {
  // The files are for the person at the machine, who decides there; the server sent them.
  const { backend, model, mcpServers, tools, secrets } = p.asks;
  return {
    code: p.code,
    name: p.name,
    kind: p.kind,
    ...(p.source ? { source: p.source } : {}),
    asks: { backend, ...(model ? { model } : {}), mcpServers, tools, secrets },
    ...(machine ? { machine } : {}),
    ...(p.unattended ? { unattended: true } : {}),
  };
}
