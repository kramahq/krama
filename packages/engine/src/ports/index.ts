import type {
  AuditActor,
  AuditBlobRef,
  AuditDraft,
  AuditRecord,
  AuditVerifyResult,
  ActorRef,
  Agent,
  AgentDefinition,
  BackendDescriptor,
  Artifact,
  AuditEntry,
  Decision,
  EventEnvelope,
  MemoryRecord,
  OrgId,
  Organization,
  Pack,
  PackSandboxSetting,
  PlacementRequest,
  Project,
  QuotaOverrides,
  Run,
  RunnerState,
  RunStatus,
  Schedule,
  Spend,
  Step,
  Usage,
  WorkItem,
} from '@kramahq/contract';
import type { DecisionRecord } from '../domain/decision.js';
import type { PlacementOutcome } from '../domain/placement.js';
import type { RunSandboxes } from './hibernation.js';

// ---- Cross-cutting ---------------------------------------------------------

export interface Clock {
  now(): Date;
}

/** Prefixed, sortable ids such as `run_01J…` (contract section 3.1). */
export interface IdGenerator {
  next<P extends string>(prefix: P): `${P}_${string}`;
}

/** Resolves a secret reference to its value. Values must never be logged or put in events. */
export interface SecretResolver {
  resolve(ref: string): Promise<string | undefined>;
}

export interface Notifier {
  notify(event: EventEnvelope): Promise<void>;
}

// ---- Persistence -----------------------------------------------------------

/** Optimistic concurrency: every stored value carries a version, surfaced as an `ETag`. */
export interface Versioned<T> {
  value: T;
  version: number;
}

/** Thrown by `put` when `expectedVersion` does not match (HTTP 412). */
export class VersionConflictError extends Error {
  constructor(
    readonly id: string,
    readonly expected: number | undefined,
    readonly actual: number | undefined,
  ) {
    super(`Version conflict on ${id}: expected ${expected ?? 'new'}, found ${actual ?? 'none'}`);
    this.name = 'VersionConflictError';
  }
}

/** A run plus engine-private bookkeeping that is not part of the API shape. */
export interface RunRecord {
  run: Run;
  /** Automated evaluator loop counts per `from→to` pair. */
  loops: Record<string, number>;
  /** Budget warning already emitted (so it fires once). */
  warned?: boolean;
  /** A person chose to continue past the cap; budget enforcement is waived for this run. */
  capWaived?: boolean;
  /**
   * For agents that report what their whole session has cost so far rather than what one task cost: the highest total
   * counted, in USD, per session. What a new report adds to the run's spend is its growth over this.
   */
  sessionTotals?: Record<string, number>;
  /** A person gave the final approval a `review`-mode run needs before it can complete (M4.9). Cleared by a re-plan. */
  finalApproved?: boolean;
  idempotencyKey?: string;
  /** Times this run was woken by a trigger; capped by platform policy so a run cannot sleep and wake for ever. */
  wakes?: number;
  /** The engine's own bookkeeping of hibernation (ADR-0035); what people see is `run.hibernation`. */
  hibernation?: HibernationBookkeeping;
}

/** What the engine remembers of hibernating a run, beside what the run shows. */
export interface HibernationBookkeeping {
  /**
   * How far saving the run got: `begun` (nothing touched), `quiesced` (its agents were stopped), `captured` (every part
   * is in storage and on record). Present only while `run.hibernation.state` is `hibernating`.
   */
  phase?: 'begun' | 'quiesced' | 'captured';
  /**
   * The bytes of the run's snapshot counted against the organisation's storage, from when it was stored until it is
   * thrown away (put back, given up, or the run ended). Counted and uncounted in the same write as the record.
   */
  storedBytes?: number;
  /** The id the snapshot is asked for by, fixed before it is asked, so asking again is the same snapshot. */
  snapshotId?: string;
  /**
   * The agents that were stopped for a snapshot, until each is started again: the next agent started for the run with
   * the same definition and role takes the same instance id (so its files are its own again), and is told whether its
   * conversation continues.
   */
  carried?: CarriedAgent[];
  /** The last time hibernating was tried and given up, so it is not tried again at once. */
  lastAttempt?: { at: string; reason: string; failures: number };
  /** Set when the run was put back, until its orchestrator has been told. */
  resumed?: ResumeNote;
}

/** What a run that was put back tells its orchestrator, once. */
export interface ResumeNote {
  /** When the run was put back. */
  at: string;
  /** How long its sandbox was gone, in milliseconds. */
  awayMs: number;
  /** The agents that start afresh and remember nothing of their earlier conversations. */
  restarted: { id: string; role: string }[];
}

export interface CarriedAgent {
  id: string;
  definitionId: string;
  role: string;
  backend: string;
  /** `resume`: its backend continues its session. `restart`: it starts afresh and must be told. */
  session: 'resume' | 'restart';
  /** The A2A context its conversation was in, when the engine knows it. */
  contextId?: string;
  /** Every context it was spoken to in before it was stopped (the most recent fifty), from the run's steps. */
  contexts?: string[];
  /** Set once an agent was started in its place. */
  claimed?: boolean;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface ListOptions {
  limit?: number;
  cursor?: string;
}

export interface RunQuery extends ListOptions {
  status?: RunStatus[];
  packId?: string;
  projectId?: string;
  q?: string;
  /** Oldest first instead of newest first (the order a queue is served in). */
  oldestFirst?: boolean;
}

export interface RunRepository {
  get(id: string): Promise<Versioned<RunRecord> | undefined>;
  /** `expectedVersion` undefined creates (fails if it exists); otherwise it must match. */
  put(record: RunRecord, expectedVersion?: number): Promise<Versioned<RunRecord>>;
  list(query?: RunQuery): Promise<Page<Versioned<RunRecord>>>;
  findByIdempotencyKey(key: string): Promise<Versioned<RunRecord> | undefined>;
  /** How many runs are in these statuses, counted on the status index, without reading them. */
  count(statuses: readonly RunStatus[]): Promise<number>;
}

export interface DecisionQuery extends ListOptions {
  status?: Decision['status'][];
  kind?: Decision['kind'][];
  runId?: string;
}

export interface DecisionRepository {
  get(id: string): Promise<Versioned<DecisionRecord> | undefined>;
  put(record: DecisionRecord, expectedVersion?: number): Promise<Versioned<DecisionRecord>>;
  list(query?: DecisionQuery): Promise<Page<Versioned<DecisionRecord>>>;
}

export interface StepRepository {
  get(id: string): Promise<Versioned<Step> | undefined>;
  put(step: Step, expectedVersion?: number): Promise<Versioned<Step>>;
  listByRun(runId: string): Promise<Step[]>;
}

export interface ProjectRepository {
  get(id: string): Promise<Versioned<Project> | undefined>;
  put(project: Project, expectedVersion?: number): Promise<Versioned<Project>>;
  list(options?: ListOptions): Promise<Page<Versioned<Project>>>;
}

export interface AuditLog {
  append(entry: AuditEntry): Promise<void>;
  list(options?: ListOptions & { actor?: string; action?: string }): Promise<Page<AuditEntry>>;
}

export interface UsageEntry {
  runId: string;
  phaseId?: string;
  stepId?: string;
  at: string;
  /** `null` = provider did not report cost; never estimated. */
  cost: Spend;
  usage: Usage[];
  /** Who reported it. Absent on entries written before this was recorded, and on spend with no known reporter. */
  agent?: { id: string; role: string; backend: string };
}

export interface UsageLedger {
  append(entry: UsageEntry): Promise<void>;
  forRun(runId: string): Promise<UsageEntry[]>;
}

/** Artifact metadata (blobs live in an `ArtifactStore` adapter such as `artifacts-fs`). */
export interface ArtifactCatalog {
  /** Insert or replace by id. */
  put(artifact: Artifact): Promise<void>;
  get(id: string): Promise<Artifact | undefined>;
  /** The artifact that supersedes `id`, if any. */
  findSuperseding(id: string): Promise<Artifact | undefined>;
  listByRun(
    runId: string,
    filter?: { phaseId?: string; type?: string; status?: Artifact['status'] },
  ): Promise<Artifact[]>;
}

// ---- Triggers --------------------------------------------------------------

/**
 * One thing to do at a time: the single timer row behind every trigger. A job knows nothing about agents, packs or
 * prompts; `kind` names the handler that is given `payload` when the job is due. New kinds need no schema change.
 *
 * Kinds used by Krama itself: `schedule.fire` (payload `{ scheduleId, fireAt }`), `run.wake` (payload
 * `{ runId, note }`), `decision.expire` (payload `{ decisionId }`), `memory.curate` (payload `{ runId }`).
 */
export interface Job {
  id: `job_${string}`;
  kind: string;
  /** ISO-8601 UTC. The job is due when this is not after now. */
  dueAt: string;
  payload: Record<string, unknown>;
  /**
   * `pending`: waiting for `dueAt`. `claimed`: a server took it and holds the lease. `done`, `failed` and `canceled`
   * are final.
   */
  status: 'pending' | 'claimed' | 'done' | 'failed' | 'canceled';
  /** What the job belongs to, so its jobs can be listed and canceled together (`run:run_…`, `schedule:sch_…`). */
  owner?: string;
  /**
   * At most one job that is not final may hold a given key; `enqueue` with a key already held returns that job
   * instead of adding one. This is what makes a repeated enqueue harmless.
   */
  dedupeKey?: string;
  /** Times a claim was taken. */
  attempts: number;
  /** While `claimed`: when the claim lapses and another server may take the job. ISO-8601 UTC. */
  leaseUntil?: string;
  /** The last failure, kept for the operator. Never a secret. */
  lastError?: string;
  createdAt: string;
  /**
   * The organisation whose queue the job is in. Set on a job taken through `jobsAcrossOrgs` (the timer loop), so its
   * handler acts in that organisation; a queue of one organisation need not set it.
   */
  orgId?: OrgId;
}

/**
 * A job time in the one form the queue compares as text: UTC with milliseconds, as `toISOString` writes it. Any other
 * ISO form (no milliseconds, an offset) would sort wrongly against it, so every time is passed through here on its way in.
 */
export function jobTime(value: string): string {
  const t = new Date(value);
  if (Number.isNaN(t.getTime())) throw new RangeError(`Not a time: ${value}`);
  return t.toISOString();
}

export type JobDraft = Pick<Job, 'kind' | 'dueAt' | 'payload'> &
  Partial<Pick<Job, 'owner' | 'dedupeKey'>>;

export interface JobQueue {
  /** Adds a job, or returns the one already holding `dedupeKey`. */
  enqueue(draft: JobDraft): Promise<Job>;
  /**
   * Takes up to `limit` due jobs, oldest `dueAt` first, in one atomic step so two servers never take the same one:
   * `pending` jobs whose `dueAt` is not after `now`, and `claimed` jobs whose lease has lapsed. Each returned job is
   * `claimed`, with `attempts` incremented and `leaseUntil` set to `now + leaseMs`.
   */
  claimDue(now: Date, limit: number, leaseMs: number): Promise<Job[]>;
  /** Marks a claimed job `done`. */
  complete(id: string): Promise<void>;
  /**
   * A claimed job did not succeed. With `retryAt` it goes back to `pending` with that `dueAt`; without, it becomes
   * `failed`. `error` is stored as `lastError`.
   */
  fail(id: string, error: string, retryAt?: string): Promise<void>;
  /** Cancels a job that is not final. Returns whether it changed anything. */
  cancel(id: string): Promise<boolean>;
  /** Cancels every job of an owner that is not final (a run that stopped, a schedule that was deleted). */
  cancelByOwner(owner: string): Promise<number>;
  get(id: string): Promise<Job | undefined>;
  list(
    query?: ListOptions & { owner?: string; kind?: string; status?: Job['status'][] },
  ): Promise<Page<Job>>;
}

export interface ScheduleQuery extends ListOptions {
  status?: Schedule['status'][];
  projectId?: string;
  packId?: string;
}

export interface ScheduleRepository {
  get(id: string): Promise<Versioned<Schedule> | undefined>;
  put(schedule: Schedule, expectedVersion?: number): Promise<Versioned<Schedule>>;
  list(query?: ScheduleQuery): Promise<Page<Versioned<Schedule>>>;
  delete(id: string): Promise<boolean>;
}

/** The triggers that fire by the clock. Webhook and event triggers fire when something arrives, not by time. */
export type TimeTrigger = Extract<Schedule['trigger'], { type: 'cron' | 'interval' | 'once' }>;

/**
 * Works out when a time trigger fires. The engine owns no calendar maths; the server plugs in the scheduler package's
 * functions, so the engine does not depend on it.
 */
export interface FireTimes {
  /**
   * The first fire strictly after `after`, or undefined when it never fires again. `anchor` keeps an interval on a fixed
   * grid (`anchor + k * everySeconds`).
   */
  next(trigger: TimeTrigger, after: Date, anchor?: Date): Date | undefined;
  /** What is wrong with the trigger, as a sentence for a person; undefined when it is fine. */
  validate(trigger: TimeTrigger): string | undefined;
}

/** The limits set for one organisation (quota by quota; a quota not set follows the deployment's default). */
export interface QuotaRepository {
  get(): Promise<{ overrides: QuotaOverrides; updatedAt: string; updatedBy?: string } | undefined>;
  /** Replaces what was set. */
  put(overrides: QuotaOverrides, at: string, by?: string): Promise<void>;
}

/**
 * Running totals of one organisation, kept as work happens so reading them never scans runs or files. A counter that was
 * never written is 0. Names are the engine's (`COUNTER` in the quota rules); periods are part of the name.
 */
export interface UsageCounters {
  get(key: string): Promise<number>;
  /** Adds `delta` (never below 0) and returns the new total. Inside a transaction it commits or rolls back with it. */
  add(key: string, delta: number): Promise<number>;
  /**
   * Holds the organisation's quota lock until the transaction ends, so two requests deciding whether a slot is free
   * cannot both see it free. A store that runs one transaction at a time need not do anything.
   */
  lock(): Promise<void>;
}

/**
 * The tenant data of **one organisation** (ADR-0036). A `Store` is only ever obtained from `TenantStore.forOrg`, and nothing
 * it returns or changes belongs to another organisation.
 */
export interface Store {
  /** Timer rows (triggers). Optional until both store adapters implement it; the trigger service requires it. */
  jobs?: JobQueue;
  /** Optional until both store adapters implement it. */
  schedules?: ScheduleRepository;
  runs: RunRepository;
  decisions: DecisionRepository;
  steps: StepRepository;
  artifacts: ArtifactCatalog;
  projects: ProjectRepository;
  audit: AuditLog;
  usage: UsageLedger;
  /** The limits set for this organisation. */
  quotas: QuotaRepository;
  /** Running totals for the quotas (runs today, sandbox time this month, storage). */
  counters: UsageCounters;
  /**
   * The audit ledger bound to this store. Inside a transaction its appends commit or roll back with it, and its
   * subscribers hear nothing until the commit. Absent on a store that cannot do that; the engine then uses `Ports.ledger`.
   */
  ledger?: AuditLedger;
  /** Runs `fn` atomically; if it throws, nothing is applied. */
  transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T>;
}

// ---- Organisations (ADR-0036) ------------------------------------------------

/**
 * A port that holds tenant data, seen from the top. It reads and writes nothing itself: it only hands out the view of one
 * organisation, and that view sees that organisation's data and nothing else. `forOrg` throws for something that is not an
 * organisation id, and an adapter that cannot hold an organisation's data throws rather than hand out another's.
 */
export interface OrgScoped<T> {
  forOrg(orgId: OrgId): T;
}

/** The organisations this deployment holds. A local install holds one, `org_local`. */
export interface OrganizationRepository {
  get(id: string): Promise<Organization | undefined>;
  /** Oldest first. */
  list(): Promise<Organization[]>;
}

/**
 * The timer loop's view of the job queues of every organisation. Each job `claimDue` returns carries the organisation
 * whose queue held it (`job.orgId`); `complete` and `fail` act on the job wherever it is.
 */
export type JobsAcrossOrgs = Pick<JobQueue, 'claimDue' | 'complete' | 'fail'>;

/** The root of storage: the organisations, and the store of each. It has no repositories of its own. */
export interface TenantStore extends OrgScoped<Store> {
  organizations: OrganizationRepository;
  /**
   * Claims due jobs across every organisation in one step, fairly between them. Optional: without it the timer loop
   * asks each organisation's queue in turn (see `jobsAcrossOrgs`).
   */
  allOrgJobs?: JobsAcrossOrgs;
}

// ---- Events ----------------------------------------------------------------

export type EventDraft = Omit<EventEnvelope, 'id' | 'at' | 'schema'>;

/** Thrown when a cursor is older than retention (HTTP 410 + snapshot link). */
export class CursorGoneError extends Error {
  constructor(readonly cursor: string) {
    super(`Cursor ${cursor} is older than retained history`);
    this.name = 'CursorGoneError';
  }
}

export interface EventReadOptions {
  /** Return events strictly after this cursor. */
  after?: string;
  /** Topics (`run:{id}`, `runs`, `inbox`, `agent:{id}`, `agents`, `memory`, `schedules`, `packs`, `operations:{id}`, `audit`). Empty = all. */
  topics?: string[];
  limit?: number;
}

export interface EventLog {
  /** Assigns a monotonic cursor and a timestamp. */
  append(draft: EventDraft): Promise<EventEnvelope>;
  read(options?: EventReadOptions): Promise<EventEnvelope[]>;
  /** Live tail; returns an unsubscribe function. */
  subscribe(listener: (e: EventEnvelope) => void, topics?: string[]): () => void;
  /** Cursor of the newest event, or `undefined` when empty. */
  latestCursor(): Promise<string | undefined>;
}

// ---- Audit ledger ----------------------------------------------------------

export interface AuditReadOptions {
  /** Records strictly after this sequence number. */
  afterSeq?: number;
  limit?: number;
  /** Records strictly before this sequence number (with `order: 'desc'`, the cursor of a newest-first page). */
  beforeSeq?: number;
  /** `asc` (default) is the order they were written; `desc` is newest first. The limit applies after ordering. */
  order?: 'asc' | 'desc';
  /** Only records by this actor id. */
  actor?: string;
  /** Only records about this run (on the control chain, a run's seal and the commands about it). */
  runId?: string;
  /** Only this kind, or a kind under it (`run` matches `run` and `run.created`, not `runner`). */
  kind?: string;
  /** Time range on `at`, inclusive. */
  from?: string;
  to?: string;
}

/** Whether a record's kind is `kind` or a kind under it. */
export const kindMatches = (recordKind: string, kind: string): boolean =>
  recordKind === kind || recordKind.startsWith(`${kind}.`);

export interface AuditHead {
  seq: number;
  hash: string;
}

export interface AuditVerifyOptions {
  /** A head kept somewhere the table's writers cannot reach (an export manifest, the control chain). */
  expectedHead?: AuditHead;
  /** Also check that every blob a record points to exists and hashes to its name. */
  blobs?: AuditBlobs;
}

/**
 * The append-only, hash-chained record of what was said and done (ADR-0013). Appending is serialised per chain, so a
 * chain has no gaps and no two records share a position. An append with a `sourceEventId` already in the chain writes
 * nothing and returns the existing record, which is what makes a retried POST harmless. Nothing here updates or
 * deletes a record; `verify` finds a record that someone changed or removed another way.
 */
export interface AuditLedger {
  append(draft: AuditDraft): Promise<{ record: AuditRecord; duplicate: boolean }>;
  /** Oldest first. */
  read(chain: string, options?: AuditReadOptions): Promise<AuditRecord[]>;
  head(chain: string): Promise<AuditHead | undefined>;
  /** Chain names, optionally those that start with `prefix` (`run:`). */
  chains(prefix?: string): Promise<string[]>;
  verify(chain: string, options?: AuditVerifyOptions): Promise<AuditVerifyResult>;
  /** Called after a record is stored (never before), for the live view. */
  subscribe(listener: (r: AuditRecord) => void, chains?: string[]): () => void;
}

/** Content-addressed bodies too large to keep inline in a record. */
export interface AuditBlobs {
  put(bytes: Uint8Array, mediaType: string): Promise<AuditBlobRef>;
  get(sha256: string): Promise<Uint8Array | undefined>;
  has(sha256: string): Promise<boolean>;
}

// ---- Transcript ------------------------------------------------------------

/** One entry of a run's transcript: something said or done in the run, written losslessly (ADR-0013). */
export interface TranscriptWrite {
  runId: string;
  actor: AuditActor;
  /** `message.user`, `message.agent`, `tool.call`, `tool.result`, `thinking`, `status`, `usage`, `a2a.request`, `a2a.frame`, `decision.requested`, ... */
  kind: string;
  source: AuditRecord['source'];
  /** The sender's own id for this event; a second write with the same one is not recorded again. */
  sourceEventId?: string;
  at?: string;
  phaseId?: string;
  stepId?: string;
  decisionId?: string;
  correlation?: Record<string, string>;
  /** The body, in full. Secrets are masked and large bodies are stored by hash; nothing is shortened. */
  payload?: unknown;
  /** What the caller saw, so silence and unbalanced starts can be reported as findings when the run closes. */
  observe?: {
    agentId: string;
    role?: string;
    channel: 'sink' | 'stream';
    traceId?: string;
    lifecycle?: 'started' | 'finished' | 'error';
  };
}

/** Where everything said and done in a run is recorded before it is shown (write-ahead). */
export interface Transcript {
  /** Records one entry. A failure is counted and reported, and does not stop the run (unless the recorder is strict). */
  record(w: TranscriptWrite): Promise<void>;
  /** Records something that belongs to no single run (an event that could not be attributed) on the control chain. */
  recordControl(w: Omit<TranscriptWrite, 'runId'> & { runId?: string }): Promise<void>;
  /** An agent was started so that it reports to the event sink; silence from it while Krama saw it work is a finding. */
  expectSink(runId: string, agent: { id: string; role?: string }): void;
  /** Krama saw this agent work (it sent it a task). */
  noteActivity(runId: string, agentId: string): void;
  /** Writes the findings and a summary for the run, once. */
  closeRun(runId: string): Promise<void>;
}

// ---- Artifacts -------------------------------------------------------------

export interface PutArtifact {
  runId?: string;
  phaseId?: string;
  stepId?: string;
  name: string;
  type: string;
  mediaType: string;
  producer: ActorRef;
  bytes: Uint8Array;
  summary?: string;
  derivedFrom?: string[];
  meta?: Record<string, unknown>;
  /** Id of the artifact this one supersedes (creates version n+1). */
  supersedes?: string;
}

export interface ByteRange {
  start: number;
  /** Inclusive. */
  end: number;
}

export interface ArtifactContent {
  bytes: Uint8Array;
  mediaType: string;
  /** Total size of the artifact, regardless of the range returned. */
  size: number;
  range?: ByteRange;
}

/** What `putStream` takes: the same as `put`, with the bytes arriving as a stream. */
export type PutArtifactStream = Omit<PutArtifact, 'bytes'> & {
  stream: AsyncIterable<Uint8Array>;
  /** Stop and throw `ArtifactTooLargeError` as soon as more than this many bytes have arrived. */
  maxBytes?: number;
  /** Hex SHA-256 the bytes must have; otherwise `ArtifactDigestMismatchError` and nothing is stored. */
  expectedSha256?: string;
  /** Throw `EmptyArtifactError` for a stream with no bytes. */
  rejectEmpty?: boolean;
};

/** More bytes than the store (or the caller's `maxBytes`) accepts. */
export class ArtifactTooLargeError extends Error {
  constructor(
    /** Bytes seen so far; for a stream, the count when it was stopped, not the full size. */
    readonly size: number,
    readonly max: number,
  ) {
    super(`Artifact is ${size} bytes; the limit is ${max}`);
    this.name = 'ArtifactTooLargeError';
  }
}

/** The bytes did not hash to the digest the caller promised. */
export class ArtifactDigestMismatchError extends Error {
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super('The SHA-256 of the bytes does not match the one given');
    this.name = 'ArtifactDigestMismatchError';
  }
}

/** A stream with no bytes where a file was required. */
export class EmptyArtifactError extends Error {
  constructor() {
    super('The file is empty');
    this.name = 'EmptyArtifactError';
  }
}

export interface ArtifactStore {
  /** Stores bytes content-addressed; computes size and sha256. */
  put(input: PutArtifact): Promise<Artifact>;
  /**
   * Like `put`, for bytes that arrive as a stream: a store must not hold the whole body in memory. Nothing is recorded
   * when it throws (too large, digest mismatch, empty, or the stream failed).
   */
  putStream(input: PutArtifactStream): Promise<Artifact>;
  /**
   * A direct download URL that works for `ttlSeconds` (a presigned object-store URL). A store that cannot make one, or
   * does not know the artifact, leaves this out or answers `undefined`; the caller then serves the bytes itself.
   */
  urlFor?(id: string, opts: { ttlSeconds: number }): Promise<string | undefined>;
  /**
   * Puts the artifact's content at a local path as cheaply as the store can, creating the folders above it, and says
   * how. The file is read-only and the stored content is never changed by changing it. Safe to repeat: an intact copy
   * already at the path is left alone. Throws when the artifact has no content.
   */
  materialize?(id: string, destPath: string): Promise<'linked' | 'copied'>;
  get(id: string): Promise<Artifact | undefined>;
  read(id: string, range?: ByteRange): Promise<ArtifactContent | undefined>;
  /** Version chain from oldest to newest. */
  versions(id: string): Promise<Artifact[]>;
  listByRun(
    runId: string,
    filter?: { phaseId?: string; type?: string; status?: Artifact['status'] },
  ): Promise<Artifact[]>;
  setStatus(id: string, status: Artifact['status']): Promise<Artifact>;
}

// ---- Agents ----------------------------------------------------------------

export interface AgentRef {
  id: string;
  url: string;
  role: string;
  backend: string;
  /** An agent Krama did not start (a roster entry by card URL). Reached with the stricter outbound policy. */
  external?: boolean;
}

export type TaskState =
  'working' | 'input_required' | 'completed' | 'failed' | 'canceled' | 'timed_out';

/** One choice of an agent's prompt. The id is the wrapper's own, so the answer needs no translation. */
export interface AgentInteractionOption {
  id: string;
  label: string;
  description?: string;
  /** `allow_once`, `allow_always`, `reject_once`, `reject_always`; other values are passed on as they came. */
  kind?: string;
  /** A reject may carry a note for the model. */
  allowsFeedback?: boolean;
}

/** What an agent put to a person: a permission ("Use Write?") or a question, in one shape for every wrapper. */
export interface AgentInteraction {
  /** The wrapper's id for it; the answer must name it. */
  id: string;
  /** `permission`, `confirm`, `question`, or a kind this version does not know. */
  kind: 'permission' | 'confirm' | 'question' | (string & {});
  title?: string;
  text?: string;
  /** What the agent wants to run, when the prompt is about a tool call. */
  tool?: { name: string; input?: unknown };
  /** `low`, `medium` or `high`. */
  risk?: string;
  options: AgentInteractionOption[];
  questions?: {
    id: string;
    header?: string;
    prompt: string;
    options: { id: string; label: string; description?: string }[];
    multi?: boolean;
    allowFreeform?: boolean;
    /** The answer must never be logged or stored in clear. */
    secret?: boolean;
  }[];
  /** ISO time after which the wrapper treats the prompt as unanswered. */
  expiresAt?: string;
}

/** A person's answer to an `AgentInteraction`, sent on the task that is waiting. Give one of the answer fields. */
export interface InteractionAnswer {
  taskId: string;
  contextId?: string;
  interactionId: string;
  /** A permission's choice. */
  optionId?: string;
  /** Answers of a question, by question id. */
  answers?: Record<string, { optionIds?: string[]; text?: string; freeText?: string }>;
  values?: Record<string, unknown>;
  declined?: boolean;
  /** With `optionId` or `declined`: a note for the model. */
  text?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Normalised events from an agent turn (A2A task state plus the wrapper's sideband). */
export type GatewayEvent =
  | {
      kind: 'state';
      state: TaskState;
      taskId: string;
      contextId?: string;
      text?: string;
      /** Set when `input_required` is a structured permission request rather than a question (wrapper task W3). */
      request?: { type: 'access'; path: string; mode?: 'read' | 'write' };
      /** Set when `input_required` is the wrapper's structured prompt (a permission or a question) a person can answer. */
      interaction?: AgentInteraction;
      /** On `failed`: the agent's own reason code (`auth`, `backend`, `rate_limit`, ...), when it gave one. */
      code?: string;
      /** On `failed`: whether the agent says the same request may succeed if sent again. Absent when it did not say. */
      retryable?: boolean;
    }
  | {
      kind: 'sideband';
      type: 'tool_call' | 'tool_result' | 'thinking' | 'status' | 'message';
      text?: string;
      toolName?: string;
      isError?: boolean;
      durationMs?: number;
      raw?: unknown;
    }
  | { kind: 'artifact'; name: string; mediaType: string; bytes?: Uint8Array; data?: unknown }
  | {
      kind: 'usage';
      usage: Usage[];
      cost: Spend;
      /** Set when the agent reported its session's cost so far (USD) instead of this task's: see `UsageReport.session`. */
      session?: { series: string; total: number };
    };

/** One thing that passed between Krama and an agent over A2A, as the gateway saw it. */
export interface GatewayTapEvent {
  /** `out`: Krama to the agent. `in`: the agent to Krama. */
  direction: 'out' | 'in';
  kind: 'request' | 'frame' | 'error' | 'cancel';
  agent: AgentRef;
  correlation?: SendMessage['correlation'];
  /** The A2A message id of the call. Everything that belongs to one call shares it. */
  callId: string;
  /** Position within the call, from 0. */
  index: number;
  /** The protocol payload as plain JSON: the request, one stream frame, or what went wrong. */
  body: unknown;
}

/** Called for every request and frame, synchronously and without waiting; it must not throw or slow the stream. */
export type GatewayTap = (e: GatewayTapEvent) => void;

/**
 * An error from a gateway that says whether the request had left before it failed. `false`: nothing reached the agent, so
 * sending again is safe. Anything else (or an error without it) is treated as possibly delivered.
 */
export interface DispatchAware {
  dispatched?: boolean;
}

export interface SendMessage {
  text: string;
  /** The A2A `messageId` to use. Fixed by the caller so a repeat of the same send is recognisable to the agent. */
  messageId?: string;
  /** Reuse an existing conversation. */
  contextId?: string;
  /** Overrides the default delegation timeout (long media jobs). */
  timeoutMs?: number;
  /** How long the agent may be silent before the call is abandoned. A runner that is away is silent, so this outlasts its grace period. */
  inactivityMs?: number;
  signal?: AbortSignal;
  /**
   * Who this call is for. Sent with the request so an agent can stamp it on its events and pass it on to the agents it
   * calls; an agent that does not read it is unaffected.
   */
  correlation?: {
    runId: string;
    /** The organisation of the run. Not sent to the agent; it tells the gateway tap whose transcript the call belongs to. */
    orgId?: string;
    phaseId?: string;
    stepId?: string;
    traceId?: string;
    parentAgentId?: string;
  };
}

export interface SpawnSpec {
  definition: AgentDefinition;
  /** Reuse an id (restart); generated when omitted. */
  instanceId?: string;
  /** Start on this port when it is free: the address agents that call this one were configured with. */
  preferredPort?: number;
  /** The organisation the agent works for. Default: the one the runtime was made for. */
  orgId?: OrgId;
  assignment?: Agent['assignment'];
  /**
   * The agent's id in the run's graph (`orchestrator` for a run without one), which the run's placement is recorded under.
   * Absent: placement has nothing to say about it.
   */
  placementKey?: string;
  /** `isolated`: a private directory for this agent. `shared`: one directory shared by `key` (usually a run id). */
  workspace: { mode: 'isolated' | 'shared'; key: string };
  /**
   * Persona text, placed in the provider's own system-prompt key. When `baseConfig` is set the agent already has a
   * prompt of its own, so this text is appended to it instead.
   */
  systemPrompt?: string;
  /**
   * Start from the agent's own wrapper config, kept verbatim (PACK-FORMAT section 3), instead of building one from the
   * definition. `json` is an embedded config; `dir` is a directory holding `config.json`, and the derived file is written
   * next to it so relative paths keep working. The provider key in the config decides the backend. `root` is the folder of
   * the source `json` came from: the files `json` names are sent to an agent on another machine only from inside it.
   */
  baseConfig?: { json: Record<string, unknown>; root?: string } | { dir: string };
  /** Deep-merged over the config just before launch: live sub-agents, events, anything Krama sets for this run. */
  overrides?: Record<string, unknown>;
  allowedTools?: string[];
  /** MCP servers for this agent, in the wrapper's `mcp` config format. */
  mcp?: Record<string, unknown>;
  /** Extra environment for this process (e.g. a scoped MCP token). Never logged. */
  env?: Record<string, string>;
}

export type AgentFilter = {
  orgId?: OrgId;
  status?: Agent['status'][];
  role?: string;
  runId?: string;
};

/** Runs and supervises agent processes (A2A wrappers). The engine only sees this port. */
export interface AgentRuntime {
  spawn(spec: SpawnSpec): Promise<Agent>;
  /** Stops the process tree and releases its port and workspace lock. Idempotent. */
  stop(id: string): Promise<void>;
  restart(id: string): Promise<Agent>;
  get(id: string): Agent | undefined;
  list(filter?: AgentFilter): Agent[];
  /** Marks an instance as working for a run phase (or idle again). */
  assign(id: string, assignment: Agent['assignment'] | undefined): void;
  /** Address the gateway should talk to. */
  ref(id: string): AgentRef | undefined;
  /** Stops everything. Call on server shutdown. */
  shutdown(): Promise<void>;
}

// ---- Workspaces ------------------------------------------------------------

/** One workspace of a run, as the machine that holds it describes it. */
export interface WorkspaceInfo {
  /** `shared`, or the name of an agent's private directory. */
  id: string;
  mode: 'isolated' | 'shared';
  /** The agents that work in it. */
  agents: string[];
}

export interface WorkspaceEntry {
  name: string;
  /** Relative to the workspace root, with forward slashes. */
  path: string;
  type: 'file' | 'dir';
  size?: number;
}

export interface WorkspaceGitStatus {
  branch?: string;
  files: { path: string; status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' }[];
}

/** A piece of a file. */
export interface WorkspaceFileRange {
  /** The whole file's size, in bytes. */
  size: number;
  offset: number;
  bytes: Uint8Array;
  /** This piece reaches the end of the file. */
  eof: boolean;
  /** When the file last changed (ISO 8601), if the machine says. */
  modifiedAt?: string;
}

/** Why a workspace call failed. `unavailable`: the machine that holds the workspace cannot be reached now. */
export type WorkspaceErrorCode =
  'not_found' | 'invalid' | 'forbidden' | 'too_large' | 'unavailable';

export class WorkspaceError extends Error {
  override name = 'WorkspaceError';
  constructor(
    readonly code: WorkspaceErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Looks into the workspaces of a run: the directories its agents work in, wherever they run (ADR-0035). The control
 * plane never reads an agent's disk itself; the machine that holds the workspace answers, and refuses any path that
 * leaves it. Paths are relative to the workspace, with forward slashes. Failures are `WorkspaceError`s.
 */
export interface WorkspaceBrowser {
  /** The workspaces of a run: the shared one, and one private directory per agent that had its own. */
  list(runId: string): Promise<WorkspaceInfo[]>;
  /** The entries of one directory (the root when `path` is empty), folders first. `truncated`: there are more. */
  tree(
    runId: string,
    workspaceId: string,
    path?: string,
  ): Promise<{ entries: WorkspaceEntry[]; truncated: boolean }>;
  /** A piece of a file: at most `maxBytes` from `offset` (the machine may return fewer). */
  read(
    runId: string,
    workspaceId: string,
    path: string,
    range?: { offset?: number; maxBytes?: number },
  ): Promise<WorkspaceFileRange>;
  /** Empty when the workspace is not a repository of its own. */
  gitStatus(runId: string, workspaceId: string): Promise<WorkspaceGitStatus>;
  /** Changes against `base` (default `HEAD`); empty when there is nothing to compare. `truncated`: it was cut short. */
  diff(
    runId: string,
    workspaceId: string,
    base?: string,
  ): Promise<{ base: string; diff: string; truncated: boolean }>;
}

/** Read access to registered backends (A2A wrappers). Adding a provider adds a descriptor; the engine never changes. */
export interface BackendCatalog {
  list(): BackendDescriptor[];
  get(id: string): BackendDescriptor | undefined;
}

/**
 * What a pack's agent graph will really run, worked out before a run is accepted (#35): the backend and model its
 * orchestrator starts with, and every backend any agent Krama starts will use. `undefined` for a pack with no graph.
 * Throws a `DomainError` when the graph cannot be resolved.
 */
export interface GraphResolver {
  resolve(
    pack: Pack,
    /** The organisation the run is for, whose agent definitions the graph is resolved against. */
    orgId?: OrgId,
  ): { root: { backend: string; model?: string }; backends: string[] } | undefined;
}

/**
 * Decides where each agent of a run will run (ADR-0035). The server implements it: it knows the graph's agents, the runners
 * and the organisation's policy, and the pure `decidePlacement` does the deciding. A run is refused when it says so.
 */
export interface PlacementPlanner {
  plan(i: {
    orgId: OrgId;
    pack: Pack;
    /** The run's own wishes (`CreateRun.placement`). The pack's and the server's are added by the planner. */
    request?: PlacementRequest | undefined;
    orchestrator: Run['orchestrator'];
    /** Who the run is for; their own runners are theirs to use. */
    caller: ActorRef;
    runId?: string | undefined;
  }): Promise<{ request: PlacementRequest; outcome: PlacementOutcome }>;
}

/** What an agent reports about one task when asked (`GetTask`, `ListTasks`): its state now and its finished artifacts. */
export interface TaskSnapshot {
  taskId: string;
  contextId?: string;
  state: TaskState;
  /** The status message, when the agent gave one. */
  text?: string;
  artifacts: Extract<GatewayEvent, { kind: 'artifact' }>[];
}

export interface TaskListQuery {
  contextId?: string;
  state?: TaskState;
  pageSize?: number;
  pageToken?: string;
}

export interface AgentGateway {
  send(agent: AgentRef, message: SendMessage): AsyncIterable<GatewayEvent>;
  cancel(agent: AgentRef, taskId: string): Promise<void>;
  /** Asks the agent for a task's current state. `undefined` when the agent does not know the task. Never resends anything. */
  getTask(agent: AgentRef, taskId: string): Promise<TaskSnapshot | undefined>;
  listTasks(
    agent: AgentRef,
    query?: TaskListQuery,
  ): Promise<{ tasks: TaskSnapshot[]; nextPageToken?: string }>;
  /**
   * Follows a task that is already running (`SubscribeToTask`): the first event is its state now, then what follows. It
   * observes and never sends a message, so reconnecting after a dropped stream cannot start the work twice. A task that is
   * already finished yields its final state and ends; an unknown task throws.
   */
  subscribe(
    agent: AgentRef,
    taskId: string,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): AsyncIterable<GatewayEvent>;
  /**
   * Answers an `AgentInteraction` on the waiting task and yields the continued task's events like `send`. Optional: a
   * gateway without it leaves an `input_required` step as it always was.
   */
  reply?(agent: AgentRef, answer: InteractionAnswer): AsyncIterable<GatewayEvent>;
}

// ---- Runners ---------------------------------------------------------------

/** What the control plane knows of one runner's connection (ADR-0035). */
export interface RunnerStatus {
  runnerId: string;
  orgId: string;
  kind?: 'inprocess' | 'client' | 'hosted';
  state: RunnerState;
  /** Epoch milliseconds: when it entered this state. */
  since: number;
  /** Epoch milliseconds: the last time the control plane heard from it. */
  lastSeen: number;
  /** Whether it accepts unattended runs (which earns it the longer grace period). */
  unattended: boolean;
  /** How long a run waits for it once it is away. */
  graceMs: number;
  /** While `disconnected`: when that waiting ends (epoch milliseconds). */
  graceEndsAt?: number;
  /** Its link session, when the hub knows: `active`, `resumable` (dropped, kept for a resume) or `ended`. */
  session?: 'active' | 'resumable' | 'ended';
}

/**
 * How the engine sees runners coming and going. The hub feeds it; the engine only reads. A runner being away is a normal
 * state: steps wait for it (`waiting_on_runner`) and recover when it is back, and only after the grace period do they
 * become `uncertain` and the run pause.
 */
export interface RunnerWatch {
  get(runnerId: string): RunnerStatus | undefined;
  /** Told whenever any runner's state changes (including `reset`). Returns how to stop. */
  subscribe(
    listener: (status: RunnerStatus, previous: RunnerState | undefined) => void,
  ): () => void;
  /** Milliseconds since the epoch, on the clock grace periods are measured by. */
  now(): number;
  /** Runs `fn` after `ms` on that clock. Returns how to cancel. */
  after(ms: number, fn: () => void): () => void;
  /** Whether the runner's lease on a run is `held`, has `lapsed` or was `released`; `undefined` when not known. */
  leaseOf?(runnerId: string, runId: string): 'held' | 'lapsed' | 'released' | undefined;
  /** A run of some organisation ended: no runner holds it any more (its next lease renewal is told so). */
  runEnded?(runId: string): void;
  /** What the organisation allows when a run waits too long for a runner. */
  policy(orgId: string): import('../domain/runner-presence.js').RunnerGracePolicy;
}

/** Notified whenever a decision settles, including rejections, so a waiting executor never hangs. */
export interface RunExecutor {
  onDecisionResolved(signal: {
    runId: string;
    /** The organisation the decision (and its run) belongs to. */
    orgId: OrgId;
    decisionId: string;
    effect: string;
    optionId: string;
    input?: string;
  }): Promise<void>;
  /**
   * Whether the run's orchestrator is in a turn, or about to start one. A run is hibernated only when this is false. An
   * executor that starts turns answers; one that does not leaves it out.
   */
  turnInFlight?(runId: string): boolean;
  /** The orchestrator's agent and the A2A context of its conversation, so a hibernated run can carry them over. */
  conversation?(runId: string): { agentId?: string; contextId?: string } | undefined;
}

// ---- Catalog and sources ---------------------------------------------------

export interface PackRepository {
  /** With a `sha`, that pinned version (a run keeps the one it started with); without, the current one. */
  get(id: string, sha?: string): Promise<Pack | undefined>;
  list(): Promise<Pack[]>;
}

export interface WorkItemSource {
  readonly id: string;
  get(ref: string): Promise<WorkItem | undefined>;
  search(query: string): Promise<WorkItem[]>;
}

export interface MemoryQuery extends ListOptions {
  scope?: MemoryRecord['scope'];
  status?: MemoryRecord['status'][];
  tag?: string;
  q?: string;
}

export interface MemoryStore {
  get(id: string): Promise<Versioned<MemoryRecord> | undefined>;
  put(record: MemoryRecord, expectedVersion?: number): Promise<Versioned<MemoryRecord>>;
  search(query: MemoryQuery): Promise<Page<Versioned<MemoryRecord>>>;
}

/**
 * Everything the application layer needs, for **one organisation**: every port that holds tenant data is that
 * organisation's view (see `TenantPorts` and `portsForOrg`). Adapters implement the ports; `apps/server` wires them.
 */
export interface Ports {
  /** The organisation every tenant-data port here is scoped to. */
  orgId: OrgId;
  store: Store;
  events: EventLog;
  artifacts: ArtifactStore;
  packs: PackRepository;
  clock: Clock;
  ids: IdGenerator;
  notifier: Notifier;
  secrets: SecretResolver;
  memory?: MemoryStore;
  /** The hash-chained audit record (M2.5); becomes required when capture is wired (M3.5). */
  ledger?: AuditLedger;
  auditBlobs?: AuditBlobs;
  /** Records the run transcript before it is shown (M3.5). Absent in tests that do not need it. */
  transcript?: Transcript;
  gateway?: AgentGateway;
  executor?: RunExecutor;
  workItems?: readonly WorkItemSource[];
  backends?: BackendCatalog;
  /** Resolves what a graph pack will run; set once the agent directory exists. */
  graphs?: GraphResolver;
  /** Decides where agents run. Absent: nothing is decided, and the runtime places each agent by its own default. */
  placement?: PlacementPlanner;
  /**
   * The sandbox setting an organisation has for a pack, read once when a run of it is created and recorded on the run.
   * Absent: runs record none, and their agents are sandboxed.
   */
  packSandbox?: (orgId: OrgId, pack: Pack) => Promise<PackSandboxSetting>;
  agents?: AgentRuntime;
  /** Where the runners are: connected, away or reset. Absent when agents never run under a runner. */
  runners?: RunnerWatch;
  /** How the workspaces of a run are looked into: answered by the machine that holds them. */
  workspaces?: WorkspaceBrowser;
  /**
   * Whether a run of this pack may be started in a hosted sandbox instead of a person's machine (a schedule's offline
   * fallback): the organisation must allow hosted runs, and every agent's credentials must allow them (never a
   * subscription login). Absent: hosted runs are not available, so a fallback is never taken.
   */
  hostedFallback?: (
    pack: Pack,
    orgId: OrgId,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** The sandboxes of runs, for hibernating the ones that wait (ADR-0035). Absent: runs are never hibernated. */
  sandboxes?: RunSandboxes;
  /** Fire times of time triggers. Required by the schedule service for cron, interval and once schedules. */
  fireTimes?: FireTimes;
}

/** The ports that hold tenant data. In `TenantPorts` each is a root that only hands out one organisation's view. */
export type TenantDataPort =
  | 'store'
  | 'events'
  | 'artifacts'
  | 'packs'
  | 'memory'
  | 'ledger'
  | 'auditBlobs'
  | 'transcript'
  | 'sandboxes';

/**
 * The ports at the top of a deployment: every port that holds tenant data is a root (`OrgScoped`) with no data methods of
 * its own; the rest (clock, ids, agents, gateway, ...) hold no tenant data and are shared. `portsForOrg` gives one
 * organisation's `Ports`.
 */
export interface TenantPorts extends Omit<Ports, 'orgId' | TenantDataPort> {
  store: TenantStore;
  events: OrgScoped<EventLog>;
  artifacts: OrgScoped<ArtifactStore>;
  packs: OrgScoped<PackRepository>;
  memory?: OrgScoped<MemoryStore>;
  ledger?: OrgScoped<AuditLedger>;
  auditBlobs?: OrgScoped<AuditBlobs>;
  transcript?: OrgScoped<Transcript>;
  /** Each organisation's sandboxes and what was saved of its hibernated runs. */
  sandboxes?: OrgScoped<RunSandboxes>;
}

export * from './provisioner.js';
export * from './hibernation.js';
