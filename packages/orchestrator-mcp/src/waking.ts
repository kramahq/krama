import type { ActorRef, Run, Schedule } from '@kramahq/contract';
import { DomainError, type TimeTrigger } from '@kramahq/engine';
import { z } from 'zod';
import { ScopeError } from './errors.js';
import type { ToolCtx, ToolDef } from './tools.js';

// Tools for work that spans time: sleeping until something is ready, and schedules that start new runs.

const def = <S extends z.ZodRawShape>(t: ToolDef<S>): ToolDef<S> => t;

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;
/** A schedule that fires more often than this would start a team of agents every few minutes; not what anyone means. */
const MIN_INTERVAL_MS = 5 * 60_000;
const PREVIEW_COUNT = 3;
const WITH_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;

/** "45m", "6h", "2d" (also s and w) as milliseconds. */
export function parseDuration(text: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhdw])\s*$/i.exec(text);
  const ms = m ? Number(m[1]) * UNIT_MS[m[2]!.toLowerCase() as keyof typeof UNIT_MS] : NaN;
  if (!Number.isFinite(ms) || ms <= 0)
    throw new ScopeError(
      'invalid_argument',
      `"${text}" is not a duration. Use a number and a unit, such as "45m", "6h" or "2d".`,
    );
  return ms;
}

/** An ISO time that says which zone it is in, so it means the same thing wherever the server runs. */
function parseTime(text: string, field: string): Date {
  const t = text.trim();
  const at = new Date(t);
  if (!WITH_OFFSET.test(t) || Number.isNaN(at.getTime()))
    throw new ScopeError(
      'invalid_argument',
      `${field} "${text}" is not an ISO-8601 time with a zone, such as 2026-12-20T09:00:00Z or 2026-12-20T09:00:00+01:00.`,
    );
  return at;
}

const actorOf = (c: ToolCtx): ActorRef => ({ type: 'orchestrator', id: c.scope.runId });

const loadRun = async (c: ToolCtx): Promise<Run> => {
  const r = await c.ports.store.runs.get(c.scope.runId);
  if (!r) throw new DomainError('not_found', `Run ${c.scope.runId} not found`);
  return r.value.run;
};

// ---- sleep_until ------------------------------------------------------------

/** The engine's refusals, said so the model knows what to do next. */
async function sleepError(c: ToolCtx, e: unknown): Promise<unknown> {
  if (!(e instanceof DomainError)) return e;
  switch (e.code) {
    case 'invalid_transition': {
      const status = (await loadRun(c).catch(() => undefined))?.status ?? 'not running';
      return new DomainError(
        'invalid_transition',
        `The run is ${status}, and only a running run can sleep. If it is waiting for a person, end your turn; if it is finished, there is nothing left to do.`,
        e.details,
      );
    }
    case 'wake_cap_reached':
      return new DomainError(
        'wake_cap_reached',
        'This run has already slept and woken the most times it is allowed to, so it cannot sleep again. Finish the work another way, or use request_decision to ask a person.',
        e.details,
      );
    case 'triggers_unavailable':
      return new DomainError(
        'triggers_unavailable',
        'This server has no timers, so a run cannot sleep. Do not wait by calling tools in a loop: use request_decision to ask a person, or finish what you can and say what is left.',
        e.details,
      );
    default:
      return e;
  }
}

const sleepUntil = def({
  name: 'sleep_until',
  title: 'Sleep until a time',
  description:
    'Put the run to sleep until a time, for work that is waiting on something outside the team (a deployment, a review, a publish time, a check to repeat later). Give exactly one of `until` (ISO-8601 time with a zone) or `after` (a delay such as "45m", "6h", "2d"; at most 30 days). `note` is required: say what to do on waking, because it is all you will have if the server restarts. Then end your turn at once; you get a message when it is time. Never pass time by polling tools.',
  input: {
    until: z.string().optional().describe('Wake at this time, ISO-8601 with a zone'),
    after: z.string().optional().describe('Wake after this long: "45m", "6h", "2d"'),
    note: z.string().min(1).describe('What to do on waking, and what you are waiting for'),
  },
  run: async (c, a) => {
    if ((a.until === undefined) === (a.after === undefined))
      throw new ScopeError('invalid_argument', 'Give exactly one of until or after, not both.');
    const note = a.note.trim();
    if (!note)
      throw new ScopeError('invalid_argument', 'note must say what to do on waking; it is empty.');
    const at =
      a.until !== undefined
        ? parseTime(a.until, 'until')
        : new Date(c.ports.clock.now().getTime() + parseDuration(a.after!));
    let run: Run;
    try {
      run = await c.engine.runs.sleep(c.scope.runId, { until: at.toISOString(), note }, actorOf(c));
    } catch (e) {
      throw await sleepError(c, e);
    }
    const until = run.wake?.at ?? at.toISOString();
    return {
      status: run.status,
      until,
      note,
      message: `The run is now asleep until ${until}. End your turn now and do nothing more: you will get a message when it is time, with your note.`,
    };
  },
});

// ---- schedules ---------------------------------------------------------------

/**
 * Whether a schedule an agent creates must wait for a person. Always: the engine treats approvals as human decisions even in
 * autopilot (only review gates are auto-approved, domain/invariants.ts), and nothing else in the platform lets an agent act
 * without one. A schedule starts runs, and spends money, with nobody watching, so it is not made an exception.
 */
export const scheduleNeedsPerson = (): boolean => true;

/** Schedules this run may see and cancel: those agents made in its project, or with no project, those it made itself. */
const inScope = (run: Run, s: Schedule): boolean =>
  s.owner?.type === 'orchestrator' &&
  (run.projectId ? s.projectId === run.projectId : s.owner.id === run.id);

function parseWhen(when: string, timezone: string): TimeTrigger {
  const m = /^\s*(cron|every|at)\s+(.+?)\s*$/i.exec(when);
  const kind = m?.[1]?.toLowerCase();
  const rest = m?.[2] ?? '';
  if (kind === 'cron') return { type: 'cron', expression: rest, timezone };
  if (kind === 'every') {
    const ms = parseDuration(rest);
    if (ms < MIN_INTERVAL_MS)
      throw new ScopeError(
        'invalid_argument',
        'A schedule cannot repeat more often than every 5 minutes.',
      );
    return { type: 'interval', everySeconds: Math.round(ms / 1000) };
  }
  if (kind === 'at') return { type: 'once', at: parseTime(rest, 'when').toISOString() };
  throw new ScopeError(
    'invalid_argument',
    `"${when}" is not a timing. Use "cron <expression>" (for example "cron 0 9 * * 1-5"), "every <duration>" (for example "every 6h") or "at <ISO time with a zone>".`,
  );
}

const describeTrigger = (t: Schedule['trigger']): string =>
  t.type === 'cron'
    ? `cron ${t.expression} (${t.timezone})`
    : t.type === 'interval'
      ? `every ${t.everySeconds} s`
      : t.type === 'once'
        ? `once at ${t.at}`
        : t.type;

const view = (s: Schedule) => ({
  id: s.id,
  name: s.name,
  status: s.status,
  trigger: describeTrigger(s.trigger),
  ...(s.nextFireAt ? { nextFireAt: s.nextFireAt } : {}),
  packId: s.pack.id,
  budgetPerRun: s.budget.perRun,
  ...(s.lastRun ? { lastRun: s.lastRun } : {}),
});

function scheduleError(e: unknown): unknown {
  if (e instanceof DomainError && e.code === 'triggers_unavailable')
    return new DomainError(
      'triggers_unavailable',
      'This server has no scheduler, so schedules cannot be created or listed. Say in your summary what should recur, so a person can set it up.',
      e.details,
    );
  return e;
}

const scheduleCreate = def({
  name: 'schedule_create',
  title: 'Create a schedule',
  description:
    'Make the same work happen again and again, independent of this run: each time it fires it starts a new run of a pack with your task as its request. `when` is "cron <expression>", "every <duration>" (at least 5 minutes) or "at <ISO time with a zone>". A person must confirm the schedule before it ever fires; they are asked for you, with the next fire times. To wait inside this run instead, use sleep_until.',
  input: {
    name: z.string().min(1).describe('Short name people will see'),
    when: z.string().min(1).describe('"cron 0 9 * * 1-5", "every 6h" or "at 2026-12-20T09:00:00Z"'),
    task: z
      .string()
      .min(1)
      .describe('The request each started run receives; make it self-contained'),
    timezone: z.string().optional().describe('For cron timing, an IANA zone; default UTC'),
    packId: z
      .string()
      .optional()
      .describe("Pack to run; default is this run's pack at this version"),
    budgetUsd: z
      .number()
      .positive()
      .optional()
      .describe("Cap for each started run; default and maximum is this run's own cap"),
  },
  run: async (c, a) => {
    const run = await loadRun(c);
    const trigger = parseWhen(a.when, a.timezone ?? 'UTC');
    const cap = run.budget.max.amount;
    const amount = Math.min(a.budgetUsd ?? cap, cap);
    const pack: Schedule['pack'] =
      a.packId && a.packId !== run.pack.id
        ? { id: a.packId as Schedule['pack']['id'], pin: 'latest' }
        : { id: run.pack.id, pin: 'sha', sha: run.pack.sha };
    const proposed = scheduleNeedsPerson();
    let next: string[];
    let created;
    try {
      // Previewing first checks the timing, so a bad one leaves nothing behind.
      next = c.engine.schedules.preview(trigger, PREVIEW_COUNT);
      if (next.length === 0)
        throw new DomainError('invalid_option', 'That timing has no time in the future.');
      // The creating run is the schedule's `owner` (an orchestrator actor whose id is the run id).
      created = await c.engine.schedules.create(
        {
          name: a.name,
          description: `Created by the orchestrator of run ${run.id} (${run.title}).`,
          pack,
          ...(run.projectId ? { projectId: run.projectId } : {}),
          trigger,
          input: { text: a.task },
          policies: { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1 },
          budget: { perRun: { amount, currency: 'USD' } },
          proposed,
        },
        actorOf(c),
      );
    } catch (e) {
      throw scheduleError(e);
    }
    const s = created.value;
    const base = {
      scheduleId: s.id,
      status: s.status,
      nextFireTimes: next,
      budgetPerRun: s.budget.perRun,
      ...(amount < (a.budgetUsd ?? amount)
        ? { note: `The budget was lowered to this run's own cap of ${cap} USD.` }
        : {}),
    };
    if (!proposed)
      return {
        ...base,
        message: `The schedule is active. Its next run is ${s.nextFireAt ?? next[0]}.`,
      };

    try {
      const d = await c.engine.decisions.request({
        decision: {
          id: c.ports.ids.next('dec'),
          kind: 'approval',
          runId: run.id,
          subject: { type: 'schedule', id: s.id },
          title: `Confirm schedule: ${s.name}`,
          question: [
            `The orchestrator of this run wants to create a schedule. It does nothing until you confirm.`,
            `- **Name:** ${s.name}`,
            `- **Timing:** ${describeTrigger(trigger)}`,
            `- **Next fire times:** ${next.join(', ')}`,
            `- **Budget per run:** ${amount} USD`,
            `- **Pack:** ${s.pack.id}`,
            `- **Task:**\n\n${a.task}`,
          ].join('\n'),
          options: [
            { id: 'confirm', label: 'Activate schedule', style: 'primary' },
            { id: 'decline', label: 'Decline', style: 'danger' },
          ],
          createdAt: c.ports.clock.now().toISOString(),
          links: {},
        },
        effects: { confirm: 'proceed', decline: 'decline' },
      });
      return {
        ...base,
        decisionId: d.id,
        message:
          'The schedule is proposed and does not run yet: a person has been asked to confirm it. The run is waiting for their answer; do not continue until it is resolved, and you will be told the outcome.',
      };
    } catch (e) {
      // No question was raised, so nobody could ever confirm it: do not leave it behind.
      await c.engine.schedules.delete(s.id, actorOf(c)).catch(() => undefined);
      throw e;
    }
  },
});

const scheduleList = def({
  name: 'schedule_list',
  title: 'List schedules',
  description:
    "The schedules agents created in this run's project (or, with no project, by this run), with their status, timing and next fire time.",
  input: {},
  run: async (c) => {
    const run = await loadRun(c);
    const out: ReturnType<typeof view>[] = [];
    try {
      let cursor: string | undefined;
      do {
        const page = await c.engine.schedules.list({
          ...(run.projectId ? { projectId: run.projectId } : { packId: run.pack.id }),
          ...(cursor ? { cursor } : {}),
        });
        for (const { value } of page.items) if (inScope(run, value)) out.push(view(value));
        cursor = page.nextCursor;
      } while (cursor);
    } catch (e) {
      throw scheduleError(e);
    }
    return { schedules: out };
  },
});

const scheduleCancel = def({
  name: 'schedule_cancel',
  title: 'Cancel a schedule',
  description:
    "Delete a schedule that agents created in this run's project (or, with no project, this run). Runs it already started carry on. Take the id from schedule_list.",
  input: { scheduleId: z.string().min(1) },
  run: async (c, a) => {
    const run = await loadRun(c);
    try {
      const cur = await c.engine.schedules.get(a.scheduleId).catch((e: unknown) => {
        if (e instanceof DomainError && e.code === 'not_found') return undefined;
        throw e;
      });
      // Same answer for "no such schedule" and "not yours to touch": no probing across projects.
      if (!cur || !inScope(run, cur.value))
        throw new DomainError('not_found', `Schedule ${a.scheduleId} not found for this run`);
      await c.engine.schedules.delete(a.scheduleId, actorOf(c));
      return { scheduleId: a.scheduleId, deleted: true, name: cur.value.name };
    } catch (e) {
      throw scheduleError(e);
    }
  },
});

export const WAKING_TOOLS = [sleepUntil, scheduleCreate, scheduleList, scheduleCancel] as const;
