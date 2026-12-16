import type { ReplicaBus } from '../../ports/replicas.js';

type Handler = (message: unknown, from: string) => void;

/**
 * An in-process network of replicas: the bus tests and an embedded multi-replica host use, and the model of what a real
 * transport does (at most once, in order from one sender, never to the sender). Messages are copied (as JSON would be)
 * and delivered after the sender returns, never inside its call. `cut` drops what is sent to or from a replica, to
 * test a partition.
 */
export class MemoryReplicaNetwork {
  private readonly members = new Map<string, MemoryReplicaBus>();
  private readonly cutOff = new Set<string>();
  private queue: (() => void)[] = [];
  private draining = false;

  /** Connects a replica. Its id must not be in use. */
  join(replicaId: string): MemoryReplicaBus {
    if (this.members.has(replicaId))
      throw new Error(`Replica ${replicaId} is already on this network`);
    const bus = new MemoryReplicaBus(replicaId, this);
    this.members.set(replicaId, bus);
    return bus;
  }

  /** Stops delivering to and from a replica (it still thinks it is connected). */
  cut(replicaId: string): void {
    this.cutOff.add(replicaId);
  }

  /** Delivers again; every replica is told to resynchronise, as after a lost connection. */
  heal(replicaId: string): void {
    this.cutOff.delete(replicaId);
    for (const bus of this.members.values()) bus.resync();
  }

  /** @internal */
  leave(replicaId: string): void {
    this.members.delete(replicaId);
  }

  /** @internal */
  send(from: string, topic: string, message: unknown, to?: string): void {
    if (this.cutOff.has(from)) return;
    const copy = JSON.parse(JSON.stringify(message ?? null)) as unknown;
    for (const [id, bus] of this.members) {
      if (id === from || (to !== undefined && id !== to) || this.cutOff.has(id)) continue;
      this.queue.push(() => bus.deliver(topic, copy, from));
    }
    this.drain();
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    queueMicrotask(() => {
      try {
        // Messages sent while delivering are delivered after those already waiting: one order for everyone.
        while (this.queue.length) this.queue.shift()!();
      } finally {
        this.draining = false;
      }
    });
  }
}

export class MemoryReplicaBus implements ReplicaBus {
  private readonly topics = new Map<string, Set<Handler>>();
  private readonly resyncs = new Set<() => void>();
  private closed = false;

  constructor(
    readonly replicaId: string,
    private readonly net: MemoryReplicaNetwork,
  ) {}

  async publish(topic: string, message: unknown, to?: string): Promise<void> {
    if (this.closed) return;
    this.net.send(this.replicaId, topic, message, to);
  }

  subscribe(topic: string, handler: Handler): () => void {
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
    this.net.leave(this.replicaId);
  }

  /** @internal */
  deliver(topic: string, message: unknown, from: string): void {
    if (this.closed) return;
    for (const h of [...(this.topics.get(topic) ?? [])]) {
      try {
        h(message, from);
      } catch {
        /* a handler's failure is its own */
      }
    }
  }

  /** @internal */
  resync(): void {
    for (const fn of [...this.resyncs]) fn();
  }
}
