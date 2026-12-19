import { z } from 'zod';
import { placementRequest, runPlacement } from './placement.js';
import { actorRef, id, iso, links, money, packRef, spend, usage } from './common.js';

export const finding = z.object({
  severity: z.enum(['info', 'minor', 'major', 'blocker']),
  title: z.string(),
  detail: z.string().optional(),
  ref: z.string().optional(),
});
export type Finding = z.infer<typeof finding>;

/**
 * Where a runner stands as the control plane sees it (ADR-0035). `connected`: its link is up. `disconnected`: the link
 * dropped (sleep, a network change, a restart); its agents may still be working and the link resumes where it stopped.
 * `reset`: it is back on a new session, so what was in flight on the old one is unknown and must be read from the agents.
 */
export const runnerState = z.enum(['connected', 'disconnected', 'reset']);
export type RunnerState = z.infer<typeof runnerState>;

/**
 * Where a run, or the runs of a schedule, are asked to go (the smallest form of placement; ADR-0035). `runner`: that
 * machine, which must be connected and, for a run nobody watches, accept unattended runs. `hosted`: a sandbox the
 * service makes, for agents whose credentials allow it. Absent: the organisation's default placement.
 */
export const runTarget = z.discriminatedUnion('type', [
  z.object({ type: z.literal('runner'), runnerId: z.string().min(1).max(128) }),
  z.object({ type: z.literal('hosted') }),
]);
export type RunTarget = z.infer<typeof runTarget>;

/**
 * What a run knows of the runner its agents are on. It is set when the runner goes away and kept up to date until the run
 * is back to normal. End users get a sentence from `state` and `pause`; admins get every field.
 */
export const runRunner = z.object({
  id: z.string(),
  /** `client`: a person's own machine. `hosted`: a sandbox the service made. `inprocess`: the server's own runner. */
  kind: z.enum(['inprocess', 'client', 'hosted']).optional(),
  state: runnerState,
  /** When it entered this state. */
  since: iso,
  /** The last time the control plane heard from it. */
  lastSeen: iso.optional(),
  /** Its link session: `active` (connected), `resumable` (dropped, kept for a resume) or `ended`. */
  session: z.enum(['active', 'resumable', 'ended']).optional(),
  /** Its lease on this run: `held`, `lapsed` (not renewed in time; the runner refuses new calls) or `released`. */
  lease: z.enum(['held', 'lapsed', 'released']).optional(),
  /** How long the run waits for it before it is paused, and (while it is away) when that is. */
  graceMs: z.number().int(),
  graceEndsAt: iso.optional(),
  /** Whether the grace period is the longer one a runner that takes unattended runs gets. */
  unattended: z.boolean().optional(),
  /** Set when the run was paused because the runner stayed away past the grace period. */
  pause: z
    .object({
      at: iso,
      /** What a person can do: `resume` once the runner is back, `move` its remaining work to another runner. */
      options: z.array(z.enum(['resume', 'move'])),
    })
    .optional(),
});
export type RunRunner = z.infer<typeof runRunner>;

/**
 * A run's agent is waiting for its owner to approve it on the machine it will run on (ADR-0035: consent is local and by
 * digest). End users get one sentence with the command to run there; admins get the digest, the source and what the agent
 * asks for. Everything here is what the runner said; it is shown to people and never acted on.
 */
export const runConsent = z.object({
  /** The runner's machine. */
  runnerId: z.string(),
  /** What the machine is called, for the sentence. */
  machine: z.string().optional(),
  /** The short code the person types there: `krama runner approve 7KQ-2PD`. */
  code: z.string(),
  /** The agent or pack waiting. */
  name: z.string(),
  kind: z.enum(['agent', 'pack']),
  digest: z.string(),
  source: z
    .object({
      type: z.enum(['git', 'pack', 'local']),
      url: z.string().optional(),
      ref: z.string().optional(),
      name: z.string().optional(),
    })
    .optional(),
  asks: z.object({
    backend: z.string(),
    model: z.string().optional(),
    mcpServers: z.array(z.string()),
    tools: z.array(z.string()),
    secrets: z.array(z.string()),
  }),
  since: iso,
});
export type RunConsent = z.infer<typeof runConsent>;

/**
 * A waiting run whose sandbox was released to save resources (ADR-0035). The run keeps its status (`awaiting_decision`,
 * `waiting`, ...): this says where its sandbox is. `hibernating`: its workspace and sessions are being saved.
 * `hibernated`: saved, and the sandbox is gone. `restoring`: a new sandbox is being filled from what was saved. Absent:
 * the run has (or needs no) sandbox. End users get one sentence from `state`; admins get every field.
 */
export const runHibernation = z.object({
  state: z.enum(['hibernating', 'hibernated', 'restoring']),
  /** When it entered this state. */
  since: iso,
  /** When the wait that led to it began. */
  waitingSince: iso,
  /** `resume`: every agent continues its own session. `restart`: at least one agent starts afresh and is told so. */
  mode: z.enum(['resume', 'restart']),
  /** The run's agents when it was hibernated, and what becomes of each one's conversation. */
  agents: z
    .array(
      z.object({
        id: z.string(),
        role: z.string(),
        backend: z.string(),
        /** `resume`: its session files were saved and its backend continues from them. `restart`: it starts afresh. */
        session: z.enum(['resume', 'restart']),
      }),
    )
    .default([]),
  /** What was saved. Absent until it is all in the organisation's storage. */
  snapshot: z
    .object({
      id: z.string(),
      takenAt: iso,
      /** Bytes in storage (compressed). */
      bytes: z.number().int(),
      files: z.number().int(),
      /** Where it is kept, as a key in the organisation's snapshot storage. */
      location: z.string(),
      /** Whether that storage encrypts at rest. */
      encrypted: z.boolean(),
      parts: z.array(
        z.object({
          id: z.string(),
          kind: z.enum(['workspace', 'session']),
          bytes: z.number().int(),
          files: z.number().int(),
          sha256: z.string(),
        }),
      ),
    })
    .optional(),
  /** The sandbox that was released: which runner it was and what made it. */
  sandbox: z.object({ runnerId: z.string(), provisioner: z.string() }).optional(),
  /** Times a restore was started. */
  attempts: z.number().int().optional(),
  /** Why the last attempt to restore did not finish, for a person. It is tried again. */
  error: z.string().optional(),
});
export type RunHibernation = z.infer<typeof runHibernation>;

export const runStatus = z.enum([
  /** Waiting for a free slot: the organisation is at its limit of open runs (ADR-0036). Starts on its own. */
  'queued',
  'planning',
  'running',
  'paused',
  'awaiting_decision',
  /** Asleep until a trigger wakes it (a time it set itself, or a person resuming it early). */
  'waiting',
  'blocked',
  'completed',
  'failed',
  'stopped',
  'interrupted',
]);
export type RunStatus = z.infer<typeof runStatus>;

export const workItem = z.object({
  source: z.string(),
  ref: z.string().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  status: z.string().optional(),
});
export type WorkItem = z.infer<typeof workItem>;

export const phaseStatus = z.enum([
  'pending',
  'active',
  'completed',
  'skipped',
  'failed',
  'looping',
  'awaiting_decision',
]);

export const phaseOutcome = z.object({
  status: z.enum(['success', 'failure', 'partial', 'blocked', 'skipped']),
  reason: z.string(),
  gating: z.enum(['continue', 'loop_back', 'skip_downstream', 'halt']),
  loopTarget: z.string().optional(),
  feedback: z.string().optional(),
  findings: z.array(finding).optional(),
});
export type PhaseOutcome = z.infer<typeof phaseOutcome>;

export const phase = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.string().optional(),
  description: z.string().optional(),
  agentRoles: z.array(z.string()),
  count: z.number().optional(),
  parallel: z.boolean().optional(),
  dependsOn: z.array(z.string()),
  status: phaseStatus,
  iteration: z.number(),
  outcome: phaseOutcome.optional(),
  startedAt: iso.optional(),
  endedAt: iso.optional(),
  cost: spend.optional(),
  stepIds: z.array(id('step')).optional(),
  artifactIds: z.array(id('art')).optional(),
});
export type Phase = z.infer<typeof phase>;

export const stepStatus = z.enum([
  'queued',
  'working',
  /** The agent's runner is away (its link dropped). Nothing failed: the step carries on when the runner is back. */
  'waiting_on_runner',
  'input_required',
  'completed',
  'failed',
  'canceled',
  'timed_out',
]);

export const step = z.object({
  id: id('step'),
  runId: id('run'),
  phaseId: z.string(),
  agent: z.object({ id: id('agt'), role: z.string(), backend: z.string() }),
  summary: z.string(),
  /** Idempotency key of the delegation; an identical completed step is returned instead of repeated. */
  key: z.string().optional(),
  status: stepStatus,
  a2a: z.object({
    taskId: z.string().optional(),
    contextId: z.string().optional(),
    resumed: z.boolean(),
    /** The A2A `messageId` of the message that started this step, fixed before it is sent. */
    messageId: z.string().optional(),
    /**
     * Whether the agent has the message. `pending`: recorded, not yet sent. `sent`: the agent answered. `uncertain`: the
     * request may have left and no answer came; it is never sent again automatically.
     */
    delivery: z.enum(['pending', 'sent', 'uncertain']).optional(),
  }),
  /** Set while `waiting_on_runner`: which runner is away and since when. */
  runner: z.object({ id: z.string(), since: iso }).optional(),
  startedAt: iso.optional(),
  endedAt: iso.optional(),
  cost: spend.optional(),
  usage: z.array(usage).optional(),
  async: z
    .object({
      jobId: z.string(),
      progress: z.number().optional(),
      etaSeconds: z.number().optional(),
    })
    .optional(),
});
export type Step = z.infer<typeof step>;

/**
 * Whether the agents of a pack are confined to their run's workspace by Krama. `auto`: yes on a person's machine or on
 * the server itself, no in a hosted sandbox made for one run (that already is the sandbox). `on`, `off`: everywhere,
 * except that a person's own machine runs agents unsandboxed only when its owner allows that there.
 */
export const packSandboxSetting = z.enum(['auto', 'on', 'off']);
export type PackSandboxSetting = z.infer<typeof packSandboxSetting>;

/** Whether a run's agents are sandboxed: the pack's setting as it was when the run was created, and what each got. */
export const runSandbox = z.object({
  setting: packSandboxSetting,
  /** How each agent was actually started, by its id in the run's placement, with the reason in plain words. */
  agents: z.record(z.string(), z.object({ enabled: z.boolean(), reason: z.string() })),
});
export type RunSandbox = z.infer<typeof runSandbox>;

/**
 * How the orchestrator reaches its workers. `native`: its own A2A sub-agent tools, configured by Krama from the roster.
 * `krama`: through Krama's `delegate_to_agent` tool, which relays over the agent gateway.
 */
export const delegationMode = z.enum(['krama', 'native']);
export type DelegationMode = z.infer<typeof delegationMode>;

export const run = z.object({
  id: id('run'),
  title: z.string(),
  input: z.object({
    text: z.string().optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    attachments: z.array(id('art')).optional(),
  }),
  pack: packRef,
  projectId: id('proj').optional(),
  workItem: workItem.optional(),
  status: runStatus,
  statusReason: z.string().optional(),
  /** The runner this run's agents are on, while it is away or the run was paused for it (ADR-0035). */
  runner: runRunner.optional(),
  /**
   * Where this run's agents were asked to go, when something other than the organisation's default placement chose
   * (a schedule that targets a person's own machine, or fell back to a hosted sandbox). Placement per agent builds on it.
   */
  target: runTarget.optional(),
  /** Set while an agent of this run waits for its owner to approve it on the runner's machine. */
  consent: runConsent.optional(),
  /** Where each agent of the run runs, and why (ADR-0035). Absent on runs created before placement was decided per agent. */
  placement: runPlacement.optional(),
  /** Whether this run's agents are sandboxed. Fixed when the run is created. Absent on older runs: sandboxed. */
  sandbox: runSandbox.optional(),
  /** Set while the run's sandbox is released, or on its way out or back (ADR-0035). */
  hibernation: runHibernation.optional(),
  /** Set while `waiting`: when the run wakes and the note its orchestrator left for itself. */
  wake: z.object({ at: iso, note: z.string().optional(), count: z.number().int() }).optional(),
  mode: z.enum(['autopilot', 'review']),
  orchestrator: z.object({
    agentId: id('agt').optional(),
    definitionId: z.string(),
    backend: z.string(),
    model: z.string().optional(),
    /** Absent on runs created before delegation modes existed; those behave as `krama`. */
    delegation: delegationMode.optional(),
  }),
  budget: z.object({
    max: money,
    spent: spend,
    warnAtPct: z.number(),
    onExceed: z.enum(['pause', 'stop']),
  }),
  currentPhaseIds: z.array(z.string()),
  phases: z.array(phase).optional(),
  pendingDecisions: z.number(),
  parentRunId: id('run').optional(),
  trigger: z.object({
    type: z.enum(['manual', 'schedule', 'webhook', 'event', 'api']),
    scheduleId: id('sch').optional(),
  }),
  labels: z.array(z.string()),
  createdBy: actorRef,
  createdAt: iso,
  updatedAt: iso,
  startedAt: iso.optional(),
  endedAt: iso.optional(),
  summary: z.string().optional(),
  /** What a person asked for after the run had finished, oldest first. Each reopened the run with a phase of its own. */
  followUps: z
    .array(z.object({ text: z.string(), by: actorRef, at: iso, phaseId: z.string() }))
    .optional(),
  links,
});
export type Run = z.infer<typeof run>;

export const createRun = z.object({
  packId: id('pack'),
  packVersion: z.string().optional(),
  projectId: id('proj').optional(),
  title: z.string().optional(),
  input: run.shape.input,
  workItem: z.object({ source: z.string(), ref: z.string().optional() }).optional(),
  budget: z.object({ max: z.number() }).optional(),
  mode: z.enum(['autopilot', 'review']).optional(),
  orchestrator: z
    .object({
      definitionId: z.string().optional(),
      backend: z.string().optional(),
      model: z.string().optional(),
      delegation: delegationMode.optional(),
    })
    .optional(),
  labels: z.array(z.string()).optional(),
  /** Where agents run: the whole run, the orchestrator, or per agent id. Absent: the pack's own, else `auto`. */
  placement: placementRequest.optional(),
});
export type CreateRun = z.infer<typeof createRun>;

// ---- Decisions -------------------------------------------------------------

export const decisionKind = z.enum([
  'approval',
  'review',
  'input',
  'budget',
  'access', // agent asks for a path outside the workspace (allow once / for project / deny)
  'consent',
  'memory',
  'publish',
]);
export type DecisionKind = z.infer<typeof decisionKind>;

export const decisionOption = z.object({
  id: z.string(),
  label: z.string(),
  style: z.enum(['primary', 'danger', 'neutral']),
  input: z
    .object({
      required: z.boolean(),
      label: z.string(),
      kind: z.enum(['text', 'markdown', 'choice']),
      choices: z.array(z.string()).optional(),
    })
    .optional(),
  effect: z.string().optional(),
});
export type DecisionOption = z.infer<typeof decisionOption>;

export const decision = z.object({
  id: id('dec'),
  kind: decisionKind,
  status: z.enum(['pending', 'resolved', 'expired', 'canceled']),
  runId: id('run').optional(),
  phaseId: z.string().optional(),
  subject: z.object({ type: z.string(), id: z.string() }).optional(),
  title: z.string(),
  question: z.string(),
  context: z
    .object({
      artifacts: z.array(id('art')).optional(),
      summary: z.string().optional(),
      diffs: z.array(id('art')).optional(),
      findings: z.array(finding).optional(),
    })
    .optional(),
  /** Present when `kind` is `access`. */
  access: z
    .object({ path: z.string(), agent: z.string(), mode: z.enum(['read', 'write']).optional() })
    .optional(),
  options: z.array(decisionOption),
  assignees: z
    .object({ roles: z.array(z.string()).optional(), users: z.array(z.string()).optional() })
    .optional(),
  /** Number of distinct approvers required (default 1). */
  need: z.number().int().min(1).default(1),
  approvals: z.array(z.object({ optionId: z.string(), by: actorRef, at: iso })).optional(),
  deadline: iso.optional(),
  onTimeout: z.enum(['expire', 'escalate', 'auto_approve', 'auto_reject']).optional(),
  /**
   * Snoozed until then: the inbox leaves it out of its default view until this time. It stays pending and can still be
   * answered; a deadline still applies.
   */
  deferredUntil: iso.optional(),
  /** Who snoozed it, when `deferredUntil` is set. */
  deferredBy: actorRef.optional(),
  createdAt: iso,
  resolvedAt: iso.optional(),
  resolution: z
    .object({ optionId: z.string(), input: z.string().optional(), by: actorRef, at: iso })
    .optional(),
  links,
});
export type Decision = z.infer<typeof decision>;

export const resolveDecision = z.object({
  optionId: z.string(),
  input: z.string().optional(),
  scope: z.enum(['once', 'project']).optional(),
});
export type ResolveDecision = z.infer<typeof resolveDecision>;

/** The longest a decision can be snoozed for at once. */
export const DECISION_DEFER_MAX_DAYS = 30;

export const deferDecision = z.object({
  /** When it comes back into the inbox. In the future, before the decision's deadline, at most 30 days ahead. */
  until: z.iso.datetime({ offset: true }),
});
export type DeferDecision = z.infer<typeof deferDecision>;

export const reassignDecision = z
  .object({
    /** Roles that may answer it now (replacing the ones before). */
    roles: z.array(z.string().trim().min(1)).max(20).optional(),
    /** People (user ids) who may answer it now (replacing the ones before). */
    users: z.array(z.string().trim().min(1)).max(50).optional(),
    /** Why, for the record and for the people it now goes to. */
    note: z.string().trim().max(2000).optional(),
  })
  .refine((b) => (b.roles?.length ?? 0) + (b.users?.length ?? 0) > 0, {
    message: 'Name at least one role or person',
    path: ['users'],
  });
export type ReassignDecision = z.infer<typeof reassignDecision>;

// ---- Artifacts -------------------------------------------------------------

export const rendition = z.object({
  kind: z.enum(['thumbnail', 'poster', 'waveform', 'text', 'html', 'slides', 'pages']),
  mediaType: z.string(),
  href: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export const artifact = z.object({
  id: id('art'),
  runId: id('run').optional(),
  phaseId: z.string().optional(),
  stepId: id('step').optional(),
  name: z.string(),
  type: z.string(),
  mediaType: z.string(),
  size: z.number(),
  sha256: z.string(),
  version: z.number(),
  supersedes: id('art').optional(),
  status: z.enum(['draft', 'in_review', 'final', 'rejected', 'superseded']),
  producer: actorRef,
  summary: z.string().optional(),
  derivedFrom: z.array(id('art')).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  renditions: z.array(rendition),
  createdAt: iso,
  links,
});
export type Artifact = z.infer<typeof artifact>;

// ---- Cost / activity -------------------------------------------------------

export const costBreakdownRow = z.object({
  key: z.string(),
  label: z.string(),
  cost: spend,
  usage: z.array(usage),
});
export const runCost = z.object({
  total: spend,
  usage: z.array(usage),
  byPhase: z.array(costBreakdownRow),
  byAgent: z.array(costBreakdownRow),
  byBackend: z.array(costBreakdownRow),
  byTool: z.array(costBreakdownRow),
});
export type RunCost = z.infer<typeof runCost>;

export const activityItem = z.object({
  id: z.string(),
  at: iso,
  type: z.enum([
    'tool_call',
    'tool_result',
    'thinking',
    'status',
    'message',
    'artifact',
    'decision',
  ]),
  runId: id('run'),
  phaseId: z.string().optional(),
  stepId: id('step').optional(),
  agent: z.object({ id: z.string(), role: z.string(), backend: z.string() }).optional(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  durationMs: z.number().optional(),
  text: z.string().optional(),
  cost: spend.optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type ActivityItem = z.infer<typeof activityItem>;

// ---- Workspaces ------------------------------------------------------------

export const workspace = z.object({
  id: z.string(),
  mode: z.enum(['isolated', 'shared']),
  path: z.string(),
  agents: z.array(z.string()),
});
export const treeEntry = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'dir']),
  size: z.number().optional(),
});
export const gitStatus = z.object({
  branch: z.string().optional(),
  files: z.array(
    z.object({
      path: z.string(),
      status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']),
    }),
  ),
});
export const workspaceDiff = z.object({ base: z.string().optional(), diff: z.string() });

export type PhaseStatus = z.infer<typeof phaseStatus>;
export type StepStatus = z.infer<typeof stepStatus>;
