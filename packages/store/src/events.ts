import {
  CursorGoneError,
  type Clock,
  type EventDraft,
  type EventLog,
  type EventReadOptions,
  type OrgScoped,
} from '@kramahq/engine';
import type { EventEnvelope, OrgId } from '@kramahq/contract';
import { and, asc, desc, eq, gt, like, lt, max, min, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from './db.js';
import { events } from './schema.js';
import { OrgDb, type RlsAccess } from './scope.js';

export interface PgEventLogOptions {
  clock?: Clock;
  /** Keep at least this many of the newest events. Default 100 000. */
  retainCount?: number;
  /** Never prune events newer than this (contract: at least 24 h). Default 24 h; 0 = count only. */
  retainMs?: number;
  /** Prune every N appends. Default 500. */
  pruneEvery?: number;
}

export const cursorOf = (seq: number): string => String(seq).padStart(9, '0');

/** One SQL condition per topic (same vocabulary as the in-memory log); no topics means everything. */
function topicCondition(topics: string[] | undefined): SQL | undefined {
  if (!topics || topics.length === 0) return undefined;
  const conds = topics.map((t): SQL => {
    const [kind, id] = t.split(':') as [string, string | undefined];
    switch (kind) {
      case 'run':
        return id ? eq(events.runId, id) : sql`false`;
      case 'runs':
        return like(events.type, 'run.%');
      case 'inbox':
        return like(events.type, 'decision.%');
      case 'agent':
        return id ? and(eq(events.subjectType, 'agent'), eq(events.subjectId, id))! : sql`false`;
      case 'agents':
        return like(events.type, 'agent.%');
      case 'memory':
        return like(events.type, 'memory.%');
      case 'schedules':
        return like(events.type, 'schedule.%');
      case 'packs':
        return like(events.type, 'pack.%');
      case 'operations':
        return (
          id
            ? and(like(events.type, 'operation.%'), eq(events.subjectId, id))
            : like(events.type, 'operation.%')
        )!;
      case 'audit':
        return eq(events.type, 'audit.recorded');
      default:
        return sql`false`;
    }
  });
  return or(...conds);
}

/** Matches an envelope against topics in process (for live subscribers). */
function matches(e: EventEnvelope, topics: string[] | undefined): boolean {
  if (!topics || topics.length === 0) return true;
  return topics.some((t) => {
    const [kind, id] = t.split(':') as [string, string | undefined];
    switch (kind) {
      case 'run':
        return e.runId === id;
      case 'runs':
        return e.type.startsWith('run.');
      case 'inbox':
        return e.type.startsWith('decision.');
      case 'agent':
        return e.subject.type === 'agent' && e.subject.id === id;
      case 'agents':
        return e.type.startsWith('agent.');
      case 'memory':
        return e.type.startsWith('memory.');
      case 'schedules':
        return e.type.startsWith('schedule.');
      case 'packs':
        return e.type.startsWith('pack.');
      case 'operations':
        return e.type.startsWith('operation.') && (!id || e.subject.id === id);
      case 'audit':
        return e.type === 'audit.recorded';
      default:
        return false;
    }
  });
}

type Listener = { orgId: OrgId; fn: (e: EventEnvelope) => void; topics?: string[] };

/** What the logs of several replicas on one database share: who is listening here, and how this replica tells the others. */
interface Shared {
  listeners: Set<Listener>;
  appends: Map<OrgId, number>;
  /** Tells the other replicas an event was appended (set by `connectReplicas`). */
  remote: { publish?: (orgId: OrgId, seq: number) => void };
  /** Event numbers already handed to this replica's listeners, per organisation, newest last (bounded). */
  delivered: Map<OrgId, Set<number>>;
}

const DELIVERED_KEPT = 2000;

const row2env = (r: typeof events.$inferSelect): EventEnvelope => {
  const body = r.data as { data: unknown; actor?: EventEnvelope['actor'] };
  return {
    id: cursorOf(r.seq),
    type: r.type,
    at: r.at,
    schema: 1,
    ...(r.runId ? { runId: r.runId as EventEnvelope['runId'] } : {}),
    subject: { type: r.subjectType, id: r.subjectId },
    ...(body.actor ? { actor: body.actor } : {}),
    data: body.data,
  };
};

/**
 * The event logs of every organisation on one database (ADR-0036). `forOrg` hands out one organisation's log: it reads,
 * counts, prunes and delivers that organisation's events only.
 */
export class PgEventLogs implements OrgScoped<PgEventLog> {
  private readonly shared: Shared = {
    listeners: new Set(),
    appends: new Map(),
    remote: {},
    delivered: new Map(),
  };
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
    private readonly o: PgEventLogOptions = {},
  ) {}
  forOrg(orgId: OrgId): PgEventLog {
    return new PgEventLog(new OrgDb(this.db, orgId, this.access), this.o, this.shared);
  }

  /**
   * Several replicas share this database (M13.6b): `publish` is told of every event this replica appends, so it can tell the
   * others, and `deliverRemote` hands an event another replica appended to the subscribers here. A subscriber on any replica
   * then sees events appended by any other, in the order they arrive, each once.
   */
  connectReplicas(publish: (orgId: OrgId, seq: number) => void): void {
    this.shared.remote.publish = publish;
  }

  /** An event another replica appended: reads it and delivers it to the subscribers of its organisation here. */
  async deliverRemote(orgId: OrgId, seq: number): Promise<void> {
    if (!this.hasListeners(orgId) || this.wasDelivered(orgId, seq)) return;
    const row = await this.forOrg(orgId).readSeq(seq);
    if (row) this.deliver(orgId, row);
  }

  /**
   * After the notification channel dropped and came back: reads what was appended since the newest event delivered here
   * and delivers it. Only organisations with subscribers are read.
   */
  async catchUp(): Promise<void> {
    const orgs = new Set([...this.shared.listeners].map((l) => l.orgId));
    for (const orgId of orgs) {
      const seen = this.shared.delivered.get(orgId);
      const newest = seen && seen.size ? Math.max(...seen) : undefined;
      if (newest === undefined) continue;
      // One batch: a longer gap is closed by the next resync, or by clients resuming with their cursor.
      for (const e of await this.forOrg(orgId).readAfterSeq(newest, 500)) this.deliver(orgId, e);
    }
  }

  private hasListeners(orgId: OrgId): boolean {
    for (const l of this.shared.listeners) if (l.orgId === orgId) return true;
    return false;
  }

  private wasDelivered(orgId: OrgId, seq: number): boolean {
    return this.shared.delivered.get(orgId)?.has(seq) ?? false;
  }

  private deliver(orgId: OrgId, env: EventEnvelope): void {
    const seq = Number(env.id);
    if (markDelivered(this.shared, orgId, seq)) return;
    for (const l of this.shared.listeners)
      if (l.orgId === orgId && matches(env, l.topics)) l.fn(structuredClone(env));
  }
}

/** Notes that an event was delivered here. Returns whether it already had been. */
function markDelivered(shared: Shared, orgId: OrgId, seq: number): boolean {
  let set = shared.delivered.get(orgId);
  if (!set) shared.delivered.set(orgId, (set = new Set()));
  if (set.has(seq)) return true;
  set.add(seq);
  if (set.size > DELIVERED_KEPT) set.delete(set.values().next().value!);
  return false;
}

/**
 * One organisation's `EventLog` on the database: persisted, cursor-ordered, replayable. Clients that drop resume with the
 * last cursor and receive exactly what they missed; a cursor older than retention gets `CursorGoneError` (HTTP 410).
 * Cursors come from one sequence for the whole database, so an organisation's cursors increase but skip the numbers of
 * other organisations' events.
 */
export class PgEventLog implements EventLog {
  private readonly listeners: Set<Listener>;
  private readonly appends: Map<OrgId, number>;
  private readonly shared: Shared;
  private readonly retainCount: number;
  private readonly retainMs: number;
  private readonly pruneEvery: number;
  private readonly now: () => Date;
  private readonly orgId: OrgId;

  constructor(
    private readonly s: OrgDb,
    o: PgEventLogOptions = {},
    shared: Shared = {
      listeners: new Set(),
      appends: new Map(),
      remote: {},
      delivered: new Map(),
    },
  ) {
    this.orgId = s.orgId;
    this.shared = shared;
    this.listeners = shared.listeners;
    this.appends = shared.appends;
    this.retainCount = o.retainCount ?? 100_000;
    this.retainMs = o.retainMs ?? 24 * 3_600_000;
    this.pruneEvery = o.pruneEvery ?? 500;
    this.now = o.clock ? () => o.clock!.now() : () => new Date();
  }

  private mine() {
    return eq(events.orgId, this.orgId);
  }

  async append(d: EventDraft): Promise<EventEnvelope> {
    const at = this.now().toISOString();
    const [row] = await this.s.run((db) =>
      db
        .insert(events)
        .values({
          orgId: this.orgId,
          type: d.type,
          at,
          runId: d.runId ?? null,
          subjectType: d.subject.type,
          subjectId: d.subject.id,
          data: { data: d.data ?? null, ...(d.actor ? { actor: d.actor } : {}) },
        })
        .returning({ seq: events.seq }),
    );
    const env: EventEnvelope = { ...structuredClone(d), id: cursorOf(row!.seq), at, schema: 1 };
    markDelivered(this.shared, this.orgId, row!.seq);
    for (const l of this.listeners)
      if (l.orgId === this.orgId && matches(env, l.topics)) l.fn(structuredClone(env));
    this.shared.remote.publish?.(this.orgId, row!.seq);
    const n = (this.appends.get(this.orgId) ?? 0) + 1;
    this.appends.set(this.orgId, n);
    if (n % this.pruneEvery === 0 || this.retainCount < 1000)
      await this.prune().catch(() => undefined);
    return env;
  }

  async read(o: EventReadOptions = {}): Promise<EventEnvelope[]> {
    const after = o.after ? Number(o.after) : 0;
    return this.s.run(async (db) => {
      if (o.after !== undefined && Number.isFinite(after) && after > 0) {
        const [m] = await db
          .select({ floor: min(events.seq) })
          .from(events)
          .where(this.mine());
        // Gone when the cursor is below the oldest event kept. The sequence is shared with other organisations, so
        // this also answers 410 in the rare case that the cursor's own event was the newest one pruned.
        if (m?.floor != null && after + 1 < m.floor) throw new CursorGoneError(o.after);
      }
      const rows = await db
        .select()
        .from(events)
        .where(and(this.mine(), gt(events.seq, after), topicCondition(o.topics)))
        .orderBy(asc(events.seq))
        .limit(o.limit ?? 200);
      return rows.map((r) => {
        const body = r.data as { data: unknown; actor?: EventEnvelope['actor'] };
        return {
          id: cursorOf(r.seq),
          type: r.type,
          at: r.at,
          schema: 1,
          ...(r.runId ? { runId: r.runId as EventEnvelope['runId'] } : {}),
          subject: { type: r.subjectType, id: r.subjectId },
          ...(body.actor ? { actor: body.actor } : {}),
          data: body.data,
        };
      });
    });
  }

  /** One event by its number, or `undefined` when it is not there (pruned). */
  async readSeq(seq: number): Promise<EventEnvelope | undefined> {
    const rows = await this.s.run((db) =>
      db
        .select()
        .from(events)
        .where(and(this.mine(), eq(events.seq, seq)))
        .limit(1),
    );
    return rows[0] ? row2env(rows[0]) : undefined;
  }

  /** The events after a number, oldest first, whatever their topic. */
  async readAfterSeq(seq: number, limit: number): Promise<EventEnvelope[]> {
    const rows = await this.s.run((db) =>
      db
        .select()
        .from(events)
        .where(and(this.mine(), gt(events.seq, seq)))
        .orderBy(asc(events.seq))
        .limit(limit),
    );
    return rows.map(row2env);
  }

  subscribe(fn: (e: EventEnvelope) => void, topics?: string[]): () => void {
    const l: Listener = { orgId: this.orgId, fn, ...(topics ? { topics } : {}) };
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  async latestCursor(): Promise<string | undefined> {
    const [m] = await this.s.run((db) =>
      db
        .select({ top: max(events.seq) })
        .from(events)
        .where(this.mine()),
    );
    return m?.top != null ? cursorOf(m.top) : undefined;
  }

  /**
   * Drops this organisation's events beyond the count that are also older than the age floor. Returns how many were
   * removed.
   */
  async prune(): Promise<number> {
    return this.s.run(async (db) => {
      // The newest event that falls outside the count; it and everything older may go.
      const [edge] = await db
        .select({ seq: events.seq })
        .from(events)
        .where(this.mine())
        .orderBy(desc(events.seq))
        .limit(1)
        .offset(this.retainCount);
      if (!edge) return 0;
      const cutoffAt = new Date(this.now().getTime() - this.retainMs).toISOString();
      const old = lt(events.seq, edge.seq + 1);
      const gone = await db
        .delete(events)
        .where(and(this.mine(), this.retainMs > 0 ? and(old, lt(events.at, cutoffAt)) : old))
        .returning({ seq: events.seq });
      return gone.length;
    });
  }

  /** Oldest cursor still available (for the 410 snapshot hint). */
  async oldestCursor(): Promise<string | undefined> {
    const [m] = await this.s.run((db) =>
      db
        .select({ floor: min(events.seq) })
        .from(events)
        .where(this.mine()),
    );
    return m?.floor != null ? cursorOf(m.floor) : undefined;
  }

  /** Newest `n` events, newest first (diagnostics). */
  async recent(n = 20): Promise<EventEnvelope[]> {
    const rows = await this.s.run((db) =>
      db.select().from(events).where(this.mine()).orderBy(desc(events.seq)).limit(n),
    );
    return rows.map((r) => ({
      id: cursorOf(r.seq),
      type: r.type,
      at: r.at,
      schema: 1 as const,
      subject: { type: r.subjectType, id: r.subjectId },
      data: (r.data as { data: unknown }).data,
    }));
  }
}
