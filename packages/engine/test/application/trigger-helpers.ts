import type { Schedule } from '@kramahq/contract';
import type { Job } from '../../src/index.js';
import { priya, setup, type Harness } from './helpers.js';
import type { ScheduleDraft } from '../../src/index.js';

export const MIN = 60_000;
export const HOUR = 60 * MIN;

/** A schedule that fires every hour, unless `over` says otherwise. */
export const draft = (over: Partial<ScheduleDraft> = {}): ScheduleDraft => ({
  name: 'Hourly digest',
  pack: { id: 'pack_demo', pin: 'latest' },
  trigger: { type: 'interval', everySeconds: 3600 },
  input: { text: 'summarise' },
  policies: { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1 },
  budget: { perRun: { amount: 5, currency: 'USD' } },
  ...over,
});

export async function create(h: Harness, over: Partial<ScheduleDraft> = {}) {
  return (await h.engine.schedules.create(draft(over), priya)).value;
}

/** What the timer loop does: take the jobs that are due and hand each to its handler. Returns the jobs it handled. */
export async function tick(h: Harness): Promise<Job[]> {
  const handlers = h.engine.jobHandlers();
  const jobs = await h.p.store.jobs.claimDue(h.p.clock.now(), 50, 60_000);
  for (const job of jobs) {
    await handlers[job.kind]!(job);
    await h.p.store.jobs.complete(job.id);
  }
  return jobs;
}

export const pending = async (h: Harness, owner: string, kind?: string) =>
  (
    await h.p.store.jobs.list({
      owner,
      status: ['pending', 'claimed'],
      ...(kind ? { kind } : {}),
    })
  ).items;

export const eventTypes = async (h: Harness) => (await h.p.events.read({})).map((e) => e.type);

export const auditActions = async (h: Harness) =>
  (await h.p.store.audit.list()).items.map((a) => a.action);

export const stored = async (h: Harness, id: string): Promise<Schedule> =>
  (await h.p.store.schedules.get(id))!.value;

export { priya, setup };
