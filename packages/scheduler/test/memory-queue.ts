import type { Job, JobDraft, JobQueue } from '@kramahq/engine';

/** In-memory JobQueue that follows the port's doc comments. Only what the ticker needs is exact. */
export class MemoryJobQueue implements JobQueue {
  readonly jobs = new Map<string, Job>();
  private seq = 0;

  async enqueue(draft: JobDraft): Promise<Job> {
    if (draft.dedupeKey) {
      for (const job of this.jobs.values()) {
        if (job.dedupeKey === draft.dedupeKey && !isFinal(job)) return { ...job };
      }
    }
    const job: Job = {
      id: `job_${++this.seq}`,
      kind: draft.kind,
      dueAt: draft.dueAt,
      payload: draft.payload,
      status: 'pending',
      attempts: 0,
      createdAt: new Date(0).toISOString(),
      ...(draft.owner ? { owner: draft.owner } : {}),
      ...(draft.dedupeKey ? { dedupeKey: draft.dedupeKey } : {}),
    };
    this.jobs.set(job.id, job);
    return { ...job };
  }

  async claimDue(now: Date, limit: number, leaseMs: number): Promise<Job[]> {
    const due = [...this.jobs.values()]
      .filter(
        (j) =>
          (j.status === 'pending' && Date.parse(j.dueAt) <= now.getTime()) ||
          (j.status === 'claimed' &&
            j.leaseUntil !== undefined &&
            Date.parse(j.leaseUntil) <= now.getTime()),
      )
      .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))
      .slice(0, limit);
    for (const job of due) {
      job.status = 'claimed';
      job.attempts += 1;
      job.leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    }
    return due.map((j) => ({ ...j }));
  }

  async complete(id: string): Promise<void> {
    const job = this.require(id);
    job.status = 'done';
    delete job.leaseUntil;
  }

  async fail(id: string, error: string, retryAt?: string): Promise<void> {
    const job = this.require(id);
    job.lastError = error;
    delete job.leaseUntil;
    if (retryAt) {
      job.status = 'pending';
      job.dueAt = retryAt;
    } else {
      job.status = 'failed';
    }
  }

  async cancel(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job || isFinal(job)) return false;
    job.status = 'canceled';
    return true;
  }

  async cancelByOwner(owner: string): Promise<number> {
    let n = 0;
    for (const job of this.jobs.values()) {
      if (job.owner === owner && (await this.cancel(job.id))) n += 1;
    }
    return n;
  }

  async get(id: string): Promise<Job | undefined> {
    const job = this.jobs.get(id);
    return job ? { ...job } : undefined;
  }

  async list(): Promise<never> {
    throw new Error('not needed by the ticker tests');
  }

  private require(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`No job ${id}`);
    return job;
  }
}

function isFinal(job: Job): boolean {
  return job.status === 'done' || job.status === 'failed' || job.status === 'canceled';
}
