import type { MemoryRecord, OrgId, Pack, Run } from '@kramahq/contract';
import {
  VersionConflictError,
  type ArtifactStore,
  type AuditBlobs,
  type AuditLedger,
  type EventLog,
  type MemoryStore,
  type OrgScoped,
  type PackRepository,
  type Store,
  type TenantStore,
  type Transcript,
} from '../ports/index.js';
import { sampleRun, sampleSchedule, type Harness } from './contracts.js';

/** The two organisations the isolation suites use. Neither is `org_local`, so an adapter cannot pass by holding only that. */
export const ORG_A = 'org_isolationA' satisfies OrgId;
export const ORG_B = 'org_isolationB' satisfies OrgId;

const at = '2026-10-03T09:00:00.000Z';
const actor = { type: 'user', id: 'u1', name: 'U1' } as const;

const notAnOrg = (h: Harness, root: OrgScoped<unknown>) => {
  for (const bad of ['', 'run_1', 'org_', 'org_../x'])
    h.expect(() => root.forOrg(bad as OrgId)).toThrow();
};

/**
 * What every `TenantStore` must guarantee (ADR-0036): what one organisation writes, another can neither read, list,
 * find, change, cancel nor delete, through any repository.
 */
export function storeIsolationContract(
  h: Harness,
  make: () => TenantStore | Promise<TenantStore>,
): void {
  const { describe, it, expect } = h;
  const two = async (): Promise<[Store, Store]> => {
    const root = await make();
    return [root.forOrg(ORG_A), root.forOrg(ORG_B)];
  };
  describe('Store isolation between organisations', () => {
    it('refuses anything that is not an organisation id', async () => {
      notAnOrg(h, await make());
    });
    it('keeps runs apart: get, list, idempotency key and versioned writes', async () => {
      const [a, b] = await two();
      const v = await a.runs.put({ ...sampleRun('run_iso1'), idempotencyKey: 'k1' });
      expect(await b.runs.get('run_iso1')).toBeUndefined();
      expect((await b.runs.list()).items).toHaveLength(0);
      expect(await b.runs.findByIdempotencyKey('k1')).toBeUndefined();
      await expect(b.runs.put(v.value, v.version)).rejects.toThrow(VersionConflictError);
      expect((await a.runs.get('run_iso1'))?.version).toBe(1);
      expect((await a.runs.list()).items).toHaveLength(1);
    });
    it('keeps decisions, steps, projects, audit and usage apart', async () => {
      const [a, b] = await two();
      await a.runs.put(sampleRun('run_iso2'));
      await a.decisions.put({
        decision: {
          id: 'dec_iso1',
          kind: 'approval',
          runId: 'run_iso2',
          title: 'Approve',
          question: 'Ok?',
          options: [{ id: 'approve', label: 'Approve', style: 'primary' }],
          status: 'pending',
          createdAt: at,
          links: {},
        },
        effects: {},
      } as never);
      await a.steps.put({
        id: 'step_iso1',
        runId: 'run_iso2',
        phaseId: 'p',
        agent: { id: 'agt_1', role: 'dev', backend: 'b' },
        summary: 's',
        status: 'working',
        a2a: { resumed: false },
      } as never);
      await a.projects.put({ id: 'proj_iso1', name: 'p', createdAt: at, links: {} } as never);
      await a.audit.append({
        id: 'aud_iso1',
        at,
        actor,
        action: 'x',
        subject: { type: 'run', id: 'run_iso2' },
      });
      await a.usage.append({ runId: 'run_iso2', at, cost: null, usage: [] });

      expect(await b.decisions.get('dec_iso1')).toBeUndefined();
      expect((await b.decisions.list({ runId: 'run_iso2' })).items).toHaveLength(0);
      expect(await b.steps.get('step_iso1')).toBeUndefined();
      expect(await b.steps.listByRun('run_iso2')).toHaveLength(0);
      expect(await b.projects.get('proj_iso1')).toBeUndefined();
      expect((await b.projects.list()).items).toHaveLength(0);
      expect((await b.audit.list()).items).toHaveLength(0);
      expect(await b.usage.forRun('run_iso2')).toHaveLength(0);

      expect((await a.decisions.list()).items).toHaveLength(1);
      expect(await a.steps.listByRun('run_iso2')).toHaveLength(1);
      expect((await a.audit.list()).items).toHaveLength(1);
      expect(await a.usage.forRun('run_iso2')).toHaveLength(1);
    });
    it('keeps the artifact catalogue apart', async () => {
      const [a, b] = await two();
      const art = (id: string, over: object = {}) =>
        ({
          id,
          runId: 'run_iso3',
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
      await a.artifacts.put(art('art_iso1'));
      await a.artifacts.put(art('art_iso2', { supersedes: 'art_iso1', version: 2 }));
      expect(await b.artifacts.get('art_iso1')).toBeUndefined();
      expect(await b.artifacts.listByRun('run_iso3')).toHaveLength(0);
      expect(await b.artifacts.findSuperseding('art_iso1')).toBeUndefined();
      expect((await a.artifacts.findSuperseding('art_iso1'))?.id).toBe('art_iso2');
    });
    it('keeps schedules apart, and one organisation cannot delete another’s', async () => {
      const [a, b] = await two();
      if (!a.schedules || !b.schedules) return;
      await a.schedules.put(sampleSchedule('sch_iso1'));
      expect(await b.schedules.get('sch_iso1')).toBeUndefined();
      expect((await b.schedules.list()).items).toHaveLength(0);
      expect(await b.schedules.delete('sch_iso1')).toBe(false);
      expect((await a.schedules.get('sch_iso1'))?.value.id).toBe('sch_iso1');
    });
    it('keeps job queues apart: claim, read, cancel and de-duplication', async () => {
      const [a, b] = await two();
      if (!a.jobs || !b.jobs) return;
      const job = await a.jobs.enqueue({
        kind: 'k',
        dueAt: at,
        payload: {},
        owner: 'run:run_iso4',
        dedupeKey: 'd1',
      });
      expect(await b.jobs.get(job.id)).toBeUndefined();
      expect((await b.jobs.list()).items).toHaveLength(0);
      expect(await b.jobs.cancel(job.id)).toBe(false);
      expect(await b.jobs.cancelByOwner('run:run_iso4')).toBe(0);
      expect(await b.jobs.claimDue(new Date('2027-01-01T00:00:00.000Z'), 10, 1000)).toHaveLength(0);
      const other = await b.jobs.enqueue({ kind: 'k', dueAt: at, payload: {}, dedupeKey: 'd1' });
      expect(other.id).not.toBe(job.id);
      expect((await a.jobs.get(job.id))?.status).toBe('pending');
    });
    it('keeps a transaction inside its organisation', async () => {
      const [a, b] = await two();
      await a.runs.put(sampleRun('run_iso5'));
      const seen = await b.transaction(async (tx) => tx.runs.get('run_iso5'));
      expect(seen).toBeUndefined();
      await expect(
        b.transaction(async (tx) => {
          await tx.runs.put(sampleRun('run_iso6'));
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect(await b.runs.get('run_iso6')).toBeUndefined();
      expect(await a.runs.get('run_iso6')).toBeUndefined();
    });
  });
}

/** What every `EventLog` root must guarantee: one organisation's events are not read, counted or delivered in another. */
export function eventLogIsolationContract(
  h: Harness,
  make: () => OrgScoped<EventLog> | Promise<OrgScoped<EventLog>>,
): void {
  const { describe, it, expect } = h;
  describe('EventLog isolation between organisations', () => {
    it('does not show, count or deliver one organisation’s events to another', async () => {
      const root = await make();
      notAnOrg(h, root);
      const [a, b] = [root.forOrg(ORG_A), root.forOrg(ORG_B)];
      const seen: string[] = [];
      const off = b.subscribe((e) => seen.push(e.type));
      await a.append({
        type: 'run.created',
        subject: { type: 'run', id: 'run_iso1' },
        runId: 'run_iso1' as Run['id'],
        data: {},
      });
      off();
      expect(await b.read()).toHaveLength(0);
      expect(await b.read({ topics: ['run:run_iso1'] })).toHaveLength(0);
      expect(await b.latestCursor()).toBeUndefined();
      expect(seen).toEqual([]);
      expect(await a.read()).toHaveLength(1);
    });
  });
}

/** What every `ArtifactStore` root must guarantee: one organisation's artifacts cannot be read, listed or changed in another. */
export function artifactStoreIsolationContract(
  h: Harness,
  make: () => OrgScoped<ArtifactStore> | Promise<OrgScoped<ArtifactStore>>,
): void {
  const { describe, it, expect } = h;
  describe('ArtifactStore isolation between organisations', () => {
    it('does not read, list, version, supersede or change another organisation’s artifact', async () => {
      const root = await make();
      notAnOrg(h, root);
      const [a, b] = [root.forOrg(ORG_A), root.forOrg(ORG_B)];
      const put = (s: ArtifactStore, over: object = {}) =>
        s.put({
          runId: 'run_iso1',
          name: 'a.md',
          type: 'doc',
          mediaType: 'text/markdown',
          producer: actor,
          bytes: new TextEncoder().encode('secret of A'),
          ...over,
        });
      const art = await put(a);
      expect(await b.get(art.id)).toBeUndefined();
      expect(await b.read(art.id)).toBeUndefined();
      expect(await b.versions(art.id)).toEqual([]);
      expect(await b.listByRun('run_iso1')).toHaveLength(0);
      await expect(b.setStatus(art.id, 'final')).rejects.toThrow();
      await expect(put(b, { supersedes: art.id })).rejects.toThrow();
      expect((await a.get(art.id))?.status).toBe('draft');
      expect(await a.listByRun('run_iso1')).toHaveLength(1);
    });
  });
}

/** What every `AuditLedger` root must guarantee: chains, heads and live records are per organisation (ADR-0036). */
export function auditLedgerIsolationContract(
  h: Harness,
  make: () => OrgScoped<AuditLedger> | Promise<OrgScoped<AuditLedger>>,
): void {
  const { describe, it, expect } = h;
  describe('AuditLedger isolation between organisations', () => {
    it('keeps each organisation’s chains, heads, duplicates and subscribers apart', async () => {
      const root = await make();
      notAnOrg(h, root);
      const [a, b] = [root.forOrg(ORG_A), root.forOrg(ORG_B)];
      const seen: number[] = [];
      const off = b.subscribe((r) => seen.push(r.seq));
      const draft = {
        chain: 'control',
        actor: { type: 'user' as const, id: 'u1' },
        kind: 'run.created',
        source: 'api' as const,
        sourceEventId: 'e1',
      };
      await a.append(draft);
      off();
      expect(await b.read('control')).toHaveLength(0);
      expect(await b.head('control')).toBeUndefined();
      expect(await b.chains()).toEqual([]);
      expect(seen).toEqual([]);
      // The same sender id in another organisation is another record, starting its own chain.
      const other = await b.append(draft);
      expect(other.duplicate).toBe(false);
      expect(other.record.seq).toBe(1);
      expect(await a.read('control')).toHaveLength(1);
    });
  });
}

/**
 * What every `AuditBlobs` root must guarantee: a body stored for one organisation is not there for another, and the same
 * bytes stored by both are two bodies, one in each.
 */
export function auditBlobsIsolationContract(
  h: Harness,
  make: () => OrgScoped<AuditBlobs> | Promise<OrgScoped<AuditBlobs>>,
): void {
  const { describe, it, expect } = h;
  describe('AuditBlobs isolation between organisations', () => {
    it('does not hand one organisation’s body to another', async () => {
      const root = await make();
      notAnOrg(h, root);
      const ref = await root.forOrg(ORG_A).put(new TextEncoder().encode('body of A'), 'text/plain');
      expect(await root.forOrg(ORG_B).has(ref.sha256)).toBe(false);
      expect(await root.forOrg(ORG_B).get(ref.sha256)).toBeUndefined();
      expect(await root.forOrg(ORG_A).has(ref.sha256)).toBe(true);
    });
    it('keeps identical content in two organisations as two bodies, each addressed in its own organisation', async () => {
      const root = await make();
      const same = new TextEncoder().encode('the very same bytes');
      const a = await root.forOrg(ORG_A).put(same, 'text/plain');
      expect(await root.forOrg(ORG_B).has(a.sha256)).toBe(false);
      const b = await root.forOrg(ORG_B).put(same, 'text/plain');
      expect(b.sha256).toBe(a.sha256); // the address is the content's hash; where it is looked up is per organisation
      expect(await root.forOrg(ORG_A).has(a.sha256)).toBe(true);
      expect(await root.forOrg(ORG_B).has(a.sha256)).toBe(true);
      expect(new TextDecoder().decode(await root.forOrg(ORG_B).get(a.sha256))).toBe(
        'the very same bytes',
      );
    });
  });
}

/**
 * What every `Transcript` root must guarantee: what is recorded for a run lands in the audit ledger and blob store of its
 * organisation only. `make` gives the roots the transcript writes to, so the suite can look at them.
 */
export function transcriptIsolationContract(
  h: Harness,
  make: () =>
    | {
        transcript: OrgScoped<Transcript>;
        ledger: OrgScoped<AuditLedger>;
        blobs: OrgScoped<AuditBlobs>;
      }
    | Promise<{
        transcript: OrgScoped<Transcript>;
        ledger: OrgScoped<AuditLedger>;
        blobs: OrgScoped<AuditBlobs>;
      }>,
): void {
  const { describe, it, expect } = h;
  describe('Transcript isolation between organisations', () => {
    it('records a run in its own organisation’s chain and blobs, and in no other’s', async () => {
      const { transcript, ledger, blobs } = await make();
      notAnOrg(h, transcript);
      const a = transcript.forOrg(ORG_A);
      const big = 'x'.repeat(40_000); // too large to stay inline: it goes to the blob store
      await a.record({
        runId: 'run_iso1',
        actor: { type: 'user', id: 'u1' },
        kind: 'message.user',
        source: 'api',
        sourceEventId: 'e1',
        payload: { text: 'hello from A', big },
      });
      await a.closeRun('run_iso1');
      const mine = await ledger.forOrg(ORG_A).read('run:run_iso1');
      expect(mine.length).toBeGreaterThan(0);
      expect(await ledger.forOrg(ORG_B).read('run:run_iso1')).toHaveLength(0);
      expect(await ledger.forOrg(ORG_B).chains()).toEqual([]);
      const blob = mine.find((r) => r.blob)?.blob;
      expect(blob).toBeDefined();
      expect(await blobs.forOrg(ORG_A).has(blob!.sha256)).toBe(true);
      expect(await blobs.forOrg(ORG_B).has(blob!.sha256)).toBe(false);
      // The same run id and sender id in another organisation is another run with a record of its own.
      const b = transcript.forOrg(ORG_B);
      await b.record({
        runId: 'run_iso1',
        actor: { type: 'user', id: 'u2' },
        kind: 'message.user',
        source: 'api',
        sourceEventId: 'e1',
        payload: { text: 'hello from B' },
      });
      expect(await ledger.forOrg(ORG_B).read('run:run_iso1')).toHaveLength(1);
      expect(
        JSON.stringify(await ledger.forOrg(ORG_B).read('run:run_iso1')).includes('hello from A'),
      ).toBe(false);
    });
  });
}

/**
 * What every `PackRepository` root must guarantee: a pack installed in one organisation is not found, listed or pinned in
 * another. `install` puts a pack in one organisation; packs that ship with the build may be in every one of them, so the
 * suite looks only at the one it installed.
 */
export function packRepositoryIsolationContract(
  h: Harness,
  make: () =>
    | { root: OrgScoped<PackRepository>; install(orgId: OrgId, pack: Pack): void | Promise<void> }
    | Promise<{
        root: OrgScoped<PackRepository>;
        install(orgId: OrgId, pack: Pack): void | Promise<void>;
      }>,
  pack: Pack,
): void {
  const { describe, it, expect } = h;
  describe('PackRepository isolation between organisations', () => {
    it('does not find or list another organisation’s pack, at any pinned version', async () => {
      const { root, install } = await make();
      notAnOrg(h, root);
      await install(ORG_A, pack);
      expect((await root.forOrg(ORG_A).get(pack.id))?.id).toBe(pack.id);
      expect(await root.forOrg(ORG_B).get(pack.id)).toBeUndefined();
      expect(await root.forOrg(ORG_B).get(pack.id, pack.source.sha)).toBeUndefined();
      expect((await root.forOrg(ORG_B).list()).some((p) => p.id === pack.id)).toBe(false);
      expect((await root.forOrg(ORG_A).list()).some((p) => p.id === pack.id)).toBe(true);
    });
  });
}

/** What every `MemoryStore` root must guarantee: one organisation's memory is not found in another. */
export function memoryStoreIsolationContract(
  h: Harness,
  make: () => OrgScoped<MemoryStore> | Promise<OrgScoped<MemoryStore>>,
  record: MemoryRecord,
): void {
  const { describe, it, expect } = h;
  describe('MemoryStore isolation between organisations', () => {
    it('does not find, search or overwrite another organisation’s memory', async () => {
      const root = await make();
      notAnOrg(h, root);
      const [a, b] = [root.forOrg(ORG_A), root.forOrg(ORG_B)];
      const v = await a.put(record);
      expect(await b.get(record.id)).toBeUndefined();
      expect((await b.search({})).items).toHaveLength(0);
      await expect(b.put(record, v.version)).rejects.toThrow(VersionConflictError);
      expect((await a.search({})).items).toHaveLength(1);
    });
  });
}
