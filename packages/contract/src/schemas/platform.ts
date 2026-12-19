import { z } from 'zod';
import { actorRef, id, iso, jsonSchema, links, money, problem, spend } from './common.js';
import { memoryScopeType, viewerId, trust } from './catalog.js';
import { runStatus, runTarget } from './work.js';
import { orgId, orgMembership, orgRole } from './organization.js';

// ---- Memory ----------------------------------------------------------------

export const memoryRecord = z.object({
  id: id('mem'),
  scope: z.object({ type: memoryScopeType, id: z.string() }),
  type: z.enum(['episodic', 'semantic', 'procedural']),
  kind: z.string().optional(),
  content: z.string(),
  tags: z.array(z.string()),
  status: z.enum(['active', 'proposed', 'rejected', 'expired', 'superseded']),
  trust: z.enum(['trusted', 'untrusted']),
  confidence: z.object({ initial: z.number(), current: z.number() }),
  provenance: z.object({
    method: z.enum(['agent_inference', 'human', 'import', 'consolidation']),
    runId: id('run').optional(),
    phaseId: z.string().optional(),
    agent: z.string().optional(),
    evidence: z.array(z.object({ type: z.string(), ref: z.string() })).optional(),
  }),
  contentHash: z.string(),
  version: z.number(),
  access: z.object({ read: z.array(z.string()), write: z.array(z.string()) }),
  createdAt: iso,
  updatedAt: iso,
  expiresAt: iso.optional(),
  usage: z.object({ reads: z.number(), lastReadAt: iso.optional() }).optional(),
  links,
});
export type MemoryRecord = z.infer<typeof memoryRecord>;

export const memoryScope = z.object({
  type: memoryScopeType,
  id: z.string(),
  label: z.string(),
  acl: z.array(
    z.object({
      principal: z.string(),
      access: z.enum(['none', 'read', 'propose', 'write', 'admin']),
    }),
  ),
  stats: z.object({ records: z.number(), proposed: z.number(), untrusted: z.number() }),
  sync: z
    .object({
      git: z.object({ url: z.string(), branch: z.string(), lastSyncAt: iso.optional() }).optional(),
    })
    .optional(),
});

// ---- Projects --------------------------------------------------------------

export const project = z.object({
  id: id('proj'),
  name: z.string(),
  description: z.string().optional(),
  defaultPackId: id('pack').optional(),
  workItemSource: z.string().optional(),
  memoryScope: z.object({ type: z.literal('project'), id: z.string() }).optional(),
  budget: z.object({ max: money, spent: spend }).optional(),
  members: z.array(actorRef).optional(),
  createdAt: iso,
  links,
});
export type Project = z.infer<typeof project>;
export const createProject = z.object({
  name: z.string(),
  description: z.string().optional(),
  defaultPackId: id('pack').optional(),
  workItemSource: z.string().optional(),
  budget: z.object({ max: z.number() }).optional(),
});

// ---- Automation ------------------------------------------------------------

/** What `POST /triggers/webhooks/{token}` answers. */
export const webhookReceipt = z.object({
  /** `started`, `duplicate` (this delivery or its run already existed), `skipped`, `ignored` or `failed`. */
  outcome: z.enum(['started', 'duplicate', 'skipped', 'waiting', 'ignored', 'failed']),
  runId: id('run').optional(),
  /** Why nothing started: `overlap`, ... (with `skipped`). */
  reason: z.string().optional(),
  /** The schedule's status (with `ignored`). */
  status: z.string().optional(),
  /** Why the run could not be made (with `failed`). */
  error: z.string().optional(),
});
export type WebhookReceipt = z.infer<typeof webhookReceipt>;

/** What a schedule does when its fire time comes and the machine it targets cannot take the run (ADR-0035, OD6). */
export const scheduleOffline = z.object({
  /**
   * `wait`: keep the fire until the machine is back, up to `waitMinutes` after the fire time, then skip it. `skip`: record
   * a skipped fire and wait for the next time. `hosted`: start the run in a hosted sandbox instead, only if the
   * organisation allows hosted runs and the agents' credentials allow it (never a subscription login).
   */
  policy: z.enum(['wait', 'skip', 'hosted']),
  /** How long `wait` waits, in minutes after the fire time. Default 240 (four hours); at most a week. */
  waitMinutes: z.int().min(1).max(10080).optional(),
});
export type ScheduleOffline = z.infer<typeof scheduleOffline>;

/** The wait of a `wait` policy that names no time. */
export const DEFAULT_OFFLINE_WAIT_MINUTES = 240;

/** A fire that is held until its machine is back. Shown on the schedule; it is one fire, not a run. */
export const scheduleWaiting = z.object({
  /** The fire time the held run is for. */
  fireAt: iso,
  /** Since when it has been held. */
  since: iso,
  /** When it gives up and is skipped. */
  until: iso,
  /** Why: the machine is `offline`, or connected but `not_accepting` unattended runs. */
  reason: z.enum(['offline', 'not_accepting', 'unknown_runner']),
  /** The sentence a person reads. */
  message: z.string(),
});
export type ScheduleWaiting = z.infer<typeof scheduleWaiting>;

export const schedule = z.object({
  id: id('sch'),
  name: z.string(),
  description: z.string().optional(),
  pack: z.object({ id: id('pack'), pin: z.enum(['latest', 'sha']), sha: z.string().optional() }),
  projectId: id('proj').optional(),
  trigger: z.discriminatedUnion('type', [
    z.object({ type: z.literal('cron'), expression: z.string(), timezone: z.string() }),
    z.object({ type: z.literal('interval'), everySeconds: z.number() }),
    z.object({ type: z.literal('once'), at: iso }),
    z.object({
      type: z.literal('webhook'),
      url: z.string(),
      secretRef: z.string(),
      filter: z.string().optional(),
    }),
    z.object({
      type: z.literal('event'),
      source: z.string(),
      filter: z.record(z.string(), z.unknown()),
    }),
  ]),
  input: z.record(z.string(), z.unknown()),
  /** Where its runs go. Absent: the organisation's default placement, as for any run. */
  target: runTarget.optional(),
  /** What happens when the target cannot take a run at fire time. Absent: `wait` for four hours. */
  offline: scheduleOffline.optional(),
  policies: z.object({
    overlap: z.enum(['skip', 'queue', 'cancel_previous', 'allow']),
    /** `catch_up`: fires once for everything missed while the server was down, not once per missed time. */
    missedFire: z.enum(['catch_up', 'drop']),
    maxConcurrent: z.number(),
    decisionTimeout: z
      .object({ after: z.string(), action: z.enum(['expire', 'escalate']) })
      .optional(),
  }),
  budget: z.object({
    perRun: money,
    perPeriod: z.object({ amount: money, period: z.enum(['day', 'week', 'month']) }).optional(),
  }),
  /** `proposed`: created by an agent and waiting for a person to confirm it (a Decision); it does not fire. */
  status: z.enum(['proposed', 'active', 'paused', 'error', 'budget_exhausted']),
  nextFireAt: iso.optional(),
  /** Set while a fire is held for its machine. */
  waiting: scheduleWaiting.optional(),
  lastRun: z.object({ runId: id('run'), status: runStatus, at: iso }).optional(),
  owner: actorRef.optional(),
  createdAt: iso.optional(),
  /**
   * The version of this schedule, the same number the `ETag` carries (`"v3"` is version 3). A change goes with
   * `If-Match: "v3"`, so one made on an older copy is refused (412) and not written over a newer one.
   */
  version: z.int().min(0).optional(),
  links,
});
export type Schedule = z.infer<typeof schedule>;

// ---- Governance ------------------------------------------------------------

export const operation = z.object({
  id: id('op'),
  type: z.string().optional(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'canceled']),
  progress: z.number().optional(),
  message: z.string().optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: problem.optional(),
  startedAt: iso.optional(),
  endedAt: iso.optional(),
  links,
});
export type Operation = z.infer<typeof operation>;

export const auditEntry = z.object({
  id: z.string(),
  at: iso,
  actor: actorRef,
  action: z.string(),
  subject: z.object({ type: z.string(), id: z.string() }),
  detail: z.record(z.string(), z.unknown()).optional(),
  ip: z.string().optional(),
  /** Position and hash on the control chain, to compare with an export or a seal. Absent on entries that predate it. */
  seq: z.number().int().optional(),
  hash: z.string().optional(),
});
export type AuditEntry = z.infer<typeof auditEntry>;

export const source = z.object({
  id: id('src'),
  type: z.literal('git'),
  url: z.string(),
  trust,
  authRef: z.string().optional(),
  signing: z.object({ required: z.boolean(), keys: z.array(z.string()) }).optional(),
  addedBy: actorRef,
  packs: z.number(),
});

export const usageReportRow = z.object({
  key: z.string(),
  label: z.string(),
  cost: spend,
  usage: z.array(z.object({ unit: z.string(), quantity: z.number() })),
});
export const usageReport = z.object({ groupBy: z.string(), rows: z.array(usageReportRow) });

export const budget = z.object({
  scopeType: z.enum(['org', 'project', 'pack', 'schedule']),
  scopeId: z.string(),
  max: money,
  spent: spend,
  period: z.enum(['run', 'day', 'week', 'month']).optional(),
});

export const grantedPermission = z.object({
  id: z.string(),
  holder: z.object({ type: z.enum(['pack', 'skill', 'agent']), id: z.string() }),
  request: z.object({
    kind: z.string(),
    subject: z.string(),
    risk: z.enum(['low', 'medium', 'high']),
  }),
  grantedAt: iso,
});

// ---- Identity / capabilities -----------------------------------------------

export const me = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().optional(),
  /** The organisation this caller acts in; `roles` are the roles held there. */
  orgId,
  roles: z.array(orgRole),
  permissions: z.array(z.string()),
  /** Every organisation the caller belongs to, with the roles held in each. */
  organizations: z.array(orgMembership),
  preferences: z.record(z.string(), z.unknown()),
});
export type Me = z.infer<typeof me>;

export const health = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  version: z.string(),
  components: z.record(
    z.string(),
    z.object({ status: z.enum(['ok', 'degraded', 'down']), detail: z.string().optional() }),
  ),
});

export const capabilities = z.object({
  apiVersion: z.literal('v1'),
  engineVersion: z.string(),
  a2a: z.object({ versions: z.array(z.string()) }),
  features: z.object({
    runs: z.literal(true),
    decisions: z.literal(true),
    packs: z.boolean(),
    packInstallFromGit: z.boolean(),
    skills: z.boolean(),
    memory: z.object({
      enabled: z.boolean(),
      scopes: z.array(memoryScopeType),
      export: z.array(z.literal('pam')),
      gitSync: z.boolean(),
    }),
    schedules: z.object({
      enabled: z.boolean(),
      triggers: z.array(z.enum(['cron', 'interval', 'once', 'webhook', 'event'])),
    }),
    packTests: z.boolean(),
    builder: z.boolean(),
    typedArtifacts: z.boolean(),
    /** Files a person attaches to a run. Absent on a server that predates attachments. */
    attachments: z
      .object({
        enabled: z.boolean(),
        /** Largest single file, in bytes. */
        maxBytes: z.number(),
        maxPerRun: z.number(),
        /** Largest total of one run's attachments, in bytes. */
        maxTotalBytes: z.number(),
        /** How agents get the files: copied into the workspace, fetched by reference, or both. */
        delivery: z.enum(['workspace', 'reference', 'both']),
      })
      .optional(),
    /** Where agents may run (ADR-0035). Absent on a server that decides nothing per agent. */
    placement: z.object({ hosted: z.boolean() }).optional(),
    eventReplay: z.boolean(),
    multiProject: z.boolean(),
    auth: z.object({
      mode: z.enum(['token', 'oidc']),
      roles: z.array(z.string()),
      /** Whether people can sign in with an identity provider here (`GET /auth/sign-in`), besides the token. */
      signIn: z.boolean().optional(),
    }),
  }),
  workItemSources: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      searchable: z.boolean(),
      connected: z.boolean(),
    }),
  ),
  backends: z.array(
    z.object({
      wrapper: z.string(),
      label: z.string(),
      models: z.array(z.string()),
      canOrchestrate: z.boolean(),
    }),
  ),
  viewers: z.array(viewerId),
  limits: z.object({
    maxUploadBytes: z.number(),
    maxRunsConcurrent: z.number(),
    agentCapacity: z.object({ used: z.number(), max: z.number() }),
  }),
  deprecations: z.array(z.object({ path: z.string(), sunset: iso, replacement: z.string() })),
});
export type Capabilities = z.infer<typeof capabilities>;

// ---- Events ----------------------------------------------------------------

export const EVENT_TYPES = [
  'run.created',
  'run.planned',
  'run.updated',
  'run.completed',
  'run.failed',
  'run.stopped',
  'run.waiting',
  'run.woken',
  'run.hibernating',
  'run.hibernated',
  'run.restoring',
  'run.restored',
  'phase.started',
  'phase.completed',
  'phase.skipped',
  'phase.failed',
  'phase.looped',
  'phase.outcome',
  'step.started',
  'step.progress',
  'step.completed',
  'step.failed',
  'step.waiting_on_runner',
  'step.runner_back',
  'run.paused_runner_away',
  'run.unattended_outcome',
  'run.approval_needed_unattended',
  'runner.connected',
  'runner.disconnected',
  'runner.reset',
  'decision.requested',
  'decision.resolved',
  'decision.expired',
  'decision.reassigned',
  'decision.deferred',
  'artifact.created',
  'artifact.updated',
  'artifact.status_changed',
  'cost.updated',
  'budget.threshold',
  'budget.exceeded',
  'activity.tool_call',
  'activity.tool_result',
  'activity.status',
  'activity.message',
  'agent.spawned',
  'agent.idle',
  'agent.busy',
  'agent.unhealthy',
  'agent.restarted',
  'agent.stopped',
  'memory.proposed',
  'memory.accepted',
  'memory.rejected',
  'memory.expired',
  'memory.consolidated',
  'schedule.fired',
  'schedule.skipped',
  'schedule.waiting',
  'schedule.hosted_fallback',
  'schedule.failed',
  'schedule.paused',
  'schedule.budget_exhausted',
  'pack.previewed',
  'pack.installed',
  'pack.updated',
  'pack.rolled_back',
  'pack.disabled',
  'test.run.started',
  'test.run.progress',
  'test.run.finished',
  'operation.progress',
  'operation.succeeded',
  'operation.failed',
  'audit.recorded',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const eventEnvelope = z.object({
  id: z.string(),
  type: z.string(), // open set: unknown types are preserved by consumers, never dropped
  at: iso,
  schema: z.literal(1),
  runId: id('run').optional(),
  subject: z.object({ type: z.string(), id: z.string() }),
  actor: actorRef.optional(),
  data: z.unknown(),
});
export type EventEnvelope = z.infer<typeof eventEnvelope>;

export const eventTicket = z.object({ ticket: z.string(), expiresAt: iso });

// Re-exported for the route table
export { jsonSchema };
export type MemoryScope = z.infer<typeof memoryScope>;
