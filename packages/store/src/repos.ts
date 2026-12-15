import { randomUUID } from 'node:crypto';
import type {
  Artifact,
  AuditEntry,
  MemoryRecord,
  Organization,
  OrgId,
  Project,
  QuotaOverrides,
  RunStatus,
  Schedule,
  Step,
} from '@kramahq/contract';
import {
  jobTime,
  VersionConflictError,
  type ArtifactCatalog,
  type AuditLog,
  type DecisionQuery,
  type DecisionRecord,
  type DecisionRepository,
  type Job,
  type JobDraft,
  type JobQueue,
  type JobsAcrossOrgs,
  type ListOptions,
  type MemoryQuery,
  type MemoryStore,
  type OrganizationRepository,
  type Page,
  type ProjectRepository,
  type QuotaRepository,
  type RunQuery,
  type RunRecord,
  type RunRepository,
  type ScheduleQuery,
  type ScheduleRepository,
  type StepRepository,
  type UsageCounters,
  type UsageEntry,
  type UsageLedger,
  type Versioned,
} from '@kramahq/engine';
import { and, asc, desc, eq, ilike, inArray, sql, type SQL } from 'drizzle-orm';
import { COUNTER } from '@kramahq/engine';
import type { Db } from './db.js';
import {
  artifacts,
  audit,
  decisions,
  jobs,
  memoryRecords,
  orgCounters,
  orgQuotas,
  organizations,
  projects,
  runs,
  schedules,
  steps,
  usageEntries,
} from './schema.js';
import { acrossOrgJobs, type OrgDb, type RlsAccess } from './scope.js';

const DEFAULT_LIMIT = 50;
const where = (...c: (SQL | undefined)[]) => and(...c.filter((x): x is SQL => x !== undefined));
const likeEscape = (q: string) => q.replace(/[\\%_]/g, (m) => `\\${m}`);

async function page<T>(
  rows: (limit: number, offset: number) => Promise<T[]>,
  o: ListOptions = {},
): Promise<Page<T>> {
  const limit = o.limit ?? DEFAULT_LIMIT;
  const offset = Number(o.cursor ?? 0) || 0;
  const got = await rows(limit + 1, offset);
  return {
    items: got.slice(0, limit),
    ...(got.length > limit ? { nextCursor: String(offset + limit) } : {}),
  };
}

/**
 * Optimistic write shared by the versioned entities: `expected === undefined` inserts (fails if present),
 * otherwise the row must still be at `expected`. Returns the new version or throws `VersionConflictError`.
 */
async function versionedWrite(
  id: string,
  expected: number | undefined,
  insert: () => Promise<{ version: number }[]>,
  update: (nextVersion: number) => Promise<{ version: number }[]>,
  current: () => Promise<number | undefined>,
): Promise<number> {
  const rows = expected === undefined ? await insert() : await update(expected + 1);
  const got = rows[0];
  if (!got) throw new VersionConflictError(id, expected, await current());
  return got.version;
}

/**
 * Every repository below is one organisation's: it is built on that organisation's `OrgDb`, every statement runs in a
 * transaction whose row-level security shows that organisation only, and every statement also names it (`org_id = …`
 * in each condition and on each new row).
 */
export class PgRuns implements RunRepository {
  constructor(private readonly s: OrgDb) {}
  private cols = (r: RunRecord, version: number) => ({
    version,
    status: r.run.status,
    packId: r.run.pack.id,
    projectId: r.run.projectId ?? null,
    title: r.run.title,
    createdAt: r.run.createdAt,
    idempotencyKey: r.idempotencyKey ?? null,
    data: r,
  });
  private mine = (id: string) => and(eq(runs.orgId, this.s.orgId), eq(runs.id, id));

  async get(id: string): Promise<Versioned<RunRecord> | undefined> {
    const row = (await this.s.run((db) => db.select().from(runs).where(this.mine(id))))[0];
    return row ? { value: row.data as RunRecord, version: row.version } : undefined;
  }
  async put(r: RunRecord, expected?: number): Promise<Versioned<RunRecord>> {
    const id = r.run.id;
    const version = await this.s.run((db) =>
      versionedWrite(
        id,
        expected,
        () =>
          db
            .insert(runs)
            .values({ orgId: this.s.orgId, id, ...this.cols(r, 1) })
            .onConflictDoNothing({ target: [runs.orgId, runs.id] })
            .returning({ version: runs.version }),
        (next) =>
          db
            .update(runs)
            .set(this.cols(r, next))
            .where(and(this.mine(id), eq(runs.version, next - 1)))
            .returning({ version: runs.version }),
        async () => (await db.select({ v: runs.version }).from(runs).where(this.mine(id)))[0]?.v,
      ),
    );
    return { value: structuredClone(r), version };
  }
  async findByIdempotencyKey(key: string) {
    const row = (
      await this.s.run((db) =>
        db
          .select()
          .from(runs)
          .where(and(eq(runs.orgId, this.s.orgId), eq(runs.idempotencyKey, key))),
      )
    )[0];
    return row ? { value: row.data as RunRecord, version: row.version } : undefined;
  }
  async list(q: RunQuery = {}): Promise<Page<Versioned<RunRecord>>> {
    const cond = where(
      eq(runs.orgId, this.s.orgId),
      q.status?.length ? inArray(runs.status, q.status) : undefined,
      q.packId ? eq(runs.packId, q.packId) : undefined,
      q.projectId ? eq(runs.projectId, q.projectId) : undefined,
      q.q ? ilike(runs.title, `%${likeEscape(q.q)}%`) : undefined,
    );
    return page(
      async (limit, offset) =>
        (
          await this.s.run((db) =>
            db
              .select()
              .from(runs)
              .where(cond)
              .orderBy(
                ...(q.oldestFirst
                  ? [asc(runs.createdAt), asc(runs.id)]
                  : [desc(runs.createdAt), desc(runs.id)]),
              )
              .limit(limit)
              .offset(offset),
          )
        ).map((r) => ({ value: r.data as RunRecord, version: r.version })),
      q,
    );
  }
  async count(statuses: readonly RunStatus[]): Promise<number> {
    if (statuses.length === 0) return 0;
    const [row] = await this.s.run((db) =>
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(runs)
        .where(and(eq(runs.orgId, this.s.orgId), inArray(runs.status, [...statuses]))),
    );
    return Number(row?.n ?? 0);
  }
}

export class PgDecisions implements DecisionRepository {
  constructor(private readonly s: OrgDb) {}
  private cols = (r: DecisionRecord, version: number) => ({
    version,
    runId: r.decision.runId ?? null,
    kind: r.decision.kind,
    status: r.decision.status,
    createdAt: r.decision.createdAt,
    data: r,
  });
  private mine = (id: string) => and(eq(decisions.orgId, this.s.orgId), eq(decisions.id, id));

  async get(id: string) {
    const row = (await this.s.run((db) => db.select().from(decisions).where(this.mine(id))))[0];
    return row ? { value: row.data as DecisionRecord, version: row.version } : undefined;
  }
  async put(r: DecisionRecord, expected?: number) {
    const id = r.decision.id;
    const version = await this.s.run((db) =>
      versionedWrite(
        id,
        expected,
        () =>
          db
            .insert(decisions)
            .values({ orgId: this.s.orgId, id, ...this.cols(r, 1) })
            .onConflictDoNothing({ target: [decisions.orgId, decisions.id] })
            .returning({ version: decisions.version }),
        (next) =>
          db
            .update(decisions)
            .set(this.cols(r, next))
            .where(and(this.mine(id), eq(decisions.version, next - 1)))
            .returning({ version: decisions.version }),
        async () =>
          (await db.select({ v: decisions.version }).from(decisions).where(this.mine(id)))[0]?.v,
      ),
    );
    return { value: structuredClone(r), version };
  }
  async list(q: DecisionQuery = {}) {
    const cond = where(
      eq(decisions.orgId, this.s.orgId),
      q.status?.length ? inArray(decisions.status, q.status) : undefined,
      q.kind?.length ? inArray(decisions.kind, q.kind) : undefined,
      q.runId ? eq(decisions.runId, q.runId) : undefined,
    );
    return page(
      async (limit, offset) =>
        (
          await this.s.run((db) =>
            db
              .select()
              .from(decisions)
              .where(cond)
              .orderBy(asc(decisions.createdAt), asc(decisions.id))
              .limit(limit)
              .offset(offset),
          )
        ).map((r) => ({ value: r.data as DecisionRecord, version: r.version })),
      q,
    );
  }
}

export class PgSteps implements StepRepository {
  constructor(private readonly s: OrgDb) {}
  private cols = (s: Step, version: number) => ({ version, runId: s.runId, data: s });
  private mine = (id: string) => and(eq(steps.orgId, this.s.orgId), eq(steps.id, id));
  async get(id: string) {
    const row = (await this.s.run((db) => db.select().from(steps).where(this.mine(id))))[0];
    return row ? { value: row.data as Step, version: row.version } : undefined;
  }
  async put(s: Step, expected?: number) {
    const version = await this.s.run((db) =>
      versionedWrite(
        s.id,
        expected,
        () =>
          db
            .insert(steps)
            .values({ orgId: this.s.orgId, id: s.id, ...this.cols(s, 1) })
            .onConflictDoNothing({ target: [steps.orgId, steps.id] })
            .returning({ version: steps.version }),
        (next) =>
          db
            .update(steps)
            .set(this.cols(s, next))
            .where(and(this.mine(s.id), eq(steps.version, next - 1)))
            .returning({ version: steps.version }),
        async () =>
          (await db.select({ v: steps.version }).from(steps).where(this.mine(s.id)))[0]?.v,
      ),
    );
    return { value: structuredClone(s), version };
  }
  async listByRun(runId: string) {
    return (
      await this.s.run((db) =>
        db
          .select()
          .from(steps)
          .where(and(eq(steps.orgId, this.s.orgId), eq(steps.runId, runId)))
          .orderBy(asc(steps.id)),
      )
    ).map((r) => r.data as Step);
  }
}

export class PgProjects implements ProjectRepository {
  constructor(private readonly s: OrgDb) {}
  private cols = (p: Project, version: number) => ({ version, name: p.name, data: p });
  private mine = (id: string) => and(eq(projects.orgId, this.s.orgId), eq(projects.id, id));
  async get(id: string) {
    const row = (await this.s.run((db) => db.select().from(projects).where(this.mine(id))))[0];
    return row ? { value: row.data as Project, version: row.version } : undefined;
  }
  async put(p: Project, expected?: number) {
    const version = await this.s.run((db) =>
      versionedWrite(
        p.id,
        expected,
        () =>
          db
            .insert(projects)
            .values({ orgId: this.s.orgId, id: p.id, ...this.cols(p, 1) })
            .onConflictDoNothing({ target: [projects.orgId, projects.id] })
            .returning({ version: projects.version }),
        (next) =>
          db
            .update(projects)
            .set(this.cols(p, next))
            .where(and(this.mine(p.id), eq(projects.version, next - 1)))
            .returning({ version: projects.version }),
        async () =>
          (await db.select({ v: projects.version }).from(projects).where(this.mine(p.id)))[0]?.v,
      ),
    );
    return { value: structuredClone(p), version };
  }
  async list(o?: ListOptions) {
    return page(
      async (limit, offset) =>
        (
          await this.s.run((db) =>
            db
              .select()
              .from(projects)
              .where(eq(projects.orgId, this.s.orgId))
              .orderBy(asc(projects.name), asc(projects.id))
              .limit(limit)
              .offset(offset),
          )
        ).map((r) => ({ value: r.data as Project, version: r.version })),
      o,
    );
  }
}

export class PgArtifactCatalog implements ArtifactCatalog {
  constructor(private readonly s: OrgDb) {}
  async put(a: Artifact) {
    const v = {
      runId: a.runId ?? null,
      phaseId: a.phaseId ?? null,
      type: a.type,
      status: a.status,
      supersedes: a.supersedes ?? null,
      createdAt: a.createdAt,
      data: a,
    };
    // The storage total changes by the difference to what the row held, in the same transaction as the row.
    await this.s.transaction(async (db) => {
      const [before] = await db
        .select({ size: sql<number>`coalesce((${artifacts.data}->>'size')::bigint, 0)` })
        .from(artifacts)
        .where(and(eq(artifacts.orgId, this.s.orgId), eq(artifacts.id, a.id)));
      await db
        .insert(artifacts)
        .values({ orgId: this.s.orgId, id: a.id, ...v })
        .onConflictDoUpdate({ target: [artifacts.orgId, artifacts.id], set: v });
      const delta = a.size - Number(before?.size ?? 0);
      if (delta !== 0) await addCounter(db, this.s.orgId, COUNTER.storage, delta);
    });
  }
  async get(id: string) {
    return (
      await this.s.run((db) =>
        db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.orgId, this.s.orgId), eq(artifacts.id, id))),
      )
    )[0]?.data as Artifact | undefined;
  }
  async findSuperseding(id: string) {
    return (
      await this.s.run((db) =>
        db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.orgId, this.s.orgId), eq(artifacts.supersedes, id)))
          .limit(1),
      )
    )[0]?.data as Artifact | undefined;
  }
  async listByRun(
    runId: string,
    f: { phaseId?: string; type?: string; status?: Artifact['status'] } = {},
  ) {
    const cond = where(
      eq(artifacts.orgId, this.s.orgId),
      eq(artifacts.runId, runId),
      f.phaseId ? eq(artifacts.phaseId, f.phaseId) : undefined,
      f.type ? eq(artifacts.type, f.type) : undefined,
      f.status ? eq(artifacts.status, f.status) : undefined,
    );
    return (
      await this.s.run((db) =>
        db
          .select()
          .from(artifacts)
          .where(cond)
          .orderBy(asc(artifacts.createdAt), asc(artifacts.id)),
      )
    ).map((r) => r.data as Artifact);
  }
}

export class PgAudit implements AuditLog {
  constructor(private readonly s: OrgDb) {}
  async append(e: AuditEntry) {
    await this.s.run((db) =>
      db.insert(audit).values({
        orgId: this.s.orgId,
        id: e.id,
        at: e.at,
        actorId: e.actor.id,
        action: e.action,
        data: e,
      }),
    );
  }
  async list(o: ListOptions & { actor?: string; action?: string } = {}) {
    const cond = where(
      eq(audit.orgId, this.s.orgId),
      o.actor ? eq(audit.actorId, o.actor) : undefined,
      o.action ? eq(audit.action, o.action) : undefined,
    );
    return page(
      async (limit, offset) =>
        (
          await this.s.run((db) =>
            db
              .select()
              .from(audit)
              .where(cond)
              .orderBy(desc(audit.seq))
              .limit(limit)
              .offset(offset),
          )
        ).map((r) => r.data as AuditEntry),
      o,
    );
  }
}

export class PgUsage implements UsageLedger {
  constructor(private readonly s: OrgDb) {}
  async append(e: UsageEntry) {
    await this.s.run((db) =>
      db.insert(usageEntries).values({ orgId: this.s.orgId, runId: e.runId, at: e.at, data: e }),
    );
  }
  async forRun(runId: string) {
    return (
      await this.s.run((db) =>
        db
          .select()
          .from(usageEntries)
          .where(and(eq(usageEntries.orgId, this.s.orgId), eq(usageEntries.runId, runId)))
          .orderBy(asc(usageEntries.seq)),
      )
    ).map((r) => r.data as UsageEntry);
  }
}

export class PgMemory implements MemoryStore {
  constructor(private readonly s: OrgDb) {}
  private cols = (m: MemoryRecord, version: number) => ({
    version,
    scopeType: m.scope.type,
    scopeId: m.scope.id,
    status: m.status,
    createdAt: m.createdAt,
    data: m,
  });
  private mine = (id: string) =>
    and(eq(memoryRecords.orgId, this.s.orgId), eq(memoryRecords.id, id));
  async get(id: string) {
    const row = (await this.s.run((db) => db.select().from(memoryRecords).where(this.mine(id))))[0];
    return row ? { value: row.data as MemoryRecord, version: row.version } : undefined;
  }
  async put(m: MemoryRecord, expected?: number) {
    const version = await this.s.run((db) =>
      versionedWrite(
        m.id,
        expected,
        () =>
          db
            .insert(memoryRecords)
            .values({ orgId: this.s.orgId, id: m.id, ...this.cols(m, 1) })
            .onConflictDoNothing({ target: [memoryRecords.orgId, memoryRecords.id] })
            .returning({ version: memoryRecords.version }),
        (next) =>
          db
            .update(memoryRecords)
            .set(this.cols(m, next))
            .where(and(this.mine(m.id), eq(memoryRecords.version, next - 1)))
            .returning({ version: memoryRecords.version }),
        async () =>
          (
            await db.select({ v: memoryRecords.version }).from(memoryRecords).where(this.mine(m.id))
          )[0]?.v,
      ),
    );
    return { value: structuredClone(m), version };
  }
  async search(q: MemoryQuery) {
    const cond = where(
      eq(memoryRecords.orgId, this.s.orgId),
      q.scope
        ? and(eq(memoryRecords.scopeType, q.scope.type), eq(memoryRecords.scopeId, q.scope.id))
        : undefined,
      q.status?.length ? inArray(memoryRecords.status, q.status) : undefined,
      q.tag ? sql`${memoryRecords.data} -> 'tags' ? ${q.tag}` : undefined,
      q.q ? sql`${memoryRecords.data} ->> 'content' ilike ${`%${likeEscape(q.q)}%`}` : undefined,
    );
    return page(
      async (limit, offset) =>
        (
          await this.s.run((db) =>
            db
              .select()
              .from(memoryRecords)
              .where(cond)
              .orderBy(desc(memoryRecords.createdAt), asc(memoryRecords.id))
              .limit(limit)
              .offset(offset),
          )
        ).map((r) => ({ value: r.data as MemoryRecord, version: r.version })),
      q,
    );
  }
}

export class PgSchedules implements ScheduleRepository {
  constructor(private readonly s: OrgDb) {}
  private cols = (s: Schedule, version: number) => ({
    version,
    status: s.status,
    packId: s.pack.id,
    projectId: s.projectId ?? null,
    data: s,
  });
  private mine = (id: string) => and(eq(schedules.orgId, this.s.orgId), eq(schedules.id, id));
  async get(id: string) {
    const row = (await this.s.run((db) => db.select().from(schedules).where(this.mine(id))))[0];
    return row ? { value: row.data as Schedule, version: row.version } : undefined;
  }
  async put(s: Schedule, expected?: number) {
    const version = await this.s.run((db) =>
      versionedWrite(
        s.id,
        expected,
        () =>
          db
            .insert(schedules)
            .values({ orgId: this.s.orgId, id: s.id, ...this.cols(s, 1) })
            .onConflictDoNothing({ target: [schedules.orgId, schedules.id] })
            .returning({ version: schedules.version }),
        (next) =>
          db
            .update(schedules)
            .set(this.cols(s, next))
            .where(and(this.mine(s.id), eq(schedules.version, next - 1)))
            .returning({ version: schedules.version }),
        async () =>
          (await db.select({ v: schedules.version }).from(schedules).where(this.mine(s.id)))[0]?.v,
      ),
    );
    return { value: structuredClone(s), version };
  }
  async list(q: ScheduleQuery = {}) {
    const cond = where(
      eq(schedules.orgId, this.s.orgId),
      q.status?.length ? inArray(schedules.status, q.status) : undefined,
      q.projectId ? eq(schedules.projectId, q.projectId) : undefined,
      q.packId ? eq(schedules.packId, q.packId) : undefined,
    );
    return page(
      async (limit, offset) =>
        (
          await this.s.run((db) =>
            db
              .select()
              .from(schedules)
              .where(cond)
              .orderBy(asc(schedules.id))
              .limit(limit)
              .offset(offset),
          )
        ).map((r) => ({ value: r.data as Schedule, version: r.version })),
      q,
    );
  }
  async delete(id: string) {
    return (
      (
        await this.s.run((db) =>
          db.delete(schedules).where(this.mine(id)).returning({ id: schedules.id }),
        )
      ).length > 0
    );
  }
}

const NOT_FINAL = ['pending', 'claimed'];

const toJob = (r: typeof jobs.$inferSelect): Job => ({
  id: r.id as Job['id'],
  kind: r.kind,
  dueAt: r.dueAt,
  payload: r.payload as Record<string, unknown>,
  status: r.status as Job['status'],
  ...(r.owner !== null ? { owner: r.owner } : {}),
  ...(r.dedupeKey !== null ? { dedupeKey: r.dedupeKey } : {}),
  attempts: r.attempts,
  ...(r.leaseUntil !== null ? { leaseUntil: r.leaseUntil } : {}),
  ...(r.lastError !== null ? { lastError: r.lastError } : {}),
  createdAt: r.createdAt,
});
const byDue = (a: Job, b: Job) =>
  a.dueAt === b.dueAt ? (a.id < b.id ? -1 : 1) : a.dueAt < b.dueAt ? -1 : 1;

/**
 * One organisation's job queue. Every state change is one statement, so two servers cannot both take a job. `claimDue`
 * picks its rows with `FOR UPDATE SKIP LOCKED`: a second caller skips rows the first has locked instead of waiting.
 */
export class PgJobs implements JobQueue {
  constructor(private readonly s: OrgDb) {}
  private mine = (id: string) => and(eq(jobs.orgId, this.s.orgId), eq(jobs.id, id));

  async enqueue(d: JobDraft) {
    const row = {
      orgId: this.s.orgId,
      id: `job_${randomUUID()}`,
      kind: d.kind,
      dueAt: jobTime(d.dueAt),
      payload: d.payload,
      status: 'pending',
      owner: d.owner ?? null,
      dedupeKey: d.dedupeKey ?? null,
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    if (d.dedupeKey === undefined) {
      return toJob((await this.s.run((db) => db.insert(jobs).values(row).returning()))[0]!);
    }
    // The unique index only covers jobs that are not final. If the holder finishes between our insert and our
    // read, the key is free again, so try once more.
    for (let i = 0; i < 3; i++) {
      const made = (
        await this.s.run((db) => db.insert(jobs).values(row).onConflictDoNothing().returning())
      )[0];
      if (made) return toJob(made);
      const held = (
        await this.s.run((db) =>
          db
            .select()
            .from(jobs)
            .where(
              and(
                eq(jobs.orgId, this.s.orgId),
                eq(jobs.dedupeKey, d.dedupeKey!),
                inArray(jobs.status, NOT_FINAL),
              ),
            ),
        )
      )[0];
      if (held) return toJob(held);
    }
    throw new Error(`Could not enqueue a job for dedupe key ${d.dedupeKey}`);
  }

  async claimDue(now: Date, limit: number, leaseMs: number) {
    if (limit <= 0) return [];
    const t = now.toISOString();
    const lease = new Date(now.getTime() + leaseMs).toISOString();
    // The picked rows are a materialised CTE so they are chosen once: a subquery in `IN (...)` may be run again by the
    // planner and, with SKIP LOCKED, hand out more than `limit` rows.
    const res = await this.s.run((db) =>
      db.execute(sql`
        with picked as materialized (
          select org_id, id from jobs
          where org_id = ${this.s.orgId}
            and ((status = 'pending' and due_at <= ${t}) or (status = 'claimed' and lease_until <= ${t}))
          order by due_at, id
          limit ${limit}
          for update skip locked
        )
        update jobs set status = 'claimed', attempts = jobs.attempts + 1, lease_until = ${lease}
        from picked where jobs.org_id = picked.org_id and jobs.id = picked.id
        returning jobs.*`),
    );
    return (res as unknown as { rows: RawJob[] }).rows.map((r) => toJob(fromRaw(r))).sort(byDue);
  }

  async complete(id: string) {
    await this.s.run((db) =>
      db
        .update(jobs)
        .set({ status: 'done', leaseUntil: null })
        .where(and(this.mine(id), eq(jobs.status, 'claimed'))),
    );
  }
  async fail(id: string, error: string, retryAt?: string) {
    await this.s.run((db) =>
      db
        .update(jobs)
        .set(failSet(error, retryAt))
        .where(and(this.mine(id), eq(jobs.status, 'claimed'))),
    );
  }
  async cancel(id: string) {
    return (
      (
        await this.s.run((db) =>
          db
            .update(jobs)
            .set({ status: 'canceled', leaseUntil: null })
            .where(and(this.mine(id), inArray(jobs.status, NOT_FINAL)))
            .returning({ id: jobs.id }),
        )
      ).length > 0
    );
  }
  async cancelByOwner(owner: string) {
    return (
      await this.s.run((db) =>
        db
          .update(jobs)
          .set({ status: 'canceled', leaseUntil: null })
          .where(
            and(
              eq(jobs.orgId, this.s.orgId),
              eq(jobs.owner, owner),
              inArray(jobs.status, NOT_FINAL),
            ),
          )
          .returning({ id: jobs.id }),
      )
    ).length;
  }
  async get(id: string) {
    const row = (await this.s.run((db) => db.select().from(jobs).where(this.mine(id))))[0];
    return row ? toJob(row) : undefined;
  }
  async list(q: ListOptions & { owner?: string; kind?: string; status?: Job['status'][] } = {}) {
    const cond = where(
      eq(jobs.orgId, this.s.orgId),
      q.owner !== undefined ? eq(jobs.owner, q.owner) : undefined,
      q.kind !== undefined ? eq(jobs.kind, q.kind) : undefined,
      q.status?.length ? inArray(jobs.status, q.status) : undefined,
    );
    return page(
      async (limit, offset) =>
        (
          await this.s.run((db) =>
            db
              .select()
              .from(jobs)
              .where(cond)
              .orderBy(asc(jobs.dueAt), asc(jobs.id))
              .limit(limit)
              .offset(offset),
          )
        ).map(toJob),
      q,
    );
  }
}

/** A row of `jobs` as raw SQL returns it. */
interface RawJob {
  org_id: string;
  id: string;
  kind: string;
  due_at: string;
  payload: unknown;
  status: string;
  owner: string | null;
  dedupe_key: string | null;
  attempts: number | string;
  lease_until: string | null;
  last_error: string | null;
  created_at: string;
}
const fromRaw = (r: RawJob): typeof jobs.$inferSelect => ({
  orgId: r.org_id,
  id: r.id,
  kind: r.kind,
  dueAt: r.due_at,
  payload: typeof r.payload === 'string' ? (JSON.parse(r.payload) as unknown) : r.payload,
  status: r.status,
  owner: r.owner,
  dedupeKey: r.dedupe_key,
  attempts: Number(r.attempts),
  leaseUntil: r.lease_until,
  lastError: r.last_error,
  createdAt: r.created_at,
});

const failSet = (error: string, retryAt?: string) => ({
  status: retryAt === undefined ? 'failed' : 'pending',
  ...(retryAt === undefined ? {} : { dueAt: jobTime(retryAt) }),
  lastError: error,
  leaseUntil: null,
});

/**
 * The timer loop's view of every organisation's queue, in one statement per call. A claim is fair between
 * organisations: due jobs are ranked within their organisation and taken rank by rank (the oldest of each organisation
 * first, then the second oldest of each, ...), so one organisation with many due jobs cannot hold back another. Each
 * claimed job carries its organisation; `complete` and `fail` find a job by its id, which the store makes unique
 * (`job_` and a random UUID), and keep no state between calls.
 */
export class PgJobsAcrossOrgs implements JobsAcrossOrgs {
  constructor(
    private readonly root: Db,
    private readonly access: RlsAccess,
  ) {}

  async claimDue(now: Date, limit: number, leaseMs: number): Promise<Job[]> {
    if (limit <= 0) return [];
    const t = now.toISOString();
    const lease = new Date(now.getTime() + leaseMs).toISOString();
    const res = await acrossOrgJobs(this.root, this.access, (db) =>
      db.execute(sql`
        with ranked as materialized (
          select org_id, id, due_at,
            row_number() over (partition by org_id order by due_at, id) as rank
          from jobs
          where (status = 'pending' and due_at <= ${t}) or (status = 'claimed' and lease_until <= ${t})
        ), picked as materialized (
          select org_id, id from ranked order by rank, due_at, org_id, id limit ${limit}
        ), locked as materialized (
          -- Lock what was picked, skipping rows another server holds, and check again that each is still due.
          select j.org_id, j.id from jobs j join picked p on p.org_id = j.org_id and p.id = j.id
          where (j.status = 'pending' and j.due_at <= ${t}) or (j.status = 'claimed' and j.lease_until <= ${t})
          for update of j skip locked
        )
        update jobs set status = 'claimed', attempts = jobs.attempts + 1, lease_until = ${lease}
        from locked where jobs.org_id = locked.org_id and jobs.id = locked.id
        returning jobs.*`),
    );
    return (res as unknown as { rows: RawJob[] }).rows
      .map((r) => ({ ...toJob(fromRaw(r)), orgId: r.org_id as OrgId }))
      .sort(byDue);
  }

  async complete(id: string) {
    await acrossOrgJobs(this.root, this.access, (db) =>
      db
        .update(jobs)
        .set({ status: 'done', leaseUntil: null })
        .where(and(eq(jobs.id, id), eq(jobs.status, 'claimed'))),
    );
  }

  async fail(id: string, error: string, retryAt?: string) {
    await acrossOrgJobs(this.root, this.access, (db) =>
      db
        .update(jobs)
        .set(failSet(error, retryAt))
        .where(and(eq(jobs.id, id), eq(jobs.status, 'claimed'))),
    );
  }
}

/** The organisations this database holds. Not tenant data, so not under row-level security. */
export class PgOrganizations implements OrganizationRepository {
  constructor(private readonly db: Db) {}
  async get(id: string): Promise<Organization | undefined> {
    const row = (await this.db.select().from(organizations).where(eq(organizations.id, id)))[0];
    return row ? { id: row.id as OrgId, name: row.name, createdAt: row.createdAt } : undefined;
  }
  async list(): Promise<Organization[]> {
    return (
      await this.db
        .select()
        .from(organizations)
        .orderBy(asc(organizations.createdAt), asc(organizations.id))
    ).map((r) => ({ id: r.id as OrgId, name: r.name, createdAt: r.createdAt }));
  }
  /** Adds an organisation, or leaves the one with that id as it is. Returns the one stored. */
  async add(org: Organization): Promise<Organization> {
    await this.db
      .insert(organizations)
      .values({ id: org.id, name: org.name, createdAt: org.createdAt })
      .onConflictDoNothing();
    return (await this.get(org.id))!;
  }
}

/** Adds to a counter (creating it), never going below 0, and returns the new total. */
async function addCounter(db: Db, org: OrgId, key: string, delta: number): Promise<number> {
  const [row] = await db
    .insert(orgCounters)
    .values({ orgId: org, key, value: Math.max(0, delta) })
    .onConflictDoUpdate({
      target: [orgCounters.orgId, orgCounters.key],
      set: { value: sql`greatest(0, ${orgCounters.value} + ${delta})` },
    })
    .returning({ value: orgCounters.value });
  return Number(row?.value ?? 0);
}

/** The limits set for one organisation (one row). */
export class PgQuotas implements QuotaRepository {
  constructor(private readonly s: OrgDb) {}
  async get() {
    const row = (
      await this.s.run((db) => db.select().from(orgQuotas).where(eq(orgQuotas.orgId, this.s.orgId)))
    )[0];
    return row
      ? {
          overrides: row.overrides as QuotaOverrides,
          updatedAt: row.updatedAt,
          ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
        }
      : undefined;
  }
  async put(overrides: QuotaOverrides, at: string, by?: string) {
    const v = { overrides, updatedAt: at, updatedBy: by ?? null };
    await this.s.run((db) =>
      db
        .insert(orgQuotas)
        .values({ orgId: this.s.orgId, ...v })
        .onConflictDoUpdate({ target: orgQuotas.orgId, set: v }),
    );
  }
}

/** One organisation's running totals: a row per counter, changed with one upsert. */
export class PgCounters implements UsageCounters {
  constructor(private readonly s: OrgDb) {}
  async get(key: string) {
    const row = (
      await this.s.run((db) =>
        db
          .select({ value: orgCounters.value })
          .from(orgCounters)
          .where(and(eq(orgCounters.orgId, this.s.orgId), eq(orgCounters.key, key))),
      )
    )[0];
    return Number(row?.value ?? 0);
  }
  add(key: string, delta: number) {
    return this.s.run((db) => addCounter(db, this.s.orgId, key, delta));
  }
  /** Takes the row lock of the organisation's `lock` counter, held until the transaction ends. */
  async lock() {
    await this.s.run((db) => addCounter(db, this.s.orgId, 'lock', 0));
  }
}
