import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  Agent,
  Artifact,
  EventEnvelope,
  MemoryRecord,
  Pack,
  Project,
  QuotaOverrides,
  Run,
  RunStatus,
  Schedule,
  Step,
  AuditEntry,
  OrgId,
  Organization,
} from '@kramahq/contract';
import { ORG_LOCAL } from '@kramahq/contract';
import type { DecisionRecord } from '../domain/decision.js';
import { COUNTER } from '../domain/quotas.js';
import { LOCAL_ORGANIZATION, requireOrgId } from '../domain/organization.js';
import { portsForOrg } from '../application/tenancy.js';
import { InMemoryAuditBlobs, InMemoryAuditLedger } from './audit-fakes.js';
import { FakeFireTimes } from './fire-times.js';
import {
  jobTime,
  ArtifactDigestMismatchError,
  ArtifactTooLargeError,
  CursorGoneError,
  EmptyArtifactError,
  VersionConflictError,
  type AgentFilter,
  type AgentGateway,
  type AgentRef,
  type AgentRuntime,
  type SpawnSpec,
  type TaskListQuery,
  type TaskSnapshot,
  type ArtifactCatalog,
  type ArtifactContent,
  type ArtifactStore,
  type PutArtifactStream,
  type AuditLog,
  type ByteRange,
  type Clock,
  type DecisionQuery,
  type DecisionRepository,
  type EventDraft,
  type EventLog,
  type EventReadOptions,
  type GatewayEvent,
  type InteractionAnswer,
  type IdGenerator,
  type Job,
  type JobDraft,
  type JobQueue,
  type ListOptions,
  type MemoryQuery,
  type MemoryStore,
  type Notifier,
  type OrgScoped,
  type QuotaRepository,
  type UsageCounters,
  type OrganizationRepository,
  type Page,
  type PackRepository,
  type Ports,
  type ProjectRepository,
  type PutArtifact,
  type RunExecutor,
  type RunQuery,
  type RunRecord,
  type RunRepository,
  type ScheduleQuery,
  type ScheduleRepository,
  type SecretResolver,
  type SendMessage,
  type Store,
  type StepRepository,
  type TenantPorts,
  type TenantStore,
  type UsageEntry,
  type UsageLedger,
  type Versioned,
} from '../ports/index.js';

// ---- Deterministic clock and ids -------------------------------------------

export class FakeClock implements Clock {
  constructor(private t = Date.parse('2026-10-03T09:00:00.000Z')) {}
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(iso: string): void {
    this.t = Date.parse(iso);
  }
}

/** `run_000001`-style ids: sortable and deterministic. */
export class SequentialIds implements IdGenerator {
  private n = 0;
  next<P extends string>(prefix: P): `${P}_${string}` {
    return `${prefix}_${String(++this.n).padStart(6, '0')}`;
  }
}

// ---- Generic versioned map -------------------------------------------------

class VersionedMap<T extends { id: string }> {
  private m = new Map<string, Versioned<T>>();
  get(id: string): Versioned<T> | undefined {
    const v = this.m.get(id);
    return v ? { value: structuredClone(v.value), version: v.version } : undefined;
  }
  put(value: T, expected?: number): Versioned<T> {
    const cur = this.m.get(value.id);
    if (expected === undefined ? cur !== undefined : cur?.version !== expected)
      throw new VersionConflictError(value.id, expected, cur?.version);
    const next = { value: structuredClone(value), version: (cur?.version ?? 0) + 1 };
    this.m.set(value.id, next);
    return { value: structuredClone(next.value), version: next.version };
  }
  delete(id: string): boolean {
    return this.m.delete(id);
  }
  all(): Versioned<T>[] {
    return [...this.m.values()].map((v) => ({
      value: structuredClone(v.value),
      version: v.version,
    }));
  }
  snapshot(): Map<string, Versioned<T>> {
    return new Map(this.m);
  }
  restore(s: Map<string, Versioned<T>>): void {
    this.m = new Map(s);
  }
}

const paginate = <T>(items: T[], o: ListOptions = {}): Page<T> => {
  const limit = o.limit ?? 50;
  const start = Number(o.cursor ?? 0) || 0;
  return {
    items: items.slice(start, start + limit),
    ...(start + limit < items.length ? { nextCursor: String(start + limit) } : {}),
  };
};

// ---- Store -----------------------------------------------------------------

class MemRuns implements RunRepository {
  readonly map = new VersionedMap<RunRecord & { id: string }>();
  private strip = (v: Versioned<RunRecord & { id: string }>): Versioned<RunRecord> => {
    const rest: Partial<RunRecord & { id: string }> = { ...v.value };
    delete rest.id;
    return { value: rest as RunRecord, version: v.version };
  };
  async get(id: string) {
    const v = this.map.get(id);
    return v ? this.strip(v) : undefined;
  }
  async put(r: RunRecord, expected?: number) {
    return this.strip(this.map.put({ ...r, id: r.run.id }, expected));
  }
  async findByIdempotencyKey(key: string) {
    const v = this.map.all().find((x) => x.value.idempotencyKey === key);
    return v ? this.strip(v) : undefined;
  }
  async list(q: RunQuery = {}) {
    const text = q.q?.toLowerCase();
    const rows = this.map
      .all()
      .map((v) => this.strip(v))
      .filter(
        ({ value: { run } }) =>
          (!q.status || q.status.includes(run.status)) &&
          (!q.packId || run.pack.id === q.packId) &&
          (!q.projectId || run.projectId === q.projectId) &&
          (!text || run.title.toLowerCase().includes(text)),
      )
      .sort((a, b) =>
        a.value.run.createdAt < b.value.run.createdAt
          ? 1
          : a.value.run.createdAt > b.value.run.createdAt
            ? -1
            : b.value.run.id.localeCompare(a.value.run.id),
      );
    return paginate(q.oldestFirst ? rows.reverse() : rows, q);
  }
  async count(statuses: readonly RunStatus[]) {
    return this.map.all().filter((v) => statuses.includes(v.value.run.status)).length;
  }
}

class MemDecisions implements DecisionRepository {
  readonly map = new VersionedMap<DecisionRecord & { id: string }>();
  private strip = (v: Versioned<DecisionRecord & { id: string }>): Versioned<DecisionRecord> => ({
    value: {
      decision: v.value.decision,
      effects: v.value.effects,
      ...(v.value.fromOrchestrator ? { fromOrchestrator: true } : {}),
    },
    version: v.version,
  });
  async get(id: string) {
    const v = this.map.get(id);
    return v ? this.strip(v) : undefined;
  }
  async put(r: DecisionRecord, expected?: number) {
    return this.strip(this.map.put({ ...r, id: r.decision.id }, expected));
  }
  async list(q: DecisionQuery = {}) {
    const rows = this.map
      .all()
      .map((v) => this.strip(v))
      .filter(
        ({ value: { decision: d } }) =>
          (!q.status || q.status.includes(d.status)) &&
          (!q.kind || q.kind.includes(d.kind)) &&
          (!q.runId || d.runId === q.runId),
      )
      .sort((a, b) =>
        a.value.decision.createdAt > b.value.decision.createdAt
          ? 1
          : a.value.decision.createdAt < b.value.decision.createdAt
            ? -1
            : a.value.decision.id.localeCompare(b.value.decision.id),
      );
    return paginate(rows, q);
  }
}

class MemSteps implements StepRepository {
  readonly map = new VersionedMap<Step>();
  async get(id: string) {
    return this.map.get(id);
  }
  async put(s: Step, expected?: number) {
    return this.map.put(s, expected);
  }
  async listByRun(runId: string) {
    return this.map
      .all()
      .map((v) => v.value)
      .filter((s) => s.runId === runId);
  }
}

class MemCatalog implements ArtifactCatalog {
  private m = new Map<string, Artifact>();
  /** Told the change in stored bytes whenever an artifact is added or replaced (the storage counter). */
  onSize: (delta: number) => void = () => undefined;
  snapshot() {
    return new Map(this.m);
  }
  restore(s: Map<string, Artifact>) {
    this.m = new Map(s);
  }
  async put(a: Artifact) {
    this.onSize(a.size - (this.m.get(a.id)?.size ?? 0));
    this.m.set(a.id, structuredClone(a));
  }
  async get(id: string) {
    const a = this.m.get(id);
    return a ? structuredClone(a) : undefined;
  }
  async findSuperseding(id: string) {
    const a = [...this.m.values()].find((x) => x.supersedes === id);
    return a ? structuredClone(a) : undefined;
  }
  async listByRun(
    runId: string,
    f: { phaseId?: string; type?: string; status?: Artifact['status'] } = {},
  ) {
    return [...this.m.values()]
      .filter(
        (a) =>
          a.runId === runId &&
          (!f.phaseId || a.phaseId === f.phaseId) &&
          (!f.type || a.type === f.type) &&
          (!f.status || a.status === f.status),
      )
      .sort((a, b) =>
        a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1,
      )
      .map((a) => structuredClone(a));
  }
}

class MemProjects implements ProjectRepository {
  readonly map = new VersionedMap<Project>();
  async get(id: string) {
    return this.map.get(id);
  }
  async put(p: Project, expected?: number) {
    return this.map.put(p, expected);
  }
  async list(o?: ListOptions) {
    return paginate(
      this.map.all().sort((a, b) => a.value.name.localeCompare(b.value.name)),
      o,
    );
  }
}

class MemAudit implements AuditLog {
  readonly entries: AuditEntry[] = [];
  async append(e: AuditEntry) {
    this.entries.push(structuredClone(e));
  }
  async list(o: ListOptions & { actor?: string; action?: string } = {}) {
    return paginate(
      this.entries
        .filter((e) => (!o.actor || e.actor.id === o.actor) && (!o.action || e.action === o.action))
        .reverse(),
      o,
    );
  }
}

class MemUsage implements UsageLedger {
  readonly entries: UsageEntry[] = [];
  async append(e: UsageEntry) {
    this.entries.push(structuredClone(e));
  }
  async forRun(runId: string) {
    return this.entries.filter((e) => e.runId === runId).map((e) => structuredClone(e));
  }
}

class MemSchedules implements ScheduleRepository {
  readonly map = new VersionedMap<Schedule>();
  async get(id: string) {
    return this.map.get(id);
  }
  async put(s: Schedule, expected?: number) {
    return this.map.put(s, expected);
  }
  async list(q: ScheduleQuery = {}) {
    const rows = this.map
      .all()
      .filter(
        ({ value: s }) =>
          (!q.status || q.status.includes(s.status)) &&
          (!q.projectId || s.projectId === q.projectId) &&
          (!q.packId || s.pack.id === q.packId),
      )
      .sort((a, b) => (a.value.id < b.value.id ? -1 : a.value.id > b.value.id ? 1 : 0));
    return paginate(rows, q);
  }
  async delete(id: string) {
    return this.map.delete(id);
  }
}

const isFinal = (j: Job) => j.status === 'done' || j.status === 'failed' || j.status === 'canceled';

/** Single-threaded, so every method here is atomic the way the real queue's single statements are. */
class MemJobs implements JobQueue {
  private m = new Map<string, Job>();
  constructor(
    private readonly clock: Clock,
    /** Job ids; shared by every organisation of a tenant store, as real ids are unique across them. */
    private readonly nextId: () => `job_${string}`,
  ) {}
  snapshot() {
    return new Map([...this.m].map(([k, v]) => [k, structuredClone(v)]));
  }
  restore(s: Map<string, Job>) {
    this.m = new Map(s);
  }
  async enqueue(d: JobDraft) {
    if (d.dedupeKey !== undefined) {
      const held = [...this.m.values()].find((j) => j.dedupeKey === d.dedupeKey && !isFinal(j));
      if (held) return structuredClone(held);
    }
    const job: Job = {
      id: this.nextId(),
      kind: d.kind,
      dueAt: jobTime(d.dueAt),
      payload: structuredClone(d.payload),
      status: 'pending',
      ...(d.owner !== undefined ? { owner: d.owner } : {}),
      ...(d.dedupeKey !== undefined ? { dedupeKey: d.dedupeKey } : {}),
      attempts: 0,
      createdAt: this.clock.now().toISOString(),
    };
    this.m.set(job.id, job);
    return structuredClone(job);
  }
  async claimDue(now: Date, limit: number, leaseMs: number) {
    const t = now.toISOString();
    const due = [...this.m.values()]
      .filter(
        (j) =>
          (j.status === 'pending' && j.dueAt <= t) ||
          (j.status === 'claimed' && j.leaseUntil !== undefined && j.leaseUntil <= t),
      )
      .sort((a, b) => (a.dueAt === b.dueAt ? (a.id < b.id ? -1 : 1) : a.dueAt < b.dueAt ? -1 : 1))
      .slice(0, Math.max(0, limit));
    for (const j of due) {
      j.status = 'claimed';
      j.attempts += 1;
      j.leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    }
    return due.map((j) => structuredClone(j));
  }
  async complete(id: string) {
    const j = this.m.get(id);
    if (j?.status === 'claimed') {
      j.status = 'done';
      delete j.leaseUntil;
    }
  }
  async fail(id: string, error: string, retryAt?: string) {
    const j = this.m.get(id);
    if (j?.status !== 'claimed') return;
    j.lastError = error;
    delete j.leaseUntil;
    if (retryAt === undefined) j.status = 'failed';
    else {
      j.status = 'pending';
      j.dueAt = jobTime(retryAt);
    }
  }
  async cancel(id: string) {
    const j = this.m.get(id);
    if (!j || isFinal(j)) return false;
    j.status = 'canceled';
    delete j.leaseUntil;
    return true;
  }
  async cancelByOwner(owner: string) {
    let n = 0;
    for (const j of this.m.values()) {
      if (j.owner !== owner || isFinal(j)) continue;
      j.status = 'canceled';
      delete j.leaseUntil;
      n++;
    }
    return n;
  }
  async get(id: string) {
    const j = this.m.get(id);
    return j ? structuredClone(j) : undefined;
  }
  async list(q: ListOptions & { owner?: string; kind?: string; status?: Job['status'][] } = {}) {
    const rows = [...this.m.values()]
      .filter(
        (j) =>
          (q.owner === undefined || j.owner === q.owner) &&
          (q.kind === undefined || j.kind === q.kind) &&
          (!q.status || q.status.includes(j.status)),
      )
      .sort((a, b) => (a.dueAt === b.dueAt ? (a.id < b.id ? -1 : 1) : a.dueAt < b.dueAt ? -1 : 1))
      .map((j) => structuredClone(j));
    return paginate(rows, q);
  }
}

class MemQuotas implements QuotaRepository {
  value: { overrides: QuotaOverrides; updatedAt: string; updatedBy?: string } | undefined;
  async get() {
    return this.value ? structuredClone(this.value) : undefined;
  }
  async put(overrides: QuotaOverrides, at: string, by?: string) {
    this.value = {
      overrides: structuredClone(overrides),
      updatedAt: at,
      ...(by ? { updatedBy: by } : {}),
    };
  }
}

class MemCounters implements UsageCounters {
  values = new Map<string, number>();
  async get(key: string) {
    return this.values.get(key) ?? 0;
  }
  async add(key: string, delta: number) {
    const next = Math.max(0, (this.values.get(key) ?? 0) + delta);
    this.values.set(key, next);
    return next;
  }
  async lock() {}
}

/** In-memory Store. `transaction` snapshots every collection and restores them if the callback throws. */
export class InMemoryStore implements Store {
  readonly runs = new MemRuns();
  readonly decisions = new MemDecisions();
  readonly steps = new MemSteps();
  readonly artifacts = new MemCatalog();
  readonly projects = new MemProjects();
  readonly audit = new MemAudit();
  readonly usage = new MemUsage();
  readonly schedules = new MemSchedules();
  readonly quotas = new MemQuotas();
  readonly counters = new MemCounters();
  readonly jobs: MemJobs;
  private depth = 0;

  constructor(clock: Clock = new FakeClock(), nextJobId?: () => `job_${string}`) {
    let n = 0;
    this.jobs = new MemJobs(clock, nextJobId ?? (() => `job_${String(++n).padStart(6, '0')}`));
    this.artifacts.onSize = (delta) => void this.counters.add(COUNTER.storage, delta);
  }

  async transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T> {
    if (this.depth > 0) return fn(this);
    const snap = {
      r: this.runs.map.snapshot(),
      d: this.decisions.map.snapshot(),
      s: this.steps.map.snapshot(),
      p: this.projects.map.snapshot(),
      c: this.artifacts.snapshot(),
      a: this.audit.entries.length,
      u: this.usage.entries.length,
      sc: this.schedules.map.snapshot(),
      j: this.jobs.snapshot(),
      q: structuredClone(this.quotas.value),
      k: new Map(this.counters.values),
    };
    this.depth++;
    try {
      return await fn(this);
    } catch (e) {
      this.runs.map.restore(snap.r);
      this.decisions.map.restore(snap.d);
      this.steps.map.restore(snap.s);
      this.projects.map.restore(snap.p);
      this.artifacts.restore(snap.c);
      this.audit.entries.length = snap.a;
      this.usage.entries.length = snap.u;
      this.schedules.map.restore(snap.sc);
      this.jobs.restore(snap.j);
      this.quotas.value = snap.q;
      this.counters.values = snap.k;
      throw e;
    } finally {
      this.depth--;
    }
  }
}

// ---- Organisations ---------------------------------------------------------

/**
 * The in-memory root of a tenant-data port: each organisation gets its own instance, made when first asked for, so the
 * data of one organisation is invisible to every other by construction.
 */
export class InMemoryOrgScoped<T> implements OrgScoped<T> {
  private readonly byOrg = new Map<OrgId, T>();
  constructor(private readonly make: (orgId: OrgId) => T) {}
  forOrg(orgId: OrgId): T {
    const id = requireOrgId(orgId);
    let v = this.byOrg.get(id);
    if (v === undefined) {
      v = this.make(id);
      this.byOrg.set(id, v);
    }
    return v;
  }
}

export class InMemoryOrganizations implements OrganizationRepository {
  private readonly m = new Map<string, Organization>();
  constructor(orgs: Organization[] = [LOCAL_ORGANIZATION]) {
    for (const o of orgs) this.m.set(o.id, structuredClone(o));
  }
  add(org: Organization): void {
    if (!this.m.has(org.id)) this.m.set(org.id, structuredClone(org));
  }
  async get(id: string) {
    const o = this.m.get(id);
    return o ? structuredClone(o) : undefined;
  }
  async list() {
    return [...this.m.values()].map((o) => structuredClone(o));
  }
}

/** In-memory `TenantStore`: one `InMemoryStore` per organisation. An organisation used for the first time is registered. */
export class InMemoryTenantStore implements TenantStore {
  readonly organizations = new InMemoryOrganizations();
  private readonly stores: InMemoryOrgScoped<InMemoryStore>;
  constructor(clock: Clock = new FakeClock()) {
    let n = 0;
    const nextJobId = (): `job_${string}` => `job_${String(++n).padStart(6, '0')}`;
    this.stores = new InMemoryOrgScoped((orgId) => {
      this.organizations.add({ id: orgId, name: orgId, createdAt: clock.now().toISOString() });
      return new InMemoryStore(clock, nextJobId);
    });
  }
  forOrg(orgId: OrgId): InMemoryStore {
    return this.stores.forOrg(orgId);
  }
}

// ---- Event log -------------------------------------------------------------

export const topicMatches = (e: EventEnvelope, topics: string[] | undefined): boolean => {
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
};

export class InMemoryEventLog implements EventLog {
  private events: EventEnvelope[] = [];
  private seq = 1;
  private floor = 1;
  private listeners = new Set<{ fn: (e: EventEnvelope) => void; topics?: string[] }>();
  constructor(
    private readonly clock: Clock = new FakeClock(),
    private readonly retain = 5000,
  ) {}

  async append(d: EventDraft): Promise<EventEnvelope> {
    const e: EventEnvelope = {
      ...structuredClone(d),
      id: String(this.seq++).padStart(9, '0'),
      at: this.clock.now().toISOString(),
      schema: 1,
    };
    this.events.push(e);
    if (this.events.length > this.retain) {
      this.events.shift();
      this.floor = Number(this.events[0]!.id);
    }
    for (const l of this.listeners) if (topicMatches(e, l.topics)) l.fn(structuredClone(e));
    return structuredClone(e);
  }
  async read(o: EventReadOptions = {}): Promise<EventEnvelope[]> {
    if (o.after !== undefined && Number(o.after) + 1 < this.floor)
      throw new CursorGoneError(o.after);
    const n = o.after ? Number(o.after) : 0;
    return this.events
      .filter((e) => Number(e.id) > n && topicMatches(e, o.topics))
      .slice(0, o.limit ?? 200)
      .map((e) => structuredClone(e));
  }
  subscribe(fn: (e: EventEnvelope) => void, topics?: string[]): () => void {
    const l = { fn, ...(topics ? { topics } : {}) };
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  async latestCursor() {
    return this.events.at(-1)?.id;
  }
}

// ---- Artifacts -------------------------------------------------------------

const sha256 = async (bytes: Uint8Array): Promise<string> =>
  createHash('sha256').update(bytes).digest('hex');

export class InMemoryArtifactStore implements ArtifactStore {
  private meta = new Map<string, Artifact>();
  private blobs = new Map<string, Uint8Array>();
  constructor(
    private readonly clock: Clock = new FakeClock(),
    private readonly ids: IdGenerator = new SequentialIds(),
  ) {}

  async put(i: PutArtifact): Promise<Artifact> {
    const digest = await sha256(i.bytes);
    this.blobs.set(digest, new Uint8Array(i.bytes));
    const prev = i.supersedes ? this.meta.get(i.supersedes) : undefined;
    if (i.supersedes && !prev) throw new Error(`Cannot supersede unknown artifact ${i.supersedes}`);
    const a: Artifact = {
      id: this.ids.next('art'),
      ...(i.runId ? { runId: i.runId as Artifact['runId'] } : {}),
      ...(i.phaseId ? { phaseId: i.phaseId } : {}),
      ...(i.stepId ? { stepId: i.stepId as Artifact['stepId'] } : {}),
      name: i.name,
      type: i.type,
      mediaType: i.mediaType,
      size: i.bytes.byteLength,
      sha256: digest,
      version: (prev?.version ?? 0) + 1,
      ...(prev ? { supersedes: prev.id } : {}),
      status: 'draft',
      producer: i.producer,
      ...(i.summary ? { summary: i.summary } : {}),
      ...(i.derivedFrom ? { derivedFrom: i.derivedFrom as Artifact['derivedFrom'] } : {}),
      ...(i.meta ? { meta: i.meta } : {}),
      renditions: [],
      createdAt: this.clock.now().toISOString(),
      links: {},
    };
    if (prev) this.meta.set(prev.id, { ...prev, status: 'superseded' });
    this.meta.set(a.id, a);
    return structuredClone(a);
  }
  async putStream(i: PutArtifactStream): Promise<Artifact> {
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of i.stream) {
      size += chunk.byteLength;
      if (i.maxBytes !== undefined && size > i.maxBytes)
        throw new ArtifactTooLargeError(size, i.maxBytes);
      parts.push(chunk);
    }
    if (size === 0 && i.rejectEmpty) throw new EmptyArtifactError();
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const p of parts) {
      bytes.set(p, at);
      at += p.byteLength;
    }
    const actual = await sha256(bytes);
    if (i.expectedSha256 && i.expectedSha256.toLowerCase() !== actual)
      throw new ArtifactDigestMismatchError(i.expectedSha256, actual);
    return this.put({
      ...(i.runId ? { runId: i.runId } : {}),
      ...(i.phaseId ? { phaseId: i.phaseId } : {}),
      ...(i.stepId ? { stepId: i.stepId } : {}),
      name: i.name,
      type: i.type,
      mediaType: i.mediaType,
      producer: i.producer,
      bytes,
      ...(i.summary ? { summary: i.summary } : {}),
      ...(i.derivedFrom ? { derivedFrom: i.derivedFrom } : {}),
      ...(i.meta ? { meta: i.meta } : {}),
      ...(i.supersedes ? { supersedes: i.supersedes } : {}),
    });
  }
  /** Tests give this a function to behave like a blob store that can presign. */
  urlFor?: (id: string, opts: { ttlSeconds: number }) => Promise<string | undefined>;
  /** Writes the bytes to a file (a copy, as a blob store without links would). */
  async materialize(id: string, destPath: string): Promise<'linked' | 'copied'> {
    const a = this.meta.get(id);
    const blob = a && this.blobs.get(a.sha256);
    if (!blob) throw new Error(`Artifact ${id} has no content`);
    mkdirSync(dirname(destPath), { recursive: true });
    rmSync(destPath, { force: true });
    writeFileSync(destPath, blob, { mode: 0o444 });
    return 'copied';
  }
  async get(id: string) {
    const a = this.meta.get(id);
    return a ? structuredClone(a) : undefined;
  }
  async read(id: string, range?: ByteRange): Promise<ArtifactContent | undefined> {
    const a = this.meta.get(id);
    const blob = a && this.blobs.get(a.sha256);
    if (!a || !blob) return undefined;
    if (!range) return { bytes: blob.slice(), mediaType: a.mediaType, size: a.size };
    const end = Math.min(range.end, blob.length - 1);
    return {
      bytes: blob.slice(range.start, end + 1),
      mediaType: a.mediaType,
      size: a.size,
      range: { start: range.start, end },
    };
  }
  async versions(id: string): Promise<Artifact[]> {
    let cur = this.meta.get(id);
    if (!cur) return [];
    const chain: Artifact[] = [];
    // Walk to the oldest, then forward through whoever supersedes.
    while (cur?.supersedes) cur = this.meta.get(cur.supersedes);
    while (cur) {
      chain.push(structuredClone(cur));
      const prevId: string = cur.id;
      cur = [...this.meta.values()].find((x) => x.supersedes === prevId);
    }
    return chain;
  }
  async listByRun(
    runId: string,
    f: { phaseId?: string; type?: string; status?: Artifact['status'] } = {},
  ) {
    return [...this.meta.values()]
      .filter(
        (a) =>
          a.runId === runId &&
          (!f.phaseId || a.phaseId === f.phaseId) &&
          (!f.type || a.type === f.type) &&
          (!f.status || a.status === f.status),
      )
      .map((a) => structuredClone(a));
  }
  async setStatus(id: string, status: Artifact['status']): Promise<Artifact> {
    const a = this.meta.get(id);
    if (!a) throw new Error(`Artifact ${id} not found`);
    const next = { ...a, status };
    this.meta.set(id, next);
    return structuredClone(next);
  }
}

// ---- Misc ports ------------------------------------------------------------

export class FakePackRepository implements PackRepository {
  constructor(private readonly packs: Pack[]) {}
  /** Installs a pack (a version of it). */
  add(pack: Pack): void {
    this.packs.push(pack);
  }
  /** Several versions of one pack may be held; without a `sha` the last is the current one. */
  async get(id: string, sha?: string) {
    const all = this.packs.filter((p) => p.id === id);
    return sha ? all.find((p) => p.source.sha === sha) : all[all.length - 1];
  }
  async list() {
    return [...this.packs];
  }
}

export class StaticSecretResolver implements SecretResolver {
  constructor(private readonly values: Record<string, string> = {}) {}
  async resolve(ref: string) {
    return this.values[ref];
  }
}

export class RecordingNotifier implements Notifier {
  readonly sent: EventEnvelope[] = [];
  async notify(e: EventEnvelope) {
    this.sent.push(e);
  }
}

export class RecordingExecutor implements RunExecutor {
  readonly signals: Parameters<RunExecutor['onDecisionResolved']>[0][] = [];
  async onDecisionResolved(s: Parameters<RunExecutor['onDecisionResolved']>[0]) {
    this.signals.push(s);
  }
  /** Runs a test says have an orchestrator turn in flight. */
  readonly turns = new Set<string>();
  turnInFlight(runId: string): boolean {
    return this.turns.has(runId);
  }
  /** The orchestrator's agent and context, by run, as a test sets them. */
  readonly conversations = new Map<string, { agentId?: string; contextId?: string }>();
  conversation(runId: string) {
    return this.conversations.get(runId);
  }
}

export class InMemoryMemoryStore implements MemoryStore {
  private readonly map = new VersionedMap<MemoryRecord>();
  async get(id: string) {
    return this.map.get(id);
  }
  async put(r: MemoryRecord, expected?: number) {
    return this.map.put(r, expected);
  }
  async search(q: MemoryQuery) {
    const rows = this.map
      .all()
      .filter(
        ({ value: m }) =>
          (!q.scope || (m.scope.type === q.scope.type && m.scope.id === q.scope.id)) &&
          (!q.status || q.status.includes(m.status)) &&
          (!q.tag || m.tags.includes(q.tag)) &&
          (!q.q || m.content.toLowerCase().includes(q.q.toLowerCase())),
      );
    return paginate(rows, q);
  }
}

/** A scripted turn: a fixed list of events, or a function that plays the agent (e.g. calls MCP tools like a real LLM would). */
export type GatewayTurn =
  | GatewayEvent[]
  | ((
      message: SendMessage,
      agent: AgentRef,
    ) => AsyncIterable<GatewayEvent> | GatewayEvent[] | Promise<GatewayEvent[]>);

/** Scripted agent: replays the turns queued for a role, so a run can complete with no real backend. */
export class FakeAgentGateway implements AgentGateway {
  readonly sent: { agent: AgentRef; text: string; contextId?: string; messageId?: string }[] = [];
  readonly canceled: string[] = [];
  /** Every answer to an agent prompt, in order. */
  readonly replies: { agent: AgentRef; answer: InteractionAnswer }[] = [];
  private readonly answers: Record<string, GatewayTurn[]> = {};
  constructor(private readonly script: Record<string, GatewayTurn[]> = {}) {}
  queue(role: string, ...turns: GatewayTurn[]): void {
    (this.script[role] ??= []).push(...turns);
  }
  async *send(agent: AgentRef, message: SendMessage): AsyncIterable<GatewayEvent> {
    this.sent.push({
      agent,
      text: message.text,
      ...(message.contextId ? { contextId: message.contextId } : {}),
      ...(message.messageId ? { messageId: message.messageId } : {}),
    });
    const turn = this.script[agent.role]?.shift() ?? [
      { kind: 'state', state: 'completed', taskId: `task_${agent.role}` },
    ];
    const events = typeof turn === 'function' ? await turn(message, agent) : turn;
    for await (const e of events as AsyncIterable<GatewayEvent> | GatewayEvent[]) {
      if (message.signal?.aborted) return;
      yield e;
    }
  }
  async cancel(_agent: AgentRef, taskId: string) {
    this.canceled.push(taskId);
  }
  /** Queues what the agent does after its next prompt is answered (events, or a function that may throw). */
  queueReply(role: string, ...turns: GatewayTurn[]): void {
    (this.answers[role] ??= []).push(...turns);
  }
  async *reply(agent: AgentRef, answer: InteractionAnswer): AsyncIterable<GatewayEvent> {
    this.replies.push({ agent, answer });
    const turn = this.answers[agent.role]?.shift() ?? [
      { kind: 'state', state: 'completed', taskId: answer.taskId },
    ];
    const msg: SendMessage = {
      text: answer.text ?? '',
      ...(answer.signal ? { signal: answer.signal } : {}),
    };
    const events = typeof turn === 'function' ? await turn(msg, agent) : turn;
    for await (const e of events as AsyncIterable<GatewayEvent> | GatewayEvent[]) {
      if (answer.signal?.aborted) return;
      yield e;
    }
  }
  /** Tasks `getTask`, `listTasks` and `subscribe` know about; set by a test. */
  readonly tasks = new Map<string, TaskSnapshot>();
  readonly subscribed: string[] = [];
  async getTask(_agent: AgentRef, taskId: string) {
    return this.tasks.get(taskId);
  }
  async listTasks(_agent: AgentRef, query: TaskListQuery = {}) {
    return {
      tasks: [...this.tasks.values()].filter(
        (t) =>
          (!query.contextId || t.contextId === query.contextId) &&
          (!query.state || t.state === query.state),
      ),
    };
  }
  async *subscribe(_agent: AgentRef, taskId: string): AsyncIterable<GatewayEvent> {
    this.subscribed.push(taskId);
    const t = this.tasks.get(taskId);
    if (!t) throw new Error(`Unknown task ${taskId}`);
    yield {
      kind: 'state',
      state: t.state,
      taskId,
      ...(t.contextId ? { contextId: t.contextId } : {}),
      ...(t.text ? { text: t.text } : {}),
    };
  }
}

/** In-memory AgentRuntime: "spawns" instantly, no processes. Pair with FakeAgentGateway for whole-run tests. */
export class FakeAgentRuntime implements AgentRuntime {
  private agents = new Map<string, Agent>();
  readonly spawned: SpawnSpec[] = [];
  private n = 0;
  async spawn(spec: SpawnSpec): Promise<Agent> {
    this.spawned.push(spec);
    const id = (spec.instanceId ?? `agt_fake${++this.n}`) as Agent['id'];
    const a: Agent = {
      id,
      definitionId: spec.definition.id,
      role: spec.definition.role,
      variant: spec.definition.variant,
      backend: spec.definition.backend.wrapper,
      status: spec.assignment ? 'busy' : 'idle',
      url: `http://127.0.0.1:${40000 + this.n}`,
      port: 40000 + this.n,
      startedAt: '2026-10-03T09:00:00.000Z',
      ...(spec.assignment ? { assignment: spec.assignment } : {}),
      links: {},
    };
    this.agents.set(id, a);
    return structuredClone(a);
  }
  /** Puts an agent under a runner (and, with `runId`, on a run), as a hub-backed runtime would report it. */
  place(agent: Pick<AgentRef, 'id' | 'role' | 'backend'>, runnerId: string, runId?: string): void {
    this.agents.set(agent.id, {
      id: agent.id as Agent['id'],
      definitionId: agent.role,
      role: agent.role,
      backend: agent.backend,
      status: runId ? 'busy' : 'idle',
      runnerId,
      url: `http://${agent.id}.agents.krama.invalid`,
      startedAt: '2026-10-03T09:00:00.000Z',
      ...(runId ? { assignment: { runId: runId as never } } : {}),
      links: {},
    });
  }
  async stop(id: string) {
    const a = this.agents.get(id);
    if (a) a.status = 'stopped';
  }
  async restart(id: string) {
    const a = this.agents.get(id);
    if (!a) throw new Error(`Agent not found: ${id}`);
    a.status = 'idle';
    return structuredClone(a);
  }
  get(id: string) {
    const a = this.agents.get(id);
    return a ? structuredClone(a) : undefined;
  }
  list(f: AgentFilter = {}) {
    return [...this.agents.values()]
      .filter(
        (a) =>
          (!f.status || f.status.includes(a.status)) &&
          (!f.role || a.role === f.role) &&
          (!f.runId || a.assignment?.runId === f.runId),
      )
      .map((a) => structuredClone(a));
  }
  assign(id: string, assignment: Agent['assignment'] | undefined) {
    const a = this.agents.get(id);
    if (!a || a.status === 'stopped') return;
    if (assignment) a.assignment = assignment;
    else delete a.assignment;
    a.status = assignment ? 'busy' : 'idle';
  }
  ref(id: string): AgentRef | undefined {
    const a = this.agents.get(id);
    return a && a.status !== 'stopped'
      ? { id: a.id, url: a.url, role: a.role, backend: a.backend }
      : undefined;
  }
  async shutdown() {
    for (const a of this.agents.values()) a.status = 'stopped';
  }
}

// ---- Wiring ----------------------------------------------------------------

/** In-memory root ports: every tenant-data port keeps each organisation's data apart. */
export interface FakeTenantPorts extends TenantPorts {
  store: InMemoryTenantStore;
  events: InMemoryOrgScoped<InMemoryEventLog>;
  artifacts: InMemoryOrgScoped<InMemoryArtifactStore>;
  packs: InMemoryOrgScoped<FakePackRepository>;
  memory: InMemoryOrgScoped<InMemoryMemoryStore>;
  ledger: InMemoryOrgScoped<InMemoryAuditLedger>;
  auditBlobs: InMemoryOrgScoped<InMemoryAuditBlobs>;
  clock: FakeClock;
  ids: SequentialIds;
  notifier: RecordingNotifier;
  executor: RecordingExecutor;
  gateway: FakeAgentGateway;
  agents: FakeAgentRuntime;
  fireTimes: FakeFireTimes;
}

/** In-memory ports of one organisation (`org_local` from `createFakePorts`), with the root they came from. */
export interface FakePorts extends Ports {
  store: InMemoryStore;
  events: InMemoryEventLog;
  artifacts: InMemoryArtifactStore;
  clock: FakeClock;
  ids: SequentialIds;
  notifier: RecordingNotifier;
  executor: RecordingExecutor;
  memory: InMemoryMemoryStore;
  gateway: FakeAgentGateway;
  agents: FakeAgentRuntime;
  ledger: InMemoryAuditLedger;
  auditBlobs: InMemoryAuditBlobs;
  fireTimes: FakeFireTimes;
  /** The root: `tenant.forOrg(...)` and `portsForOrg(tenant, ...)` reach other organisations. */
  tenant: FakeTenantPorts;
}

/** In-memory root ports. `packs` are the packs of `org_local`; any other organisation starts with none. */
export function createFakeTenantPorts(packs: Pack[] = []): FakeTenantPorts {
  const clock = new FakeClock();
  const ids = new SequentialIds();
  return {
    store: new InMemoryTenantStore(clock),
    events: new InMemoryOrgScoped(() => new InMemoryEventLog(clock)),
    artifacts: new InMemoryOrgScoped(() => new InMemoryArtifactStore(clock, ids)),
    packs: new InMemoryOrgScoped((org) => new FakePackRepository(org === ORG_LOCAL ? packs : [])),
    clock,
    ids,
    notifier: new RecordingNotifier(),
    secrets: new StaticSecretResolver(),
    executor: new RecordingExecutor(),
    memory: new InMemoryOrgScoped(() => new InMemoryMemoryStore()),
    ledger: new InMemoryOrgScoped(() => new InMemoryAuditLedger(() => clock.now())),
    auditBlobs: new InMemoryOrgScoped(() => new InMemoryAuditBlobs()),
    gateway: new FakeAgentGateway(),
    agents: new FakeAgentRuntime(),
    fireTimes: new FakeFireTimes(),
  };
}

/** A complete set of in-memory ports of `org_local` for tests, demos and the walking skeleton. */
export function createFakePorts(packs: Pack[] = []): FakePorts {
  return fakePortsForOrg(createFakeTenantPorts(packs), ORG_LOCAL);
}

/** One organisation's in-memory ports from a fake root. */
export function fakePortsForOrg(tenant: FakeTenantPorts, orgId: OrgId): FakePorts {
  return Object.assign(portsForOrg(tenant, orgId), { tenant }) as FakePorts;
}

export type { Run };
