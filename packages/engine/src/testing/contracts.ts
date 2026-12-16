import type { Decision, Run, Schedule } from '@kramahq/contract';
import { openDecision } from '../domain/decision.js';
import {
  CursorGoneError,
  VersionConflictError,
  type ArtifactStore,
  type EventLog,
  type RunRecord,
  type Store,
} from '../ports/index.js';

/** The slice of a test framework the suites need; vitest's `describe`, `it` and `expect` satisfy it. */
export interface Expectation {
  toBe(v: unknown): void;
  toEqual(v: unknown): void;
  toMatchObject(v: unknown): void;
  toBeUndefined(): void;
  toBeDefined(): void;
  toHaveLength(n: number): void;
  toBeGreaterThan(n: number): void;
  toContain(v: unknown): void;
  toThrow(e?: unknown): void;
  not: { toBe(v: unknown): void };
  rejects: { toThrow(e?: unknown): Promise<void> };
}
export interface Harness {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => unknown): void;
  expect(v: unknown): Expectation;
}

const at = '2026-10-03T09:00:00.000Z';
const actor = { type: 'user', id: 'u1', name: 'U1' } as const;

export const sampleRun = (id: string, over: Partial<Run> = {}): RunRecord => ({
  run: {
    id: id as Run['id'],
    title: `Run ${id}`,
    input: { text: 'x' },
    pack: { id: 'pack_a', version: '1.0.0', sha: 'abc' },
    status: 'running',
    mode: 'review',
    orchestrator: { definitionId: 'orchestrator/default', backend: 'a2a-claude' },
    budget: { max: { amount: 10, currency: 'USD' }, spent: null, warnAtPct: 80, onExceed: 'pause' },
    currentPhaseIds: [],
    pendingDecisions: 0,
    trigger: { type: 'manual' },
    labels: [],
    createdBy: actor,
    createdAt: at,
    updatedAt: at,
    links: {},
    ...over,
  },
  loops: {},
});

export const sampleSchedule = (id: string, over: Partial<Schedule> = {}): Schedule => ({
  id: id as Schedule['id'],
  name: `Schedule ${id}`,
  pack: { id: 'pack_a' as Schedule['pack']['id'], pin: 'latest' },
  trigger: { type: 'interval', everySeconds: 3600 },
  input: {},
  policies: { overlap: 'skip', missedFire: 'drop', maxConcurrent: 1 },
  budget: { perRun: { amount: 5, currency: 'USD' } },
  status: 'active',
  links: {},
  ...over,
});

const sampleDecision = (id: string, runId: string, over: Partial<Decision> = {}) =>
  openDecision({
    decision: {
      id: id as Decision['id'],
      kind: 'approval',
      runId: runId as Run['id'],
      title: 'Approve',
      question: 'Ok?',
      options: [
        { id: 'approve', label: 'Approve', style: 'primary' },
        { id: 'reject', label: 'Reject', style: 'danger' },
      ],
      createdAt: at,
      links: {},
      ...over,
    },
  });

const rejects = async (h: Harness, p: Promise<unknown>, type: unknown) =>
  h.expect(p).rejects.toThrow(type);

/** Every `Store` adapter (in-memory, PGlite, Postgres) must pass this suite. */
export function storeContract(h: Harness, make: () => Store | Promise<Store>): void {
  const { describe, it, expect } = h;
  describe('Store contract', () => {
    describe('runs', () => {
      it('keeps what budget enforcement remembers about a run: the waiver and the session totals', async () => {
        const s = await make();
        const rec = {
          ...sampleRun('run_budget'),
          capWaived: true,
          sessionTotals: { '7a3f0f7e-2a51-4d55-9b43-0b1f0a5e9c11': 0.42 },
        };
        await s.runs.put(rec);
        expect((await s.runs.get('run_budget'))?.value).toMatchObject({
          capWaived: true,
          sessionTotals: rec.sessionTotals,
        });
      });

      it('creates, reads back and versions', async () => {
        const s = await make();
        const v1 = await s.runs.put(sampleRun('run_1'));
        expect(v1.version).toBe(1);
        const got = await s.runs.get('run_1');
        expect(got?.value.run.title).toBe('Run run_1');
        const v2 = await s.runs.put(
          { ...v1.value, run: { ...v1.value.run, title: 'Renamed' } },
          v1.version,
        );
        expect(v2.version).toBe(2);
        expect((await s.runs.get('run_1'))?.value.run.title).toBe('Renamed');
      });
      it('returns undefined for unknown ids', async () => {
        expect(await (await make()).runs.get('run_nope')).toBeUndefined();
      });
      it('rejects creating twice and stale versions (optimistic concurrency)', async () => {
        const s = await make();
        const v1 = await s.runs.put(sampleRun('run_1'));
        await rejects(h, s.runs.put(sampleRun('run_1')), VersionConflictError);
        await s.runs.put(v1.value, v1.version);
        await rejects(h, s.runs.put(v1.value, v1.version), VersionConflictError);
      });
      it('does not alias stored data', async () => {
        const s = await make();
        const v = await s.runs.put(sampleRun('run_1'));
        v.value.run.title = 'mutated';
        expect((await s.runs.get('run_1'))?.value.run.title).toBe('Run run_1');
      });
      it('filters by status, pack, project and text, newest first, with paging', async () => {
        const s = await make();
        await s.runs.put(
          sampleRun('run_1', { status: 'running', createdAt: '2026-10-01T00:00:00.000Z' }),
        );
        await s.runs.put(
          sampleRun('run_2', {
            status: 'paused',
            projectId: 'proj_a',
            title: 'Pricing page',
            createdAt: '2026-10-02T00:00:00.000Z',
          }),
        );
        await s.runs.put(
          sampleRun('run_3', {
            status: 'running',
            pack: { id: 'pack_b', version: '1', sha: 'x' },
            createdAt: '2026-10-03T00:00:00.000Z',
          }),
        );
        expect((await s.runs.list()).items.map((i) => i.value.run.id)).toEqual([
          'run_3',
          'run_2',
          'run_1',
        ]);
        expect((await s.runs.list({ status: ['running'] })).items).toHaveLength(2);
        expect((await s.runs.list({ packId: 'pack_b' })).items).toHaveLength(1);
        expect((await s.runs.list({ projectId: 'proj_a' })).items[0]?.value.run.id).toBe('run_2');
        expect((await s.runs.list({ q: 'pricing' })).items).toHaveLength(1);
        const p1 = await s.runs.list({ limit: 2 });
        expect(p1.items).toHaveLength(2);
        expect(p1.nextCursor).toBeDefined();
        const p2 = await s.runs.list({
          limit: 2,
          ...(p1.nextCursor ? { cursor: p1.nextCursor } : {}),
        });
        expect(p2.items.map((i) => i.value.run.id)).toEqual(['run_1']);
      });
      it('finds a run by idempotency key', async () => {
        const s = await make();
        await s.runs.put({ ...sampleRun('run_1'), idempotencyKey: 'k1' });
        expect((await s.runs.findByIdempotencyKey('k1'))?.value.run.id).toBe('run_1');
        expect(await s.runs.findByIdempotencyKey('nope')).toBeUndefined();
      });
    });

    describe('decisions', () => {
      it('stores decisions with their effect map and filters them', async () => {
        const s = await make();
        await s.decisions.put(sampleDecision('dec_1', 'run_1'));
        await s.decisions.put(
          sampleDecision('dec_2', 'run_2', {
            kind: 'review',
            status: 'resolved',
          } as Partial<Decision>),
        );
        const got = await s.decisions.get('dec_1');
        expect(got?.value.effects).toEqual({ approve: 'advance', reject: 'halt' });
        expect((await s.decisions.list({ runId: 'run_1' })).items).toHaveLength(1);
        expect((await s.decisions.list({ kind: ['approval'] })).items).toHaveLength(1);
      });
      it('enforces optimistic versions', async () => {
        const s = await make();
        const v = await s.decisions.put(sampleDecision('dec_1', 'run_1'));
        await s.decisions.put(v.value, v.version);
        await rejects(h, s.decisions.put(v.value, v.version), VersionConflictError);
      });
    });

    describe('steps, projects, audit, usage', () => {
      it('lists steps by run', async () => {
        const s = await make();
        const step = {
          id: 'step_1',
          runId: 'run_1',
          phaseId: 'p',
          agent: { id: 'agt_1', role: 'dev', backend: 'b' },
          summary: 's',
          status: 'working',
          a2a: { resumed: false },
        } as never;
        await s.steps.put(step);
        expect(await s.steps.listByRun('run_1')).toHaveLength(1);
        expect(await s.steps.listByRun('run_2')).toHaveLength(0);
      });
      it('keeps projects sorted by name', async () => {
        const s = await make();
        await s.projects.put({ id: 'proj_b', name: 'b', createdAt: at, links: {} } as never);
        await s.projects.put({ id: 'proj_a', name: 'a', createdAt: at, links: {} } as never);
        expect((await s.projects.list()).items.map((i) => i.value.name)).toEqual(['a', 'b']);
      });
      it('appends audit entries, newest first, filterable', async () => {
        const s = await make();
        await s.audit.append({
          id: 'aud_1',
          at,
          actor,
          action: 'a',
          subject: { type: 'run', id: 'run_1' },
        });
        await s.audit.append({
          id: 'aud_2',
          at,
          actor,
          action: 'b',
          subject: { type: 'run', id: 'run_1' },
        });
        expect((await s.audit.list()).items.map((e) => e.id)).toEqual(['aud_2', 'aud_1']);
        expect((await s.audit.list({ action: 'a' })).items).toHaveLength(1);
      });
      it('records usage with nullable cost (never estimated)', async () => {
        const s = await make();
        await s.usage.append({
          runId: 'run_1',
          at,
          cost: null,
          usage: [{ unit: 'tokens', quantity: 5 }],
        });
        await s.usage.append({
          runId: 'run_1',
          at,
          cost: { amount: 1.5, currency: 'USD' },
          usage: [],
        });
        const rows = await s.usage.forRun('run_1');
        expect(rows).toHaveLength(2);
        expect(rows[0]?.cost === null).toBe(true);
      });
    });

    describe('artifact catalog', () => {
      const art = (id: string, over: object = {}) =>
        ({
          id,
          runId: 'run_1',
          phaseId: 'p1',
          name: 'a.md',
          type: 'doc',
          mediaType: 'text/markdown',
          size: 1,
          sha256: 'x',
          version: 1,
          status: 'draft',
          producer: actor,
          renditions: [],
          createdAt: at,
          links: {},
          ...over,
        }) as never;
      it('upserts, reads back, lists by run with filters and finds the superseding version', async () => {
        const s = await make();
        await s.artifacts.put(art('art_1'));
        await s.artifacts.put(
          art('art_2', { phaseId: 'p2', type: 'patch', supersedes: 'art_1', version: 2 }),
        );
        await s.artifacts.put(art('art_3', { runId: 'run_2' }));
        await s.artifacts.put(art('art_1', { status: 'superseded' }));
        expect((await s.artifacts.get('art_1'))?.status).toBe('superseded');
        expect(await s.artifacts.get('art_nope')).toBeUndefined();
        expect((await s.artifacts.listByRun('run_1')).map((a) => a.id)).toEqual(['art_1', 'art_2']);
        expect(await s.artifacts.listByRun('run_1', { phaseId: 'p2' })).toHaveLength(1);
        expect(await s.artifacts.listByRun('run_1', { type: 'doc' })).toHaveLength(1);
        expect((await s.artifacts.findSuperseding('art_1'))?.id).toBe('art_2');
        expect(await s.artifacts.findSuperseding('art_2')).toBeUndefined();
      });
    });

    describe('jobs', () => {
      const t0 = new Date('2026-10-03T09:00:00.000Z');
      const iso = (ms: number) => new Date(t0.getTime() + ms).toISOString();
      const job = (s: Store, dueMs: number, over: object = {}) =>
        s.jobs!.enqueue({ kind: 'k', dueAt: iso(dueMs), payload: { n: dueMs }, ...over });

      it('enqueues a pending job and reads it back', async () => {
        const s = await make();
        const j = await s.jobs!.enqueue({
          kind: 'schedule.fire',
          dueAt: iso(0),
          payload: { scheduleId: 'sch_1', fireAt: iso(0) },
          owner: 'schedule:sch_1',
        });
        expect(j.id.startsWith('job_')).toBe(true);
        expect(j).toMatchObject({
          kind: 'schedule.fire',
          status: 'pending',
          attempts: 0,
          owner: 'schedule:sch_1',
          dueAt: iso(0),
          payload: { scheduleId: 'sch_1', fireAt: iso(0) },
        });
        expect(j.leaseUntil).toBeUndefined();
        expect(j.lastError).toBeUndefined();
        expect(j.createdAt).toBeDefined();
        expect(await s.jobs!.get(j.id)).toEqual(j);
        expect(await s.jobs!.get('job_nope')).toBeUndefined();
      });
      it('returns the job holding a dedupe key, and allows a new one once it is final', async () => {
        const s = await make();
        const a = await job(s, 0, { dedupeKey: 'k1' });
        const b = await job(s, 5, { dedupeKey: 'k1' });
        expect(b.id).toBe(a.id);
        expect((await s.jobs!.list()).items).toHaveLength(1);
        await s.jobs!.claimDue(t0, 10, 1000); // claimed is not final: still held
        expect((await job(s, 5, { dedupeKey: 'k1' })).id).toBe(a.id);
        await s.jobs!.complete(a.id);
        const c = await job(s, 5, { dedupeKey: 'k1' });
        expect(c.id === a.id).toBe(false);
        expect(c.status).toBe('pending');
        await s.jobs!.cancel(c.id);
        expect((await job(s, 5, { dedupeKey: 'k1' })).id === c.id).toBe(false);
        // Other keys, and jobs without one, are unaffected.
        expect((await job(s, 0, { dedupeKey: 'k2' })).id === a.id).toBe(false);
        expect((await job(s, 0)).id === (await job(s, 0)).id).toBe(false);
      });
      it('claims only due pending jobs, oldest first, up to the limit', async () => {
        const s = await make();
        const late = await job(s, 5000);
        const c = await job(s, 300);
        const a = await job(s, 100);
        const b = await job(s, 200);
        const claimed = await s.jobs!.claimDue(new Date(iso(1000)), 2, 60_000);
        expect(claimed.map((j) => j.id)).toEqual([a.id, b.id]);
        expect(claimed[0]).toMatchObject({
          status: 'claimed',
          attempts: 1,
          leaseUntil: iso(1000 + 60_000),
        });
        expect((await s.jobs!.get(a.id))?.status).toBe('claimed');
        expect((await s.jobs!.get(c.id))?.status).toBe('pending');
        const rest = await s.jobs!.claimDue(new Date(iso(1000)), 10, 60_000);
        expect(rest.map((j) => j.id)).toEqual([c.id]); // `late` is not due; a, b are claimed
        expect((await s.jobs!.get(late.id))?.status).toBe('pending');
        expect(await s.jobs!.claimDue(new Date(iso(1000)), 0, 60_000)).toHaveLength(0);
      });
      it('treats a job due exactly now as due', async () => {
        const s = await make();
        await job(s, 0);
        expect(await s.jobs!.claimDue(new Date(iso(-1)), 5, 1000)).toHaveLength(0);
        expect(await s.jobs!.claimDue(t0, 5, 1000)).toHaveLength(1);
      });
      it('hands a claimed job out again only after its lease lapses, with attempts + 1', async () => {
        const s = await make();
        const j = await job(s, 0);
        expect(await s.jobs!.claimDue(t0, 5, 1000)).toHaveLength(1);
        expect(await s.jobs!.claimDue(new Date(iso(999)), 5, 1000)).toHaveLength(0);
        const again = await s.jobs!.claimDue(new Date(iso(1000)), 5, 2000);
        expect(again.map((x) => x.id)).toEqual([j.id]);
        expect(again[0]).toMatchObject({ status: 'claimed', attempts: 2, leaseUntil: iso(3000) });
      });
      it('completes a claimed job and never hands it out again', async () => {
        const s = await make();
        const j = await job(s, 0);
        await s.jobs!.complete(j.id); // not claimed yet: nothing happens
        expect((await s.jobs!.get(j.id))?.status).toBe('pending');
        await s.jobs!.claimDue(t0, 5, 1000);
        await s.jobs!.complete(j.id);
        expect((await s.jobs!.get(j.id))?.status).toBe('done');
        expect(await s.jobs!.claimDue(new Date(iso(100_000)), 5, 1000)).toHaveLength(0);
      });
      it('fails a job for good, or puts it back as pending with a new due time', async () => {
        const s = await make();
        const a = await job(s, 0);
        const b = await job(s, 0);
        await s.jobs!.claimDue(t0, 5, 1000);
        await s.jobs!.fail(a.id, 'boom');
        expect(await s.jobs!.get(a.id)).toMatchObject({ status: 'failed', lastError: 'boom' });
        expect(await s.jobs!.claimDue(new Date(iso(100_000)), 5, 1000)).toHaveLength(1); // only b's lease lapsed
        await s.jobs!.fail(b.id, 'later', iso(50_000));
        const got = await s.jobs!.get(b.id);
        expect(got).toMatchObject({
          status: 'pending',
          dueAt: iso(50_000),
          lastError: 'later',
          attempts: 2,
        });
        expect(got?.leaseUntil).toBeUndefined();
        expect(await s.jobs!.claimDue(new Date(iso(49_999)), 5, 1000)).toHaveLength(0);
        const retry = await s.jobs!.claimDue(new Date(iso(50_000)), 5, 1000);
        expect(retry[0]).toMatchObject({ id: b.id, attempts: 3 });
      });
      it('cancels only jobs that are not final, and says whether it changed anything', async () => {
        const s = await make();
        const a = await job(s, 0);
        const b = await job(s, 0);
        expect(await s.jobs!.cancel(a.id)).toBe(true);
        expect((await s.jobs!.get(a.id))?.status).toBe('canceled');
        expect(await s.jobs!.cancel(a.id)).toBe(false);
        expect(await s.jobs!.cancel('job_nope')).toBe(false);
        await s.jobs!.claimDue(t0, 5, 1000);
        expect(await s.jobs!.cancel(b.id)).toBe(true); // a claimed job can be canceled
        const c = await job(s, 0);
        await s.jobs!.claimDue(t0, 5, 1000);
        await s.jobs!.complete(c.id);
        expect(await s.jobs!.cancel(c.id)).toBe(false);
        expect((await s.jobs!.get(c.id))?.status).toBe('done');
        expect(await s.jobs!.claimDue(new Date(iso(100_000)), 5, 1000)).toHaveLength(0);
      });
      it('cancels every non-final job of an owner and counts them', async () => {
        const s = await make();
        const done = await job(s, 0, { owner: 'run:run_1' });
        await s.jobs!.claimDue(t0, 1, 1000);
        await s.jobs!.complete(done.id);
        const a = await job(s, 1, { owner: 'run:run_1' });
        const b = await job(s, 2, { owner: 'run:run_1' });
        await s.jobs!.claimDue(new Date(iso(1)), 1, 1000); // a is claimed, b is pending
        const other = await job(s, 3, { owner: 'run:run_2' });
        const none = await job(s, 4);
        expect(await s.jobs!.cancelByOwner('run:run_1')).toBe(2);
        expect(await s.jobs!.cancelByOwner('run:run_1')).toBe(0);
        expect((await s.jobs!.get(a.id))?.status).toBe('canceled');
        expect((await s.jobs!.get(b.id))?.status).toBe('canceled');
        expect((await s.jobs!.get(done.id))?.status).toBe('done');
        expect((await s.jobs!.get(other.id))?.status).toBe('pending');
        expect((await s.jobs!.get(none.id))?.status).toBe('pending');
      });
      it('lists with filters and pages', async () => {
        const s = await make();
        const a = await job(s, 100, { kind: 'run.wake', owner: 'run:run_1' });
        const b = await job(s, 200, { kind: 'schedule.fire', owner: 'schedule:sch_1' });
        const c = await job(s, 300, { kind: 'schedule.fire', owner: 'schedule:sch_1' });
        await s.jobs!.claimDue(new Date(iso(100)), 1, 1000);
        const ids = (p: { items: { id: string }[] }) => p.items.map((j) => j.id);
        expect(ids(await s.jobs!.list())).toEqual([a.id, b.id, c.id]);
        expect(ids(await s.jobs!.list({ owner: 'schedule:sch_1' }))).toEqual([b.id, c.id]);
        expect(ids(await s.jobs!.list({ kind: 'run.wake' }))).toEqual([a.id]);
        expect(ids(await s.jobs!.list({ status: ['claimed'] }))).toEqual([a.id]);
        expect(ids(await s.jobs!.list({ status: ['pending', 'done'] }))).toEqual([b.id, c.id]);
        expect(ids(await s.jobs!.list({ kind: 'schedule.fire', status: ['claimed'] }))).toEqual([]);
        const p1 = await s.jobs!.list({ limit: 2 });
        expect(ids(p1)).toEqual([a.id, b.id]);
        expect(p1.nextCursor).toBeDefined();
        const p2 = await s.jobs!.list({
          limit: 2,
          ...(p1.nextCursor ? { cursor: p1.nextCursor } : {}),
        });
        expect(ids(p2)).toEqual([c.id]);
        expect(p2.nextCursor).toBeUndefined();
      });
      it('stores a time given in another ISO form as UTC with milliseconds, and refuses what is not a time', async () => {
        const s = await make();
        const j = await s.jobs!.enqueue({
          kind: 'k',
          dueAt: '2026-01-01T05:30:00+05:30',
          payload: {},
        });
        expect(j.dueAt).toBe('2026-01-01T00:00:00.000Z');
        expect(await s.jobs!.claimDue(new Date('2026-01-01T00:00:00.000Z'), 5, 1000)).toHaveLength(
          1,
        );
        await expect(s.jobs!.enqueue({ kind: 'k', dueAt: 'soon', payload: {} })).rejects.toThrow(
          RangeError,
        );
      });
      it('never hands the same job to two concurrent claimers', async () => {
        const s = await make();
        for (let i = 0; i < 20; i++) await job(s, i);
        const now = new Date(iso(1000));
        const got = await Promise.all(
          Array.from({ length: 4 }, () => s.jobs!.claimDue(now, 6, 60_000)),
        );
        const ids = got.flat().map((j) => j.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toHaveLength(20);
        expect(got.every((g) => g.length <= 6)).toBe(true);
      });
      it('rolls back with the transaction', async () => {
        const s = await make();
        const keep = await job(s, 0, { dedupeKey: 'keep' });
        await rejects(
          h,
          s.transaction(async (tx) => {
            await job(tx, 0, { dedupeKey: 'gone' });
            await tx.jobs!.cancel(keep.id);
            await tx.jobs!.claimDue(t0, 5, 1000);
            throw new Error('boom3');
          }),
          'boom3',
        );
        expect((await s.jobs!.list()).items.map((j) => j.id)).toEqual([keep.id]);
        expect(await s.jobs!.get(keep.id)).toEqual(keep);
        await s.transaction(async (tx) => {
          await job(tx, 0, { dedupeKey: 'kept' });
        });
        expect((await s.jobs!.list()).items).toHaveLength(2);
      });
    });

    describe('schedules', () => {
      it('creates, reads back and versions', async () => {
        const s = await make();
        const v1 = await s.schedules!.put(sampleSchedule('sch_1'));
        expect(v1.version).toBe(1);
        expect((await s.schedules!.get('sch_1'))?.value.name).toBe('Schedule sch_1');
        const v2 = await s.schedules!.put({ ...v1.value, name: 'Renamed' }, v1.version);
        expect(v2.version).toBe(2);
        expect((await s.schedules!.get('sch_1'))?.value.name).toBe('Renamed');
        expect(await s.schedules!.get('sch_nope')).toBeUndefined();
      });
      it('rejects creating twice and stale versions (optimistic concurrency)', async () => {
        const s = await make();
        const v1 = await s.schedules!.put(sampleSchedule('sch_1'));
        await rejects(h, s.schedules!.put(sampleSchedule('sch_1')), VersionConflictError);
        await rejects(h, s.schedules!.put(sampleSchedule('sch_2'), 1), VersionConflictError);
        await s.schedules!.put(v1.value, v1.version);
        await rejects(h, s.schedules!.put(v1.value, v1.version), VersionConflictError);
      });
      it('does not alias stored data', async () => {
        const s = await make();
        const v = await s.schedules!.put(sampleSchedule('sch_1'));
        v.value.name = 'mutated';
        expect((await s.schedules!.get('sch_1'))?.value.name).toBe('Schedule sch_1');
      });
      it('filters by status, project and pack, and pages', async () => {
        const s = await make();
        await s.schedules!.put(sampleSchedule('sch_1'));
        await s.schedules!.put(
          sampleSchedule('sch_2', { status: 'paused', projectId: 'proj_a' as never }),
        );
        await s.schedules!.put(
          sampleSchedule('sch_3', { pack: { id: 'pack_b' as never, pin: 'latest' } }),
        );
        const ids = (p: { items: { value: Schedule }[] }) => p.items.map((i) => i.value.id);
        expect(ids(await s.schedules!.list())).toEqual(['sch_1', 'sch_2', 'sch_3']);
        expect(ids(await s.schedules!.list({ status: ['paused'] }))).toEqual(['sch_2']);
        expect(ids(await s.schedules!.list({ status: ['active', 'paused'] }))).toHaveLength(3);
        expect(ids(await s.schedules!.list({ projectId: 'proj_a' }))).toEqual(['sch_2']);
        expect(ids(await s.schedules!.list({ packId: 'pack_b' }))).toEqual(['sch_3']);
        expect(ids(await s.schedules!.list({ packId: 'pack_a', status: ['active'] }))).toEqual([
          'sch_1',
        ]);
        const p1 = await s.schedules!.list({ limit: 2 });
        expect(ids(p1)).toEqual(['sch_1', 'sch_2']);
        expect(p1.nextCursor).toBeDefined();
        const p2 = await s.schedules!.list({
          limit: 2,
          ...(p1.nextCursor ? { cursor: p1.nextCursor } : {}),
        });
        expect(ids(p2)).toEqual(['sch_3']);
      });
      it('deletes and says whether anything was there', async () => {
        const s = await make();
        await s.schedules!.put(sampleSchedule('sch_1'));
        expect(await s.schedules!.delete('sch_1')).toBe(true);
        expect(await s.schedules!.get('sch_1')).toBeUndefined();
        expect(await s.schedules!.delete('sch_1')).toBe(false);
        const again = await s.schedules!.put(sampleSchedule('sch_1')); // a deleted id can be created again
        expect(again.version).toBe(1);
      });
      it('rolls back with the transaction', async () => {
        const s = await make();
        await s.schedules!.put(sampleSchedule('sch_keep'));
        await rejects(
          h,
          s.transaction(async (tx) => {
            await tx.schedules!.put(sampleSchedule('sch_new'));
            await tx.schedules!.delete('sch_keep');
            throw new Error('boom4');
          }),
          'boom4',
        );
        expect(await s.schedules!.get('sch_new')).toBeUndefined();
        expect(await s.schedules!.get('sch_keep')).toBeDefined();
      });
    });

    describe('quotas', () => {
      it('counts runs by status and lists the oldest first, for the queue', async () => {
        const s = await make();
        await s.runs.put(
          sampleRun('run_q1', { status: 'queued', createdAt: '2026-10-03T00:00:01.000Z' }),
        );
        await s.runs.put(
          sampleRun('run_q2', { status: 'queued', createdAt: '2026-10-03T00:00:02.000Z' }),
        );
        await s.runs.put(sampleRun('run_r1', { status: 'running' }));
        expect(await s.runs.count(['queued'])).toBe(2);
        expect(await s.runs.count(['queued', 'running'])).toBe(3);
        expect(await s.runs.count([])).toBe(0);
        const oldest = await s.runs.list({ status: ['queued'], oldestFirst: true, limit: 1 });
        expect(oldest.items.map((i) => i.value.run.id)).toEqual(['run_q1']);
      });

      it('keeps the limits set for the organisation, replacing them as a whole', async () => {
        const s = await make();
        expect(await s.quotas.get()).toBeUndefined();
        await s.quotas.put({ concurrentRuns: 5, runners: null }, at, 'u_admin');
        expect(await s.quotas.get()).toEqual({
          overrides: { concurrentRuns: 5, runners: null },
          updatedAt: at,
          updatedBy: 'u_admin',
        });
        await s.quotas.put({ storageBytes: 10 }, at);
        expect((await s.quotas.get())?.overrides).toEqual({ storageBytes: 10 });
      });

      it('adds to counters without going below zero, and rolls them back with a failed transaction', async () => {
        const s = await make();
        expect(await s.counters.get('runs.day:x')).toBe(0);
        expect(await s.counters.add('runs.day:x', 2)).toBe(2);
        expect(await s.counters.add('runs.day:x', -5)).toBe(0);
        await s.counters.add('runs.day:x', 3);
        await rejects(
          h,
          s.transaction(async (tx) => {
            await tx.counters.lock();
            await tx.counters.add('runs.day:x', 10);
            throw new Error('boom');
          }),
          'boom',
        );
        expect(await s.counters.get('runs.day:x')).toBe(3);
      });

      it('keeps the storage total as artifacts are added and replaced', async () => {
        const s = await make();
        const art = (id: string, size: number) => ({
          id,
          runId: 'run_1',
          name: 'a',
          type: 't',
          mediaType: 'm',
          size,
          sha256: 'x',
          version: 1,
          status: 'draft',
          createdAt: at,
          producer: actor,
          links: {},
        });
        await s.artifacts.put(art('art_s1', 100) as never);
        await s.artifacts.put(art('art_s2', 50) as never);
        await s.artifacts.put(art('art_s1', 30) as never);
        expect(await s.counters.get('storage.bytes')).toBe(80);
      });
    });

    describe('transactions', () => {
      it('commits on success and rolls back everything on failure', async () => {
        const s = await make();
        await s.transaction(async (tx) => {
          await tx.runs.put(sampleRun('run_ok'));
        });
        expect(await s.runs.get('run_ok')).toBeDefined();
        await rejects(
          h,
          s.transaction(async (tx) => {
            await tx.runs.put(sampleRun('run_bad'));
            await tx.audit.append({
              id: 'aud_x',
              at,
              actor,
              action: 'x',
              subject: { type: 'run', id: 'run_bad' },
            });
            throw new Error('boom');
          }),
          'boom',
        );
        expect(await s.runs.get('run_bad')).toBeUndefined();
        expect((await s.audit.list({ action: 'x' })).items).toHaveLength(0);
        await rejects(
          h,
          s.transaction(async (tx) => {
            await tx.artifacts.put({
              id: 'art_rb',
              runId: 'run_1',
              name: 'a',
              type: 't',
              mediaType: 'm',
              size: 1,
              sha256: 'x',
              version: 1,
              status: 'draft',
              producer: actor,
              renditions: [],
              createdAt: at,
              links: {},
            } as never);
            throw new Error('boom2');
          }),
          'boom2',
        );
        expect(await s.artifacts.get('art_rb')).toBeUndefined();
      });
    });
  });
}

/** Every `EventLog` adapter must pass this suite. `make` may accept a retention window to test `410 gone`. */
export function eventLogContract(
  h: Harness,
  make: (opts?: { retain?: number }) => EventLog | Promise<EventLog>,
  opts: { supportsRetention?: boolean } = {},
): void {
  const { describe, it, expect } = h;
  const draft = (type: string, runId?: string) => ({
    type,
    subject: { type: 'run', id: runId ?? 'x' },
    ...(runId ? { runId: runId as Run['id'] } : {}),
    data: {},
  });
  describe('EventLog contract', () => {
    it('assigns strictly increasing cursors and timestamps', async () => {
      const log = await make();
      const a = await log.append(draft('run.created', 'run_1'));
      const b = await log.append(draft('run.updated', 'run_1'));
      expect(Number(b.id)).toBeGreaterThan(Number(a.id));
      expect(a.schema).toBe(1);
      expect(await log.latestCursor()).toBe(b.id);
    });
    it('replays exactly the events after a cursor', async () => {
      const log = await make();
      const a = await log.append(draft('run.created', 'run_1'));
      await log.append(draft('run.updated', 'run_1'));
      await log.append(draft('run.completed', 'run_1'));
      expect((await log.read({ after: a.id })).map((e) => e.type)).toEqual([
        'run.updated',
        'run.completed',
      ]);
      expect((await log.read({ limit: 1 })).map((e) => e.type)).toEqual(['run.created']);
    });
    it('filters by topic with no cross-run leakage', async () => {
      const log = await make();
      await log.append(draft('run.updated', 'run_1'));
      await log.append(draft('run.updated', 'run_2'));
      await log.append({
        type: 'decision.requested',
        subject: { type: 'decision', id: 'dec_1' },
        runId: 'run_1' as Run['id'],
        data: {},
      });
      expect((await log.read({ topics: ['run:run_1'] })).map((e) => e.runId)).toEqual([
        'run_1',
        'run_1',
      ]);
      expect((await log.read({ topics: ['run:run_2'] })).map((e) => e.runId)).toEqual(['run_2']);
      expect((await log.read({ topics: ['inbox'] })).map((e) => e.type)).toEqual([
        'decision.requested',
      ]);
      expect((await log.read({ topics: ['runs'] })).map((e) => e.type)).toEqual([
        'run.updated',
        'run.updated',
      ]);
    });
    it('delivers live events to subscribers until they unsubscribe', async () => {
      const log = await make();
      const seen: string[] = [];
      const off = log.subscribe((e) => seen.push(e.type), ['run:run_1']);
      await log.append(draft('run.created', 'run_1'));
      await log.append(draft('run.created', 'run_2'));
      off();
      await log.append(draft('run.updated', 'run_1'));
      expect(seen).toEqual(['run.created']);
    });
    if (opts.supportsRetention) {
      it('answers a too-old cursor with CursorGoneError', async () => {
        const log = await make({ retain: 3 });
        const first = await log.append(draft('run.created', 'run_1'));
        for (let i = 0; i < 6; i++) await log.append(draft('run.updated', 'run_1'));
        await rejects(h, log.read({ after: first.id }), CursorGoneError);
        expect((await log.read({ after: await log.latestCursor() })).length).toBe(0);
      });
    }
  });
}

/** Every `ArtifactStore` adapter must pass this suite. */
export function artifactStoreContract(
  h: Harness,
  make: () => ArtifactStore | Promise<ArtifactStore>,
): void {
  const { describe, it, expect } = h;
  const enc = (s: string) => new TextEncoder().encode(s);
  const put = (s: ArtifactStore, text: string, over: object = {}) =>
    s.put({
      runId: 'run_1',
      phaseId: 'p1',
      name: 'a.md',
      type: 'doc',
      mediaType: 'text/markdown',
      producer: actor,
      bytes: enc(text),
      ...over,
    });
  describe('ArtifactStore contract', () => {
    it('stores bytes with size and sha256, and reads them back', async () => {
      const s = await make();
      const a = await put(s, 'hello');
      expect(a.size).toBe(5);
      expect(a.sha256).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
      expect(a.version).toBe(1);
      const c = await s.read(a.id);
      expect(new TextDecoder().decode(c?.bytes)).toBe('hello');
      expect(c?.mediaType).toBe('text/markdown');
      expect(await s.get('art_nope')).toBeUndefined();
      expect(await s.read('art_nope')).toBeUndefined();
    });
    it('serves byte ranges and reports the total size', async () => {
      const s = await make();
      const a = await put(s, '0123456789');
      const c = await s.read(a.id, { start: 2, end: 5 });
      expect(new TextDecoder().decode(c?.bytes)).toBe('2345');
      expect(c?.size).toBe(10);
      expect(c?.range).toEqual({ start: 2, end: 5 });
      expect(new TextDecoder().decode((await s.read(a.id, { start: 8, end: 99 }))?.bytes)).toBe(
        '89',
      );
    });
    it('keeps a version chain and marks superseded versions', async () => {
      const s = await make();
      const v1 = await put(s, 'v1');
      const v2 = await put(s, 'v2', { supersedes: v1.id });
      expect(v2.version).toBe(2);
      expect(v2.supersedes).toBe(v1.id);
      expect((await s.get(v1.id))?.status).toBe('superseded');
      expect((await s.versions(v2.id)).map((a) => a.version)).toEqual([1, 2]);
      expect((await s.versions(v1.id)).map((a) => a.version)).toEqual([1, 2]);
    });
    it('lists by run with filters and updates status', async () => {
      const s = await make();
      const a = await put(s, 'a');
      await put(s, 'b', { phaseId: 'p2', type: 'patch' });
      await put(s, 'c', { runId: 'run_2' });
      expect(await s.listByRun('run_1')).toHaveLength(2);
      expect(await s.listByRun('run_1', { phaseId: 'p2' })).toHaveLength(1);
      expect(await s.listByRun('run_1', { type: 'doc' })).toHaveLength(1);
      expect((await s.setStatus(a.id, 'final')).status).toBe('final');
    });
    it('stores identical bytes once but as separate artifacts', async () => {
      const s = await make();
      const a = await put(s, 'same');
      const b = await put(s, 'same');
      expect(a.id === b.id).toBe(false);
      expect(a.sha256).toBe(b.sha256);
    });
    const chunks = async function* (...parts: string[]) {
      for (const p of parts) yield enc(p);
    };
    const putStream = (s: ArtifactStore, stream: AsyncIterable<Uint8Array>, over: object = {}) =>
      s.putStream({
        runId: 'run_1',
        name: 's.txt',
        type: 'input',
        mediaType: 'text/plain',
        producer: actor,
        stream,
        ...over,
      });
    it('stores a stream of chunks like the same bytes put at once', async () => {
      const s = await make();
      const a = await putStream(s, chunks('hel', 'lo'));
      expect(a.size).toBe(5);
      expect(a.sha256).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
      expect(new TextDecoder().decode((await s.read(a.id))?.bytes)).toBe('hello');
      const ok = await putStream(s, chunks('hello'), {
        expectedSha256: '2CF24DBA5FB0A30E26E83B2AC5B9E29E1B161E5C1FA7425E73043362938B9824',
      });
      expect(ok.sha256).toBe(a.sha256);
    });
    it('records nothing for a stream that is too large, empty or does not match its digest', async () => {
      const s = await make();
      await expect(putStream(s, chunks('hel', 'lo'), { maxBytes: 4 })).rejects.toThrow();
      await expect(putStream(s, chunks(), { rejectEmpty: true })).rejects.toThrow();
      await expect(putStream(s, chunks('hello'), { expectedSha256: '00' })).rejects.toThrow();
      expect(await s.listByRun('run_1')).toHaveLength(0);
      expect((await putStream(s, chunks())).size).toBe(0);
    });
  });
}
