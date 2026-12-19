import { BudgetService } from './budget-service.js';
import type { Ctx, Policy } from './context.js';
import { DecisionService } from './decision-service.js';
import { IngestService } from './ingest-service.js';
import { QuotaService } from './quota-service.js';
import { RunService } from './run-service.js';
import { ScheduleService } from './schedule-service.js';
import { RunnerAwayService } from './runner-away.js';
import {
  HIBERNATE_JOB,
  HibernationService,
  type HibernationOptions,
} from './hibernation-service.js';
import type { HibernationPolicy } from '../domain/hibernation.js';
import { StepService, type DeliveryPolicy } from './step-service.js';
import { requireOrgId } from '../domain/organization.js';
import type { Job, Ports, TenantPorts } from '../ports/index.js';
import type { OrgId, Run } from '@kramahq/contract';
import { portsForOrg } from './tenancy.js';

export * from './context.js';
export * from './tenancy.js';
export { QuotaService, STORAGE_COVERS, quotaError } from './quota-service.js';
export * from './inprocess-provisioner.js';
export { RunService, type RunPatch, type CreateRunOptions } from './run-service.js';
export {
  ScheduleService,
  type FireOptions,
  type FireResult,
  type ScheduleDraft,
  type SchedulePatch,
} from './schedule-service.js';
export { DecisionService, type ResolveCommand } from './decision-service.js';
export { BudgetService, type UsageReport } from './budget-service.js';
export {
  IngestService,
  recordSignal,
  type IngestMeta,
  type IngestSubject,
} from './ingest-service.js';
export {
  AwayGuard,
  RunnerAwayError,
  RunnerAwayService,
  awayReason,
  watched,
} from './runner-away.js';
export {
  HIBERNATE_JOB,
  HibernationService,
  LocalHibernationQueue,
  RunDrivenElsewhereError,
  type HibernationOptions,
  type HibernationQueue,
} from './hibernation-service.js';
export {
  RunnerRegistry,
  systemRunnerClock,
  type RunnerClock,
  type RunnerRegistryOptions,
  type RunnerReport,
} from './runner-registry.js';
export {
  StepService,
  type DelegateInput,
  type DelegateResult,
  type DeliveryPolicy,
} from './step-service.js';

/** The use cases of **one organisation**: every one of them reads and writes that organisation's data only. */
export interface Engine {
  /** The organisation this engine acts in. */
  orgId: OrgId;
  /** That organisation's ports. */
  ports: Ports;
  runs: RunService;
  /** The organisation's limits and what it uses (ADR-0036). */
  quotas: QuotaService;
  decisions: DecisionService;
  budget: BudgetService;
  steps: StepService;
  /** Schedules and the triggers that start runs without a person. Needs `store.jobs`, `store.schedules` and `fireTimes`. */
  schedules: ScheduleService;
  /**
   * Runners coming and going: keeps runs informed, pauses the ones whose runner stays away past the grace period. Idle
   * until `start()`; needs `ports.runners`.
   */
  away: RunnerAwayService;
  /**
   * Hibernates the organisation's runs that wait and puts them back when they carry on (ADR-0035). Does nothing without
   * `ports.sandboxes`. Idle until `start()`.
   */
  hibernation: HibernationService;
  /** The one entry for agent activity and usage, from both the A2A stream and the HTTP event sink. */
  ingest: IngestService;
  /**
   * What the timer loop calls for each kind of job. Every handler is safe to repeat, and none needs a person's identity
   * (they act as the system or the schedule).
   */
  jobHandlers(): Record<string, (job: Job) => Promise<void>>;
}

/** Builds the use cases of one organisation over its ports (`portsForOrg`). Adapters implement the ports; the server wires them. */
export function createEngine(
  ports: Ports,
  policy: Policy = {},
  options: {
    delivery?: Partial<DeliveryPolicy>;
    /** Starts the orchestrator of a run a schedule created (the server's runner); the engine only creates the run. */
    startRun?: (run: Run) => Promise<void>;
    /** How hibernation waits between attempts, and where it reports (tests). The policy comes from `policy.hibernation`. */
    hibernation?: Omit<HibernationOptions, 'policy'>;
  } = {},
): Engine {
  const ctx: Ctx = { p: ports, policy };
  const budget = new BudgetService(ctx);
  const decisions = new DecisionService(ctx);
  const quotas = new QuotaService(ctx);
  const runs = new RunService(ctx, quotas, options.startRun);
  // A run that ends, or a raised limit, may let queued runs start.
  ctx.afterRunEnded = () => runs.kickQueue();
  quotas.onChange = async () => {
    await runs.promoteQueued();
  };
  const schedules = new ScheduleService(ctx, runs, options.startRun);
  const steps = new StepService(ctx, budget, decisions, options.delivery);
  const away = new RunnerAwayService(ctx, runs, (runId) =>
    steps.failOrphaned(runId, 'The runner was away', ['waiting_on_runner']),
  );
  runs.hooks.beforeResume = (run) => away.beforeResume(run);
  runs.hooks.capRaised = async (decisionId, max, actor) => {
    await decisions
      .resolve(decisionId, { optionId: 'raise', input: String(max) }, actor)
      .catch((e: unknown) => {
        // Answered by someone else in the same moment: the cap is raised either way.
        if ((e as { code?: string }).code !== 'decision_resolved') throw e;
      });
  };
  steps.hooks.pauseForRunner = async (runId, runnerId) => {
    const s = ctx.p.runners?.get(runnerId);
    if (s) await away.pauseRun(runId, s);
  };
  const hibernation = new HibernationService(ctx, {
    ...(options.hibernation ?? {}),
    policy: (): Partial<HibernationPolicy> => {
      const { orgs, ...all } = policy.hibernation ?? {};
      return { ...all, ...(orgs?.[ports.orgId] ?? {}) };
    },
  });
  steps.hooks.sessionLost = (runId, agentId, contextId) =>
    hibernation.sessionLost(runId, agentId, contextId);
  return {
    orgId: ports.orgId,
    ports,
    hibernation,
    runs,
    quotas,
    decisions,
    budget,
    steps,
    away,
    ingest: new IngestService(ctx, budget),
    schedules,
    jobHandlers: () => ({
      'schedule.fire': (job) => schedules.handleFireJob(job),
      'schedule.fire.retry': (job) => schedules.handleRetryJob(job),
      'run.wake': (job) => runs.handleWakeJob(job),
      'decision.expire': (job) => decisions.handleExpireJob(job),
      [HIBERNATE_JOB]: (job) => hibernation.handleJob(job),
    }),
  };
}
export * from './audit-writer.js';
export * from './transcript-recorder.js';
export * from './audit-export.js';
export * from './gateway-tap.js';

/** Every organisation's use cases. A command reaches them only by naming its organisation. */
export interface TenantEngine {
  /** The engine of one organisation; the same object for the same organisation. Throws for something not an org id. */
  forOrg(orgId: OrgId): Engine;
  /**
   * What the timer loop calls for each kind of job. A job is handled in the organisation it carries (`job.orgId`, as
   * `jobsAcrossOrgs` sets it); a job without one is refused, so it fails rather than act in some other organisation.
   */
  jobHandlers(): Record<string, (job: Job) => Promise<void>>;
}

/** Builds the use cases of every organisation over the root ports; each organisation's engine is made when first asked. */
export function createTenantEngine(
  root: TenantPorts,
  policy: Policy = {},
  options: {
    delivery?: Partial<DeliveryPolicy>;
    /** Starts the orchestrator of a run a schedule created, in that run's organisation. */
    startRun?: (run: Run, orgId: OrgId) => Promise<void>;
    /** How hibernation waits and who works on a run: the same for every organisation, or made for each. */
    hibernation?:
      Omit<HibernationOptions, 'policy'> | ((orgId: OrgId) => Omit<HibernationOptions, 'policy'>);
  } = {},
): TenantEngine {
  const engines = new Map<OrgId, Engine>();
  const forOrg = (orgId: OrgId): Engine => {
    const id = requireOrgId(orgId);
    let engine = engines.get(id);
    if (!engine) {
      const startRun = options.startRun;
      engine = createEngine(portsForOrg(root, id), policy, {
        ...(options.delivery ? { delivery: options.delivery } : {}),
        ...(startRun ? { startRun: (run: Run) => startRun(run, id) } : {}),
        ...(options.hibernation
          ? {
              hibernation:
                typeof options.hibernation === 'function'
                  ? options.hibernation(id)
                  : options.hibernation,
            }
          : {}),
      });
      engines.set(id, engine);
      // Runners coming and going are this organisation's business as soon as it has an engine.
      engine.away.start();
      // So are its runs that begin to wait.
      engine.hibernation.start();
    }
    return engine;
  };
  const KINDS = [
    'schedule.fire',
    'schedule.fire.retry',
    'run.wake',
    'decision.expire',
    HIBERNATE_JOB,
  ] as const;
  return {
    forOrg,
    jobHandlers: () =>
      Object.fromEntries(
        KINDS.map((kind) => [
          kind,
          async (job: Job) => forOrg(requireOrgId(job.orgId)).jobHandlers()[kind]!(job),
        ]),
      ),
  };
}
