import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SecretSource } from '@kramahq/agent-runtime';
import type { OutgoingFrame, Publish } from './publish.js';

/**
 * Where a runner gets the values behind secret references (ADR-0035): a runner on a user's machine, and the in-process
 * runner, resolve them where they run, from the environment or a file, and the control plane never sends them one. A
 * hosted runner asks the control plane's broker (`secret.request`); see `BrokeredSecrets`.
 */

/** A value shorter than this would also match ordinary words, so it is not masked. */
const MIN_MASKED_LENGTH = 8;
const MASK = '[REDACTED:secret]';

/**
 * The values this runner holds as secrets, whatever their source. Everything that leaves the runner passes through
 * `maskingPublish`, which hides them, so one set covers every backend.
 */
export class SecretMask {
  private readonly values = new Set<string>();

  add(value: string | undefined): void {
    if (value && value.length >= MIN_MASKED_LENGTH) this.values.add(value);
  }

  get size(): number {
    return this.values.size;
  }

  text(s: string): string {
    let out = s;
    for (const v of this.values) if (out.includes(v)) out = out.split(v).join(MASK);
    return out;
  }

  bytes(b: Uint8Array): Uint8Array {
    if (!this.values.size || !b.length) return b;
    const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    for (const v of this.values)
      if (buf.includes(v)) return new TextEncoder().encode(this.text(buf.toString('utf8')));
    return b;
  }
}

/** Puts the mask in front of `publish`: request bodies and header values, and the detail of a status, lose secret values. */
export function maskingPublish(mask: SecretMask, inner: Publish): Publish {
  return (frame: OutgoingFrame): OutgoingFrame => {
    if (!mask.size) return inner(frame);
    if (frame.kind === 'agent.status') {
      const { detail } = frame.event;
      return inner(
        detail === undefined
          ? frame
          : { kind: 'agent.status', event: { ...frame.event, detail: mask.text(detail) } },
      );
    }
    if (frame.kind === 'workspace.changes') {
      // The content of changed files and their diff: a secret value that an agent wrote into a file is hidden like any other.
      const { bodies, patch } = frame.changes;
      return inner({
        kind: 'workspace.changes',
        changes: {
          ...frame.changes,
          bodies: new Map([...bodies].map(([path, bytes]) => [path, mask.bytes(bytes)])),
          ...(patch ? { patch: { ...patch, bytes: mask.bytes(patch.bytes) } } : {}),
        },
      });
    }
    const r = frame.request;
    const body = mask.bytes(r.body);
    const masked: [string, string][] = r.headers.map(([k, v]) => [k, mask.text(v)]);
    const headers: [string, string][] =
      body !== r.body
        ? masked.map(([k, v]) => (k === 'content-length' ? [k, String(body.length)] : [k, v]))
        : masked;
    // What one agent says to another on another machine leaves this one too, and loses the same values.
    return inner(
      frame.kind === 'agent.call'
        ? { kind: 'agent.call', request: { ...frame.request, body, headers } }
        : { kind: 'endpoint.request', request: { ...frame.request, body, headers } },
    );
  };
}

const REF_FILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * Resolves a reference on this machine: first the environment (`my-key` is `KRAMA_SECRET_MY_KEY`, the same rule as the
 * server's), then a file named after the reference in `dir` (one value per file, a trailing newline dropped). A
 * reference that is not a plain file name is never read as a path.
 */
export class LocalSecretSource implements SecretSource {
  constructor(
    private readonly o: {
      env?: Record<string, string | undefined>;
      prefix?: string;
      /** A directory of files, one per reference (for example the folder a runner keeps in the user's profile). */
      dir?: string;
    } = {},
  ) {}

  async resolve(ref: string): Promise<string | undefined> {
    const env = this.o.env ?? process.env;
    const fromEnv =
      env[`${this.o.prefix ?? 'KRAMA_SECRET_'}${ref.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
    if (fromEnv !== undefined) return fromEnv;
    if (!this.o.dir || !REF_FILE.test(ref)) return undefined;
    try {
      return (await readFile(join(this.o.dir, ref), 'utf8')).replace(/\r?\n$/, '');
    } catch {
      return undefined;
    }
  }
}

/**
 * Values a hosted runner was given for one spawn. They live only while that spawn is starting its process: the
 * process gets them in its environment and the runner forgets them, so a later agent on the same runner cannot read
 * what the broker did not issue to it.
 */
export class BrokeredSecrets {
  private readonly held = new Map<string, { value: string; n: number }>();

  /** Holds `values` until the returned function is called. */
  hold(values: Record<string, string>): () => void {
    const refs = Object.keys(values);
    for (const ref of refs) {
      const h = this.held.get(ref);
      if (h) h.n++;
      else this.held.set(ref, { value: values[ref]!, n: 1 });
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      for (const ref of refs) {
        const h = this.held.get(ref);
        if (h && --h.n <= 0) this.held.delete(ref);
      }
    };
  }

  get(ref: string): string | undefined {
    return this.held.get(ref)?.value;
  }
}
