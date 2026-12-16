import { randomUUID } from 'node:crypto';
import type { ReplicaBus } from '@kramahq/engine';
import pg from 'pg';

/**
 * What the replica bus needs of a database: send a notification and hear the ones sent to a channel. Postgres and PGlite
 * both have `LISTEN/NOTIFY`, so the same bus runs on both; only this driver differs.
 */
export interface PgNotifier {
  notify(channel: string, payload: string): Promise<void>;
  /** Hears `channel`. Resolves once the database is listening. Returns the way to stop. */
  listen(channel: string, fn: (payload: string) => void): Promise<() => Promise<void>>;
  /** The listening connection was lost and has been re-established: notifications sent meanwhile were missed. */
  onReconnect(fn: () => void): () => void;
  close(): Promise<void>;
}

/** The part of an embedded database the driver needs (PGlite). */
export interface ListenClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
  listen(channel: string, fn: (payload: string) => void): Promise<() => Promise<void>>;
}

export function pgliteNotifier(client: ListenClient): PgNotifier {
  return {
    notify: async (channel, payload) => {
      await client.query('select pg_notify($1, $2)', [channel, payload]);
    },
    listen: (channel, fn) => client.listen(channel, fn),
    onReconnect: () => () => undefined, // in-process: the connection cannot be lost
    close: async () => undefined,
  };
}

/**
 * Postgres: notifications go through the pool; listening has a connection of its own, which is opened again (with a pause
 * that grows to 10 s) when it drops, and `onReconnect` tells callers to catch up from the database.
 */
export function pgNotifier(
  pool: pg.Pool,
  o: { onError?: (e: unknown, where: string) => void } = {},
): PgNotifier {
  const handlers = new Map<string, Set<(payload: string) => void>>();
  const reconnects = new Set<() => void>();
  let client: pg.Client | undefined;
  let connecting: Promise<pg.Client> | undefined;
  let closed = false;
  let pause = 250;

  const connect = (): Promise<pg.Client> =>
    (connecting ??= (async () => {
      for (;;) {
        const c = new pg.Client(pool.options);
        try {
          await c.connect();
          for (const channel of handlers.keys()) await c.query(`listen "${channel}"`);
          c.on('notification', (m) => {
            for (const fn of [...(handlers.get(m.channel) ?? [])]) {
              try {
                fn(m.payload ?? '');
              } catch (e) {
                o.onError?.(e, 'replica-bus');
              }
            }
          });
          const lost = () => {
            if (client !== c) return;
            client = connecting = undefined;
            if (closed) return;
            setTimeout(() => void again(), pause).unref();
          };
          c.on('error', lost);
          c.on('end', lost);
          client = c;
          pause = 250;
          return c;
        } catch (e) {
          await c.end().catch(() => undefined);
          if (closed) throw e;
          o.onError?.(e, 'replica-bus');
          await new Promise((r) => setTimeout(r, pause).unref());
          pause = Math.min(pause * 2, 10_000);
        }
      }
    })());

  const again = async () => {
    try {
      await connect();
      for (const fn of [...reconnects]) fn();
    } catch (e) {
      o.onError?.(e, 'replica-bus');
    }
  };

  return {
    notify: async (channel, payload) => {
      await pool.query('select pg_notify($1, $2)', [channel, payload]);
    },
    listen: async (channel, fn) => {
      let set = handlers.get(channel);
      const first = !set;
      if (!set) handlers.set(channel, (set = new Set()));
      set.add(fn);
      const c = await connect();
      if (first) await c.query(`listen "${channel}"`);
      return async () => {
        set.delete(fn);
      };
    },
    onReconnect: (fn) => {
      reconnects.add(fn);
      return () => reconnects.delete(fn);
    },
    close: async () => {
      closed = true;
      const c = client;
      client = undefined;
      await c?.end().catch(() => undefined);
    },
  };
}

type Wire =
  | { f: string; to?: string; t: string; m: unknown }
  | { f: string; to?: string; part: { id: string; i: number; n: number; s: string } };

/** A notification carries 8000 bytes at most. A bigger message goes in pieces of this many characters (4 bytes each at worst). */
const PIECE = 1500;
const WHOLE = 1800;
const PARTIAL_TTL_MS = 30_000;

export interface PgReplicaBusOptions {
  replicaId?: string;
  /** The channel every replica of a deployment listens on. Default `krama_replicas`. */
  channel?: string;
  onError?: (e: unknown, where: string) => void;
}

/**
 * The replica bus on `LISTEN/NOTIFY` (M13.6b). Every replica listens on one channel and sends to it; a message names its
 * sender, and its recipient when it has one, and the others ignore it. Sends are made one after another, so what one replica
 * sends arrives in the order it was sent. A message that does not fit one notification is split and put back together; the
 * pieces of one that was never completed are dropped after 30 s. Nothing is stored: a replica that was not listening misses
 * the message, which callers treat as a lost message (they retry from the database, or fail at a deadline).
 */
export class PgReplicaBus implements ReplicaBus {
  readonly replicaId: string;
  private readonly channel: string;
  private readonly topics = new Map<string, Set<(m: unknown, from: string) => void>>();
  private readonly resyncs = new Set<() => void>();
  private readonly partial = new Map<string, { pieces: string[]; got: number; at: number }>();
  private chain: Promise<unknown> = Promise.resolve();
  private stop: (() => Promise<void>) | undefined;
  private offReconnect: (() => void) | undefined;
  private closed = false;

  private constructor(
    private readonly notifier: PgNotifier,
    private readonly o: PgReplicaBusOptions,
  ) {
    this.replicaId = o.replicaId ?? `rep_${randomUUID()}`;
    this.channel = o.channel ?? 'krama_replicas';
  }

  /** Starts listening, then returns the bus. */
  static async open(notifier: PgNotifier, o: PgReplicaBusOptions = {}): Promise<PgReplicaBus> {
    const bus = new PgReplicaBus(notifier, o);
    bus.stop = await notifier.listen(bus.channel, (p) => bus.receive(p));
    bus.offReconnect = notifier.onReconnect(() => {
      for (const fn of [...bus.resyncs]) fn();
    });
    return bus;
  }

  publish(topic: string, message: unknown, to?: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const text = JSON.stringify({
      f: this.replicaId,
      ...(to ? { to } : {}),
      t: topic,
      m: message ?? null,
    });
    const bodies: string[] = [];
    if (text.length <= WHOLE) bodies.push(text);
    else {
      const id = randomUUID();
      const n = Math.ceil(text.length / PIECE);
      for (let i = 0; i < n; i++)
        bodies.push(
          JSON.stringify({
            f: this.replicaId,
            ...(to ? { to } : {}),
            part: { id, i, n, s: text.slice(i * PIECE, (i + 1) * PIECE) },
          } satisfies Wire),
        );
    }
    const sent = this.chain.then(async () => {
      for (const body of bodies) await this.notifier.notify(this.channel, body);
    });
    this.chain = sent.catch(() => undefined);
    return sent;
  }

  subscribe(topic: string, handler: (message: unknown, from: string) => void): () => void {
    let set = this.topics.get(topic);
    if (!set) this.topics.set(topic, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }

  onResync(fn: () => void): () => void {
    this.resyncs.add(fn);
    return () => this.resyncs.delete(fn);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.offReconnect?.();
    await this.chain;
    await this.stop?.().catch(() => undefined);
    await this.notifier.close();
  }

  private receive(payload: string): void {
    let w: Wire;
    try {
      w = JSON.parse(payload) as Wire;
    } catch {
      return;
    }
    if (w.f === this.replicaId || (w.to !== undefined && w.to !== this.replicaId)) return;
    if ('part' in w) {
      const { id, i, n, s } = w.part;
      const now = Date.now();
      for (const [k, p] of this.partial) if (now - p.at > PARTIAL_TTL_MS) this.partial.delete(k);
      let p = this.partial.get(`${w.f}/${id}`);
      if (!p)
        this.partial.set(`${w.f}/${id}`, (p = { pieces: new Array<string>(n), got: 0, at: now }));
      if (p.pieces[i] === undefined) {
        p.pieces[i] = s;
        p.got++;
      }
      if (p.got < n) return;
      this.partial.delete(`${w.f}/${id}`);
      return this.receive(p.pieces.join(''));
    }
    for (const h of [...(this.topics.get(w.t) ?? [])]) {
      try {
        h(w.m, w.f);
      } catch (e) {
        this.o.onError?.(e, 'replica-bus');
      }
    }
  }
}
