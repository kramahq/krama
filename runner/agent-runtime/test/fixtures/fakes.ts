import type {
  RuntimeClock,
  RuntimeEvent,
  RuntimeEventSink,
  RuntimeIds,
  SecretSource,
} from '../../src/index.js';

/** Small stand-ins for what a runner gives the runtime. The runtime imports nothing of the control plane, nor do its tests. */

export class FakeClock implements RuntimeClock {
  constructor(private t = Date.parse('2026-10-03T09:00:00.000Z')) {}
  now(): Date {
    return new Date(this.t);
  }
}

/** `agt_000001`-style ids: sortable and deterministic. */
export class SequentialIds implements RuntimeIds {
  private n = 0;
  next<P extends string>(prefix: P): `${P}_${string}` {
    return `${prefix}_${String(++this.n).padStart(6, '0')}`;
  }
}

export class StaticSecretResolver implements SecretSource {
  constructor(private readonly values: Record<string, string> = {}) {}
  async resolve(ref: string): Promise<string | undefined> {
    return this.values[ref];
  }
}

/** Keeps every event the runtime reports, in order. */
export class InMemoryEventLog implements RuntimeEventSink {
  private readonly events: RuntimeEvent[] = [];
  async append(event: RuntimeEvent): Promise<RuntimeEvent> {
    this.events.push(structuredClone(event));
    return event;
  }
  async read(): Promise<RuntimeEvent[]> {
    return structuredClone(this.events);
  }
}
