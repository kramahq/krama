import type { ReplicaBus } from '../../ports/replicas.js';

/** Why a call or stream to another replica failed. `code` is the peer's own when it answered, else one of the below. */
export class RelayError extends Error {
  override name = 'RelayError';
  constructor(
    /** `timeout`, `gone` (the replica left), `closed`, `no_handler`, or the code the handler threw. */
    readonly code: string,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

/** Thrown by a handler to answer with a code and data the caller can read. */
export class RelayFailure extends Error {
  override name = 'RelayFailure';
  constructor(
    readonly code: string,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

const TOPIC = 'relay';
/** Raw bytes in one stream frame: a frame is base64 in JSON and must fit one notification of the transport. */
const CHUNK = 3072;
/** Bytes the sender may have in flight before the receiver has read them. */
const WINDOW = 64 * 1024;

type Frame =
  | { k: 'call'; id: string; method: string; params: unknown }
  | {
      k: 'ret';
      id: string;
      ok: boolean;
      result?: unknown;
      code?: string;
      message?: string;
      data?: unknown;
    }
  | { k: 'open'; id: string; method: string; params: unknown }
  | {
      k: 'p';
      id: string;
      f: 'head' | 'data' | 'end' | 'abort' | 'credit';
      v?: unknown;
      b?: string;
      n?: number;
      code?: string;
      message?: string;
    };

/** One end of a byte stream between two replicas, with a head each way (the HTTP status line and headers, say). */
export interface RelayPipe {
  readonly id: string;
  /** The replica at the other end. */
  readonly peer: string;
  /** What the peer sent as its head. */
  readonly head: Promise<unknown>;
  sendHead(head: unknown): Promise<void>;
  /** What the peer wrote. Reading it gives the peer credit to write more. */
  readonly incoming: AsyncIterable<Uint8Array> & { read(): Promise<Uint8Array | undefined> };
  /** Sends bytes. Waits while the peer has not read the last ones. */
  write(data: Uint8Array): Promise<void>;
  /** This end has nothing more to write. */
  end(): Promise<void>;
  /** Ends the stream for both ends. */
  abort(code?: string, message?: string): void;
  /** Resolves when both ends ended; rejects with `RelayError` when it was aborted or the peer left. */
  readonly done: Promise<void>;
}

class Pipe implements RelayPipe {
  readonly head: Promise<unknown>;
  readonly done: Promise<void>;
  readonly incoming: RelayPipe['incoming'];
  private resolveHead!: (v: unknown) => void;
  private resolveDone!: () => void;
  private rejectDone!: (e: Error) => void;
  private queue: Uint8Array[] = [];
  private waiter: (() => void) | undefined;
  private remoteEnded = false;
  private localEnded = false;
  private failure: RelayError | undefined;
  private credit = WINDOW;
  private creditWaiter: (() => void) | undefined;
  private finished = false;

  constructor(
    readonly id: string,
    readonly peer: string,
    private readonly send: (frame: Frame) => Promise<void>,
    private readonly drop: (id: string) => void,
  ) {
    this.head = new Promise<unknown>((resolve, reject) => {
      this.resolveHead = resolve;
      this.headReject = reject;
    });
    this.head.catch(() => undefined);
    this.done = new Promise<void>((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    this.done.catch(() => undefined);
    const read = async (): Promise<Uint8Array | undefined> => {
      for (;;) {
        if (this.failure) throw this.failure;
        const chunk = this.queue.shift();
        if (chunk) {
          void this.send({ k: 'p', id, f: 'credit', n: chunk.length }).catch(() => undefined);
          this.maybeFinish();
          return chunk;
        }
        if (this.remoteEnded) {
          this.maybeFinish();
          return undefined;
        }
        await new Promise<void>((r) => (this.waiter = r));
      }
    };
    this.incoming = {
      read,
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const c = await read();
          if (c === undefined) return;
          yield c;
        }
      },
    };
  }

  private headReject!: (e: Error) => void;

  async sendHead(head: unknown): Promise<void> {
    await this.send({ k: 'p', id: this.id, f: 'head', v: head });
  }

  async write(data: Uint8Array): Promise<void> {
    for (let at = 0; at < data.length; at += CHUNK) {
      const piece = data.subarray(at, at + CHUNK);
      while (this.credit < piece.length) {
        if (this.failure) throw this.failure;
        await new Promise<void>((r) => (this.creditWaiter = r));
      }
      if (this.failure) throw this.failure;
      this.credit -= piece.length;
      await this.send({ k: 'p', id: this.id, f: 'data', b: Buffer.from(piece).toString('base64') });
    }
  }

  async end(): Promise<void> {
    if (this.localEnded) return;
    this.localEnded = true;
    await this.send({ k: 'p', id: this.id, f: 'end' });
    this.maybeFinish();
  }

  abort(code = 'aborted', message = 'The stream was aborted'): void {
    if (this.finished) return;
    void this.send({ k: 'p', id: this.id, f: 'abort', code, message }).catch(() => undefined);
    this.fail(new RelayError(code, message));
  }

  /** @internal */
  receive(f: Extract<Frame, { k: 'p' }>): void {
    switch (f.f) {
      case 'head':
        this.resolveHead(f.v);
        break;
      case 'data':
        this.queue.push(new Uint8Array(Buffer.from(f.b ?? '', 'base64')));
        this.waiter?.();
        break;
      case 'end':
        this.remoteEnded = true;
        this.waiter?.();
        this.maybeFinish();
        break;
      case 'credit':
        this.credit += f.n ?? 0;
        this.creditWaiter?.();
        break;
      case 'abort':
        this.fail(new RelayError(f.code ?? 'aborted', f.message ?? 'The peer aborted the stream'));
        break;
    }
  }

  /** @internal */
  fail(e: RelayError): void {
    if (this.finished) return;
    this.finished = true;
    this.failure = e;
    this.queue = [];
    this.headReject(e);
    this.waiter?.();
    this.creditWaiter?.();
    this.rejectDone(e);
    this.drop(this.id);
  }

  private maybeFinish(): void {
    if (this.finished || !this.localEnded || !this.remoteEnded || this.queue.length) return;
    this.finished = true;
    this.resolveDone();
    this.drop(this.id);
  }
}

export interface RelayOptions {
  /** How long a call waits for its answer. Default 30 s. */
  deadlineMs?: number;
  onError?: (e: unknown, where: string) => void;
}

/**
 * Calls and byte streams between replicas, over the bus: the way a replica asks another to do what only it can (send
 * a control request to a runner whose socket it holds, serve an agent's call for a run it drives). A call is one
 * request and one answer; a pipe carries a stream both ways, with credit so a slow reader is not flooded. Nothing is
 * retried: the bus is at most once, and a request that was sent may have been served.
 */
export class Relay {
  private readonly handlers = new Map<
    string,
    (params: unknown, from: string) => Promise<unknown>
  >();
  private readonly pipeHandlers = new Map<
    string,
    (params: unknown, pipe: RelayPipe, from: string) => void
  >();
  private readonly pending = new Map<
    string,
    { peer: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: unknown }
  >();
  private readonly pipes = new Map<string, Pipe>();
  private readonly off: () => void;
  private next = 0;
  private closed = false;

  constructor(
    private readonly bus: ReplicaBus,
    private readonly o: RelayOptions = {},
  ) {
    this.off = bus.subscribe(TOPIC, (m, from) => this.receive(m as Frame, from));
  }

  get replicaId(): string {
    return this.bus.replicaId;
  }

  /** Answers calls to `method`. A thrown `RelayFailure` reaches the caller with its code and data. */
  handle(method: string, fn: (params: unknown, from: string) => Promise<unknown> | unknown): void {
    this.handlers.set(method, async (p, f) => fn(p, f));
  }

  /** Takes streams opened to `method`. The handler owns the pipe from then on. */
  handlePipe(method: string, fn: (params: unknown, pipe: RelayPipe, from: string) => void): void {
    this.pipeHandlers.set(method, fn);
  }

  /** Calls `method` on another replica. */
  call<T = unknown>(
    to: string,
    method: string,
    params: unknown,
    o: { deadlineMs?: number } = {},
  ): Promise<T> {
    if (this.closed) return Promise.reject(new RelayError('closed', 'The relay is closed'));
    const id = `${this.bus.replicaId}:${++this.next}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new RelayError('timeout', `${method} on ${to} did not answer`));
        },
        o.deadlineMs ?? this.o.deadlineMs ?? 30_000,
      );
      (timer as { unref?: () => void }).unref?.();
      this.pending.set(id, { peer: to, resolve: resolve as (v: unknown) => void, reject, timer });
      this.bus.publish(TOPIC, { k: 'call', id, method, params } satisfies Frame, to).catch((e) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new RelayError('unreachable', String(e)));
      });
    });
  }

  /** Opens a stream to `method` on another replica. The peer's head is its answer. */
  openPipe(to: string, method: string, params: unknown): RelayPipe {
    const id = `${this.bus.replicaId}:${++this.next}`;
    const pipe = this.makePipe(id, to);
    this.bus
      .publish(TOPIC, { k: 'open', id, method, params } satisfies Frame, to)
      .catch((e) => pipe.fail(new RelayError('unreachable', String(e))));
    return pipe;
  }

  /** A replica left (its heartbeat stopped): what waits on it fails now instead of at its deadline. */
  peerGone(replicaId: string): void {
    for (const [id, c] of [...this.pending]) {
      if (c.peer !== replicaId) continue;
      clearTimeout(c.timer as NodeJS.Timeout);
      this.pending.delete(id);
      c.reject(new RelayError('gone', `Replica ${replicaId} is gone`));
    }
    for (const p of [...this.pipes.values()])
      if (p.peer === replicaId) p.fail(new RelayError('gone', `Replica ${replicaId} is gone`));
  }

  close(): void {
    this.closed = true;
    this.off();
    for (const [id, c] of [...this.pending]) {
      clearTimeout(c.timer as NodeJS.Timeout);
      this.pending.delete(id);
      c.reject(new RelayError('closed', 'The relay is closed'));
    }
    for (const p of [...this.pipes.values()])
      p.fail(new RelayError('closed', 'The relay is closed'));
  }

  private makePipe(id: string, peer: string): Pipe {
    const pipe = new Pipe(
      id,
      peer,
      (frame) => this.bus.publish(TOPIC, frame, peer),
      (pid) => this.pipes.delete(pid),
    );
    this.pipes.set(id, pipe);
    return pipe;
  }

  private receive(f: Frame, from: string): void {
    try {
      switch (f.k) {
        case 'call':
          void this.serveCall(f, from);
          break;
        case 'ret': {
          const c = this.pending.get(f.id);
          if (!c || c.peer !== from) return;
          clearTimeout(c.timer as NodeJS.Timeout);
          this.pending.delete(f.id);
          if (f.ok) c.resolve(f.result);
          else c.reject(new RelayError(f.code ?? 'internal', f.message ?? 'failed', f.data));
          break;
        }
        case 'open': {
          const handler = this.pipeHandlers.get(f.method);
          const pipe = this.makePipe(f.id, from);
          if (!handler) return pipe.abort('no_handler', `No handler for ${f.method}`);
          handler(f.params, pipe, from);
          break;
        }
        case 'p': {
          const pipe = this.pipes.get(f.id);
          if (pipe && pipe.peer === from) pipe.receive(f);
          break;
        }
      }
    } catch (e) {
      this.o.onError?.(e, 'relay');
    }
  }

  private async serveCall(f: Extract<Frame, { k: 'call' }>, from: string): Promise<void> {
    const handler = this.handlers.get(f.method);
    let ret: Frame;
    if (!handler)
      ret = {
        k: 'ret',
        id: f.id,
        ok: false,
        code: 'no_handler',
        message: `No handler for ${f.method}`,
      };
    else {
      try {
        ret = { k: 'ret', id: f.id, ok: true, result: (await handler(f.params, from)) ?? null };
      } catch (e) {
        ret =
          e instanceof RelayFailure
            ? { k: 'ret', id: f.id, ok: false, code: e.code, message: e.message, data: e.data }
            : {
                k: 'ret',
                id: f.id,
                ok: false,
                code: 'internal',
                message: e instanceof Error ? e.message : String(e),
              };
        if (!(e instanceof RelayFailure)) this.o.onError?.(e, `relay:${f.method}`);
      }
    }
    await this.bus.publish(TOPIC, ret, from).catch(() => undefined);
  }
}
