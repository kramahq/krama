import { BudgetService } from './budget-service.js';
import type { Ctx, Policy } from './context.js';
import { DecisionService } from './decision-service.js';
import { IngestService } from './ingest-service.js';
import { RunService } from './run-service.js';
import { ScheduleService } from './schedule-service.js';
import { StepService, type DeliveryPolicy } from './step-service.js';
import type { Job, Ports } from '../ports/index.js';
import type { Run } from '@kramahq/contract';

export * from './context.js';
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
  StepService,
  type DelegateInput,
  type DelegateResult,
  type DeliveryPolicy,
} from './step-service.js';

export interface Engine {
  runs: RunService;
  decisions: DecisionService;
  budget: BudgetService;
  steps: StepService;
  /** Schedules and the triggers that start runs without a person. Needs `store.jobs`, `store.schedules` and `fireTimes`. */
  schedules: ScheduleService;
  /** The one entry for agent activity and usage, from both the A2A stream and the HTTP event sink. */
  ingest: IngestService;
  /**
   * What the timer loop calls for each kind of job. Every handler is safe to repeat, and none needs a person's identity
   * (they act as the system or the schedule).
   */
  jobHandlers(): Record<string, (job: Job) => Promise<void>>;
}

/** Builds the use cases over a set of ports. Adapters implement the ports; the server wires them. */
export function createEngine(
  ports: Ports,
  policy: Policy = {},
  options: {
    delivery?: Partial<DeliveryPolicy>;
    /** Starts the orchestrator of a run a schedule created (the server's runner); the engine only creates the run. */
    startRun?: (run: Run) => Promise<void>;
  } = {},
): Engine {
  const ctx: Ctx = { p: ports, policy };
  const budget = new BudgetService(ctx);
  const decisions = new DecisionService(ctx);
  const runs = new RunService(ctx);
  const schedules = new ScheduleService(ctx, runs, options.startRun);
  return {
    runs,
    decisions,
    budget,
    steps: new StepService(ctx, budget, decisions, options.delivery),
    ingest: new IngestService(ctx, budget),
    schedules,
    jobHandlers: () => ({
      'schedule.fire': (job) => schedules.handleFireJob(job),
      'run.wake': (job) => runs.handleWakeJob(job),
      'decision.expire': (job) => decisions.handleExpireJob(job),
    }),
  };
}
export * from './audit-writer.js';
export * from './transcript-recorder.js';
export * from './gateway-tap.js';
