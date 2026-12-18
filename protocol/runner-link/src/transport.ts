import { systemClock, type Clock } from './clock.js';

/**
 * One connection that carries text messages, in order, until it closes. A frame is one message. The link needs nothing
 * else from a transport: a WebSocket (M13.3a) and the in-memory pipe below both fit.
 *
 * - `send` on a closed transport does nothing.
 * - `close` is graceful: what was already sent is still delivered, then the other end sees the close.
 * - Each listener is called after it was added; a transport delivers no message before it has a listener.
 */
export interface Transport {
  readonly open: boolean;
  send(text: string): void;
  close(reason?: string): void;
  onMessage(listener: (text: string) => void): () => void;
  onClose(listener: (reason: string | undefined) => void): () => void;
}

/**
 * Where to dial, when it is not the connector's own address: another address of the same service that the control plane
 * named in a rescue `retry_at` and the runner accepted (`acceptRetryAt`). A connector that has one address may ignore it.
 */
export interface ConnectTarget {
  url: URL;
}

/** Dials a new connection to the other end (the runner side's view). Rejects when it cannot connect. */
export type Connector = (target?: ConnectTarget) => Promise<Transport>;

// ---- In memory -------------------------------------------------------------

/** What becomes of one message on the pipe. `drop` loses this one message only; `disconnect` cuts the pipe before it. */
export type FaultDecision = 'deliver' | 'drop' | 'disconnect';

export interface MemoryPipeOptions {
  clock?: Clock;
  /** Delay of each message, in ms. Messages stay in order whatever the delays. Default 0. */
  latencyMs?: number | ((text: string, from: 'a' | 'b') => number);
  /** Decides, per message sent, whether it arrives. Default: always. */
  fault?: (text: string, from: 'a' | 'b') => FaultDecision;
  /** Sees every message as it is sent and as it is delivered. For tests that check what crossed the wire. */
  observe?: (event: { type: 'send' | 'deliver'; from: 'a' | 'b'; text: string }) => void;
}

export interface MemoryPipe {
  a: Transport;
  b: Transport;
  /** Cuts the pipe: messages in flight are lost and both ends see a close. */
  disconnect(reason?: string): void;
  readonly connected: boolean;
}

class Emitter<T> {
  private listeners = new Set<(v: T) => void>();
  add(fn: (v: T) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(v: T): void {
    for (const fn of [...this.listeners]) fn(v);
  }
}

/** Two connected ends in one process. `a` is usually the runner, `b` the control plane. */
export function createMemoryPipe(options: MemoryPipeOptions = {}): MemoryPipe {
  const clock = options.clock ?? systemClock;
  const latency = options.latencyMs ?? 0;
  const pending = new Set<unknown>();
  let cut = false;

  class End implements Transport {
    readonly messages = new Emitter<string>();
    readonly closes = new Emitter<string | undefined>();
    closed = false;
    /** When the last message towards this end is due, so a later one never overtakes it. */
    lastDue = 0;
    peer!: End;

    constructor(readonly name: 'a' | 'b') {}

    get open(): boolean {
      return !this.closed && !cut;
    }

    send(text: string): void {
      if (!this.open) return;
      options.observe?.({ type: 'send', from: this.name, text });
      const decision = options.fault?.(text, this.name) ?? 'deliver';
      if (decision === 'disconnect') return disconnect('fault');
      if (decision === 'drop') return;
      const delay = typeof latency === 'function' ? latency(text, this.name) : latency;
      this.peer.deliver(text, this.name, Math.max(0, delay));
    }

    deliver(text: string, from: 'a' | 'b', delay: number): void {
      const due = Math.max(clock.now() + delay, this.lastDue);
      this.lastDue = due;
      const handle = clock.setTimeout(
        () => {
          pending.delete(handle);
          if (this.closed || cut) return;
          options.observe?.({ type: 'deliver', from, text });
          this.messages.emit(text);
        },
        Math.max(0, due - clock.now()),
      );
      pending.add(handle);
    }

    close(reason?: string): void {
      if (this.closed) return;
      this.closed = true;
      const peer = this.peer;
      // Graceful: the peer sees the close after what was already sent to it.
      const due = Math.max(clock.now(), peer.lastDue);
      const handle = clock.setTimeout(
        () => {
          pending.delete(handle);
          peer.finish(reason);
        },
        Math.max(0, due - clock.now()),
      );
      pending.add(handle);
      const own = clock.setTimeout(() => {
        pending.delete(own);
        this.finish(reason);
      }, 0);
      pending.add(own);
    }

    private finished = false;
    finish(reason: string | undefined): void {
      if (this.finished) return;
      this.finished = true;
      this.closed = true;
      this.closes.emit(reason);
    }

    onMessage(listener: (text: string) => void): () => void {
      return this.messages.add(listener);
    }

    onClose(listener: (reason: string | undefined) => void): () => void {
      return this.closes.add(listener);
    }
  }

  const a = new End('a');
  const b = new End('b');
  a.peer = b;
  b.peer = a;

  function disconnect(reason = 'disconnected'): void {
    if (cut) return;
    cut = true;
    for (const h of pending) clock.clearTimeout(h);
    pending.clear();
    clock.setTimeout(() => {
      a.finish(reason);
      b.finish(reason);
    }, 0);
  }

  return {
    a,
    b,
    disconnect,
    get connected() {
      return !cut && !a.closed && !b.closed;
    },
  };
}

export interface MemoryConnectorOptions extends MemoryPipeOptions {
  /** Called with each new pipe, so a test can cut it later. */
  onPipe?: (pipe: MemoryPipe) => void;
}

/**
 * A `Connector` for a runner in the same process: each call makes a new pipe, hands the server end to `accept`, and
 * resolves with the runner end. The in-process runner of a local install uses this.
 */
export function memoryConnector(
  accept: (serverEnd: Transport) => void,
  options: MemoryConnectorOptions = {},
): Connector {
  return () => {
    const pipe = createMemoryPipe(options);
    options.onPipe?.(pipe);
    accept(pipe.b);
    return Promise.resolve(pipe.a);
  };
}
