export interface SpoolOptions {
  /** Most entries held. Default 10 000. */
  maxEntries?: number;
  /** Most bytes held, as `size` counts them. Default 16 MiB. */
  maxBytes?: number;
}

export interface SpoolStats {
  /** Entries waiting now. */
  queued: number;
  /** Bytes waiting now. */
  bytes: number;
  /** Entries taken in since the start. */
  accepted: number;
  /** Entries refused because the spool was full. */
  refused: number;
}

/**
 * A bounded queue, in arrival order, for what must reach the control plane but cannot now (ADR-0035: agents keep
 * working while the connection is down). When it is full a new entry is refused rather than an old one dropped, so the
 * agent that sent it gets an error it can see and what is held stays an unbroken sequence. It is kept in memory; a
 * spool that survives a restart of the runner is an open question of the protocol.
 */
export class Spool<T> {
  private readonly items: { item: T; size: number }[] = [];
  private bytes = 0;
  private accepted = 0;
  private refused = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(
    private readonly size: (item: T) => number,
    o: SpoolOptions = {},
  ) {
    this.maxEntries = o.maxEntries ?? 10_000;
    this.maxBytes = o.maxBytes ?? 16 * 1024 * 1024;
  }

  /** Adds an entry at the end. `false` when it does not fit. */
  push(item: T): boolean {
    const size = this.size(item);
    if (this.items.length >= this.maxEntries || this.bytes + size > this.maxBytes) {
      this.refused++;
      return false;
    }
    this.items.push({ item, size });
    this.bytes += size;
    this.accepted++;
    return true;
  }

  /** The oldest entry, left in place. */
  peek(): T | undefined {
    return this.items[0]?.item;
  }

  /** Removes the oldest entry, once it has been delivered. */
  shift(): T | undefined {
    const first = this.items.shift();
    if (first) this.bytes -= first.size;
    return first?.item;
  }

  get length(): number {
    return this.items.length;
  }

  stats(): SpoolStats {
    return {
      queued: this.items.length,
      bytes: this.bytes,
      accepted: this.accepted,
      refused: this.refused,
    };
  }
}
