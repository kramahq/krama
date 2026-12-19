import { schedule, type ActorRef, type Schedule } from '@kramahq/contract';
import type { FireResult, ScheduleDraft, SchedulePatch, TimeTrigger } from '@kramahq/engine';
import { z } from 'zod';
import type { ApiRequest, Handlers } from './context.js';
import {
  Versioned,
  clampLimit,
  csvParam,
  decodeCursor,
  encodePageCursor,
  pickFields,
  type Paged,
} from './helpers.js';
import { ApiProblem, notFound } from './problems.js';
import { actorOf, presentRun } from './work.js';
import { orgOf } from './context.js';
import type { Engine } from '@kramahq/engine';

const V1 = '/api/v1';
const SCHEDULE_STATUSES = new Set<string>(schedule.shape.status.options);

/** The contract has no body schema for these routes (`generic`), so the fields come from the `schedule` resource itself. */
const fields = schedule.pick({
  name: true,
  description: true,
  pack: true,
  projectId: true,
  trigger: true,
  input: true,
  policies: true,
  budget: true,
  target: true,
  offline: true,
});

/** Created schedules are never `proposed` here: that status belongs to agents, and nothing in the contract confirms one. */
const createBody = fields.strict();
/** Fields not sent stay as they are; a field that is sent replaces the old value whole (a new `trigger` replaces the timer). */
const patchBody = fields.partial().strict();
const previewBody = z.object({ trigger: schedule.shape.trigger, count: z.number().optional() });

const parse = <T>(s: z.ZodType<T>, body: unknown): T => {
  const r = s.safeParse(body ?? {});
  if (r.success) return r.data;
  throw new ApiProblem('validation_failed', 'The body is not valid', {
    errors: r.error.issues.map((i) => ({
      field: i.path.length ? i.path.join('.') : 'body',
      message: i.message,
    })),
  });
};

/** Where a webhook schedule receives its calls. Worked out from the id, so a client cannot store a misleading address. */
export const webhookPath = (id: string): string => `${V1}/triggers/webhooks/${id}`;

export const presentSchedule = (s: Schedule, version?: number): Schedule => ({
  ...s,
  ...(version !== undefined ? { version } : {}),
  trigger: s.trigger.type === 'webhook' ? { ...s.trigger, url: webhookPath(s.id) } : s.trigger,
  links: {
    self: { href: `${V1}/schedules/${s.id}` },
    runs: { href: `${V1}/schedules/${s.id}/runs` },
    ...(s.status === 'active'
      ? { pause: { href: `${V1}/schedules/${s.id}/pause`, method: 'POST' as const } }
      : s.status === 'proposed'
        ? {}
        : { resume: { href: `${V1}/schedules/${s.id}/resume`, method: 'POST' as const } }),
    ...(s.status !== 'proposed'
      ? { fire: { href: `${V1}/schedules/${s.id}/fire`, method: 'POST' as const } }
      : {}),
    ...s.links,
  },
});

const versioned = (v: { value: Schedule; version: number }) =>
  new Versioned(presentSchedule(v.value, v.version), v.version);

const isTime = (t: Schedule['trigger']): t is TimeTrigger =>
  t.type === 'cron' || t.type === 'interval' || t.type === 'once';

/** What a manual fire answers: the run it started, or why nothing started. */
function fireAnswer(r: FireResult) {
  if (r.outcome === 'started' || r.outcome === 'duplicate') return presentRun(r.run, true);
  if (r.outcome === 'skipped')
    throw new ApiProblem(
      'conflict',
      r.reason === 'overlap'
        ? 'A run of this schedule has not finished yet, and its overlap policy is "skip"'
        : 'The computer this schedule runs on could not take the run, and the schedule is set to skip it',
    );
  if (r.outcome === 'waiting')
    throw new ApiProblem(
      'conflict',
      `${r.message} It is held until ${r.until} and starts as soon as the computer is back.`,
    );
  if (r.outcome === 'ignored')
    throw new ApiProblem('conflict', `The schedule is ${r.status}; confirm it before it can fire`);
  throw new ApiProblem('conflict', `The run could not be started: ${r.error}`);
}

/** Runs started by a schedule, newest first. The store cannot filter on the trigger, so this walks the list and keeps its own place. */
async function historyPage(
  org: Engine,
  id: string,
  q: { limit?: number; cursor?: string; fields?: string },
): Promise<Paged<unknown>> {
  const limit = clampLimit(q.limit);
  const { runs } = org.ports.store;
  const items: unknown[] = [];
  let offset = decodeCursor(q.cursor);
  for (;;) {
    const batch = await runs.list({ limit: 100, cursor: String(offset) });
    for (const [i, v] of batch.items.entries()) {
      if (v.value.run.trigger.scheduleId !== id) continue;
      items.push(pickFields(presentRun(v.value.run, true), q.fields));
      if (items.length === limit) {
        const more = i + 1 < batch.items.length || batch.nextCursor !== undefined;
        return {
          items,
          ...(more ? { nextCursor: encodePageCursor(offset + i + 1) } : {}),
        };
      }
    }
    if (!batch.nextCursor) return { items };
    offset = Number(batch.nextCursor);
  }
}

export function scheduleHandlers(): Handlers {
  const actor = (req: ApiRequest): ActorRef => actorOf(req.principal, req.orgId);
  const load = async (org: Engine, id: string) => {
    const cur = await org.ports.store.schedules?.get(id);
    if (!cur) throw notFound('Schedule', id);
    return cur;
  };

  return {
    listSchedules: async (req) => {
      const q = req.query as {
        limit?: number;
        cursor?: string;
        sort?: string;
        q?: string;
        fields?: string;
        status?: string;
      };
      if (q.sort !== undefined && q.sort !== 'createdAt')
        throw new ApiProblem('validation_failed', `Cannot sort by ${q.sort}`, {
          errors: [{ field: 'sort', message: 'this list is ordered createdAt' }],
        });
      const status = csvParam(q.status);
      const bad = status?.filter((s) => !SCHEDULE_STATUSES.has(s));
      if (bad?.length)
        throw new ApiProblem('validation_failed', 'Unknown status', {
          errors: bad.map((s) => ({ field: 'status', message: `"${s}" is not a schedule status` })),
        });
      const limit = clampLimit(q.limit);
      const text = q.q?.toLowerCase();
      // A name search narrows after the store has paged, so keep reading until the page is full.
      const items: unknown[] = [];
      let offset = decodeCursor(q.cursor);
      for (;;) {
        const page = await orgOf(req).schedules.list({
          limit: text ? 100 : limit,
          cursor: String(offset),
          ...(status ? { status: status as Schedule['status'][] } : {}),
        });
        for (const [i, v] of page.items.entries()) {
          const s = presentSchedule(v.value, v.version);
          if (text && !s.name.toLowerCase().includes(text)) continue;
          items.push(pickFields(s, q.fields));
          if (items.length === limit) {
            const more = i + 1 < page.items.length || page.nextCursor !== undefined;
            return { items, ...(more ? { nextCursor: encodePageCursor(offset + i + 1) } : {}) };
          }
        }
        if (!page.nextCursor) return { items };
        offset = Number(page.nextCursor);
      }
    },

    createSchedule: async (req, reply) => {
      const body = parse(createBody, req.body) as ScheduleDraft;
      const out = await orgOf(req).schedules.create(body, actor(req));
      reply.header('location', `${V1}/schedules/${out.value.id}`);
      return versioned(out);
    },

    getSchedule: async (req) => versioned(await load(orgOf(req), req.params['id']!)),

    patchSchedule: async (req) => {
      const body = parse(patchBody, req.body) as SchedulePatch;
      return versioned(
        await orgOf(req).schedules.patch(req.params['id']!, body, actor(req), req.ifMatch),
      );
    },

    deleteSchedule: async (req) => {
      await orgOf(req).schedules.delete(req.params['id']!, actor(req));
    },

    pauseSchedule: async (req) =>
      versioned(await orgOf(req).schedules.pause(req.params['id']!, actor(req))),

    resumeSchedule: async (req) =>
      versioned(await orgOf(req).schedules.resume(req.params['id']!, actor(req))),

    fireSchedule: async (req, reply) => {
      const result = await orgOf(req).schedules.fire(
        req.params['id']!,
        { manual: true },
        actor(req),
      );
      const out = fireAnswer(result);
      reply.header('location', `${V1}/runs/${out.id}`);
      return out;
    },

    listScheduleRuns: async (req) => {
      const id = req.params['id']!;
      await load(orgOf(req), id);
      return historyPage(
        orgOf(req),
        id,
        req.query as { limit?: number; cursor?: string; fields?: string },
      );
    },

    previewSchedule: async (req) => {
      const body = parse(previewBody, req.body);
      if (!isTime(body.trigger))
        throw new ApiProblem(
          'validation_failed',
          'Only cron, interval and once triggers fire by the clock',
          {
            errors: [{ field: 'trigger.type', message: 'use cron, interval or once' }],
          },
        );
      return {
        fireTimes: orgOf(req).schedules.preview(body.trigger, body.count ?? 5),
      };
    },
  };
}
