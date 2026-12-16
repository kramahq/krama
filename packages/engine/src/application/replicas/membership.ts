import type { ReplicaBus, ReplicaDirectory } from '../../ports/replicas.js';

export interface MembershipOptions {
  bus: ReplicaBus;
  directory: ReplicaDirectory;
  /** The time of day, so tests move it by hand. Default the wall clock. */
  clock?: () => Date;
  /** How often this replica writes its heartbeat and reads the others'. Default 5 s; 0 turns the timer off (call `tick`). */
  heartbeatMs?: number;
  /** A replica not heard from for this long is gone. Default 20 s. */
  ttlMs?: number;
  /** What this replica says about itself in the directory (version, address). */
  info?: () => Record<string, unknown>;
  onError?: (e: unknown, where: string) => void;
}

export type MembershipChange = { type: 'join' | 'leave'; replicaId: string };

const TOPIC = 'membership';

/**
 * Which replicas are alive. Each writes a heartbeat row and reads the others'; a replica that stops is gone after the ttl,
 * or at once when it says goodbye on the bus. Everything that waits on another replica (a relayed call, a lease it holds)
 * is failed or taken over on that signal.
 */
export class Membership {
  private readonly live = new Set<string>();
  private readonly listeners = new Set<(c: MembershipChange) => void>();
  private timer: NodeJS.Timeout | undefined;
  private readonly off: (() => void)[] = [];
  private readonly clock: () => Date;
  private stopped = false;

  constructor(private readonly o: MembershipOptions) {
    this.clock = o.clock ?? (() => new Date());
    this.live.add(o.bus.replicaId);
    this.off.push(
      o.bus.subscribe(TOPIC, (m, from) => {
        const t = (m as { t?: string } | null)?.t;
        if (t === 'bye') this.mark(from, false);
        else if (t === 'hello') this.mark(from, true);
      }),
      // After a lost connection a goodbye may have been missed: look again.
      o.bus.onResync(() => void this.tick().catch((e) => o.onError?.(e, 'membership'))),
    );
  }

  get replicaId(): string {
    return this.o.bus.replicaId;
  }

  async start(): Promise<void> {
    await this.tick();
    await this.o.bus.publish(TOPIC, { t: 'hello' }).catch(() => undefined);
    const every = this.o.heartbeatMs ?? 5_000;
    if (every > 0) {
      this.timer = setInterval(() => {
        void this.tick().catch((e) => this.o.onError?.(e, 'membership'));
      }, every);
      this.timer.unref();
    }
  }

  /** Writes the heartbeat and reads who is alive. Joins and leaves are reported to `onChange`. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    const now = this.clock();
    await this.o.directory.heartbeat({
      id: this.replicaId,
      now,
      info: this.o.info?.() ?? {},
    });
    const since = new Date(now.getTime() - (this.o.ttlMs ?? 20_000));
    const seen = new Set((await this.o.directory.live(since)).map((r) => r.id));
    seen.add(this.replicaId);
    for (const id of seen) this.mark(id, true);
    for (const id of [...this.live]) if (!seen.has(id)) this.mark(id, false);
  }

  isLive(replicaId: string): boolean {
    return this.live.has(replicaId);
  }

  liveIds(): string[] {
    return [...this.live];
  }

  onChange(fn: (c: MembershipChange) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Says goodbye (peers take over at once) and stops the heartbeat. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    for (const off of this.off.splice(0)) off();
    await this.o.bus.publish(TOPIC, { t: 'bye' }).catch(() => undefined);
    await this.o.directory.remove(this.replicaId).catch(() => undefined);
  }

  private mark(id: string, alive: boolean): void {
    if (id === this.replicaId) return;
    if (alive === this.live.has(id)) return;
    if (alive) this.live.add(id);
    else this.live.delete(id);
    for (const fn of [...this.listeners]) {
      try {
        fn({ type: alive ? 'join' : 'leave', replicaId: id });
      } catch (e) {
        this.o.onError?.(e, 'membership');
      }
    }
  }
}
