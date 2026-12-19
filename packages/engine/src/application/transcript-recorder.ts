import type { AuditActor } from '@kramahq/contract';
import { Redactor } from '../domain/redactor.js';
import type { OrgId } from '@kramahq/contract';
import type {
  AuditBlobs,
  AuditLedger,
  OrgScoped,
  Transcript,
  TranscriptWrite,
} from '../ports/index.js';
import { AuditWriter } from './audit-writer.js';
import { SEAL_KIND } from './audit-export.js';
import { perOrg } from './tenancy.js';

export interface TranscriptStats {
  written: number;
  duplicates: number;
  redacted: number;
  failed: number;
}

export interface TranscriptRecorderOptions {
  writer: AuditWriter;
  redactor?: Redactor;
  /** Throw when a record cannot be written, instead of counting it and carrying on. Default false. */
  strict?: boolean;
  onError?: (e: unknown, where: string) => void;
}

interface AgentSeen {
  role?: string;
  expectsSink: boolean;
  sinkEvents: number;
  streamEvents: number;
  activity: number;
  started: Set<string>;
  ended: Set<string>;
}

interface RunState extends TranscriptStats {
  agents: Map<string, AgentSeen>;
}

const SYSTEM: AuditActor = { type: 'system', id: 'krama-capture' };

/**
 * Writes a run's transcript to the audit ledger: redact first, then write, then return (so the caller shows the thing
 * only after it is on record). Remembers what it saw per agent so that, when the run closes, it can say where the record
 * has holes: an agent that was meant to report to the sink and never did, a start with no end, records that could not
 * be written. Silence is a finding, not an assumption.
 */
export class TranscriptRecorder implements Transcript {
  readonly redactor: Redactor;
  readonly stats: TranscriptStats = { written: 0, duplicates: 0, redacted: 0, failed: 0 };
  private readonly runs = new Map<string, RunState>();
  /** The last write queued for each run. Writes to one run go in the order they were asked for, whoever waits. */
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly o: TranscriptRecorderOptions) {
    this.redactor = o.redactor ?? new Redactor();
  }

  private run(runId: string): RunState {
    let r = this.runs.get(runId);
    if (!r) {
      r = { written: 0, duplicates: 0, redacted: 0, failed: 0, agents: new Map() };
      this.runs.set(runId, r);
    }
    return r;
  }

  private agent(runId: string, id: string, role?: string): AgentSeen {
    const run = this.run(runId);
    let a = run.agents.get(id);
    if (!a) {
      a = {
        expectsSink: false,
        sinkEvents: 0,
        streamEvents: 0,
        activity: 0,
        started: new Set(),
        ended: new Set(),
      };
      run.agents.set(id, a);
    }
    if (role && !a.role) a.role = role;
    return a;
  }

  expectSink(runId: string, agent: { id: string; role?: string }): void {
    this.agent(runId, agent.id, agent.role).expectsSink = true;
  }

  noteActivity(runId: string, agentId: string): void {
    this.agent(runId, agentId).activity++;
  }

  /**
   * Queues the write behind the run's earlier ones. A caller that must not run ahead of the record awaits the result; one
   * that only wants it recorded (the gateway tap, which must not slow a stream) need not, and still gets the order.
   */
  record(w: TranscriptWrite): Promise<void> {
    const prior = this.tails.get(w.runId) ?? Promise.resolve();
    const next = prior.then(() => this.recordNow(w));
    this.tails.set(
      w.runId,
      next.catch(() => undefined),
    );
    return next;
  }

  private async recordNow(w: TranscriptWrite): Promise<void> {
    const run = this.run(w.runId);
    if (w.observe) {
      const a = this.agent(w.runId, w.observe.agentId, w.observe.role);
      if (w.observe.channel === 'sink') a.sinkEvents++;
      else a.streamEvents++;
      const t = w.observe.traceId ?? '';
      if (w.observe.lifecycle === 'started') a.started.add(t);
      if (w.observe.lifecycle === 'finished' || w.observe.lifecycle === 'error') a.ended.add(t);
    }
    await this.write(`run:${w.runId}`, w, run);
  }

  async recordControl(w: Omit<TranscriptWrite, 'runId'> & { runId?: string }): Promise<void> {
    await this.write('control', w, undefined);
  }

  private async write(
    chain: string,
    w: Omit<TranscriptWrite, 'runId'> & { runId?: string },
    run: RunState | undefined,
  ): Promise<void> {
    try {
      const body = this.redactor.redact({ payload: w.payload, correlation: w.correlation });
      const res = await this.o.writer.write({
        chain,
        actor: w.actor,
        kind: w.kind,
        source: w.source,
        ...(w.at ? { at: w.at } : {}),
        ...(w.runId ? { runId: w.runId } : {}),
        ...(w.phaseId ? { phaseId: w.phaseId } : {}),
        ...(w.stepId ? { stepId: w.stepId } : {}),
        ...(w.decisionId ? { decisionId: w.decisionId } : {}),
        ...(w.sourceEventId !== undefined ? { sourceEventId: w.sourceEventId } : {}),
        ...(body.value.correlation ? { correlation: body.value.correlation } : {}),
        ...(body.value.payload !== undefined ? { payload: body.value.payload } : {}),
        ...(body.rules.length ? { redaction: { applied: true, rules: body.rules } } : {}),
      });
      for (const s of run ? [this.stats, run] : [this.stats]) {
        if (res.duplicate) s.duplicates++;
        else s.written++;
        if (body.rules.length && !res.duplicate) s.redacted++;
      }
    } catch (e) {
      for (const s of run ? [this.stats, run] : [this.stats]) s.failed++;
      this.o.onError?.(e, 'transcript.record');
      if (this.o.strict) throw e;
    }
  }

  async closeRun(runId: string): Promise<void> {
    await this.tails.get(runId); // everything asked for so far is on record first
    this.tails.delete(runId);
    const run = this.runs.get(runId);
    if (!run) return this.seal(runId);
    this.runs.delete(runId);
    const gaps: {
      reason: string;
      agent: string;
      role?: string;
      detail: Record<string, unknown>;
    }[] = [];
    for (const [id, a] of run.agents) {
      if (a.expectsSink && a.sinkEvents === 0 && a.activity > 0)
        gaps.push({
          reason: 'sink_silent',
          agent: id,
          ...(a.role ? { role: a.role } : {}),
          detail: { activity: a.activity, streamEvents: a.streamEvents },
        });
      const open = [...a.started].filter((t) => !a.ended.has(t));
      if (open.length)
        gaps.push({
          reason: 'lifecycle_unbalanced',
          agent: id,
          ...(a.role ? { role: a.role } : {}),
          detail: { startedWithoutEnd: open.length, traces: open.slice(0, 20) },
        });
    }
    if (run.failed > 0)
      gaps.push({ reason: 'capture_failed', agent: '', detail: { records: run.failed } });
    for (const g of gaps)
      await this.write(
        `run:${runId}`,
        { runId, actor: SYSTEM, kind: 'capture.gap', source: 'system', payload: g },
        undefined,
      );
    await this.write(
      `run:${runId}`,
      {
        runId,
        actor: SYSTEM,
        kind: 'capture.summary',
        source: 'system',
        payload: {
          written: run.written,
          duplicates: run.duplicates,
          redacted: run.redacted,
          failed: run.failed,
          gaps: gaps.map((g) => g.reason),
        },
      },
      undefined,
    );
    await this.seal(runId);
  }

  /**
   * Writes where the run's transcript ends to the control chain (`transcript.sealed`), so a transcript later cut short at
   * the end, even with its stored head moved back, no longer matches its seal. A run that is reopened and ends again is
   * sealed again; the same position is sealed once.
   */
  private async seal(runId: string): Promise<void> {
    try {
      const head = await this.o.writer.head(`run:${runId}`);
      if (!head) return;
      await this.o.writer.write({
        chain: 'control',
        actor: SYSTEM,
        kind: SEAL_KIND,
        source: 'system',
        runId,
        sourceEventId: `${SEAL_KIND}:${runId}:${head.seq}`,
        payload: { runId, seq: head.seq, hash: head.hash },
      });
    } catch (e) {
      this.stats.failed++;
      this.o.onError?.(e, 'transcript.seal');
      if (this.o.strict) throw e;
    }
  }

  /** Closes every run still open (server shutdown). */
  async closeAll(): Promise<void> {
    for (const id of [...this.runs.keys()]) await this.closeRun(id);
  }
}

export interface OrgTranscriptsOptions {
  /** Each organisation's audit ledger and blob store: what a run's record is written to. */
  ledger: OrgScoped<AuditLedger>;
  blobs: OrgScoped<AuditBlobs>;
  /** Masks secrets before anything is recorded. One for the server: a secret is a secret in every organisation. */
  redactor?: Redactor;
  strict?: boolean;
  onError?: (e: unknown, where: string) => void;
  /** Refuses an organisation the server does not hold (see `perOrg`). */
  known?: (orgId: OrgId) => boolean;
}

/**
 * The transcript of every organisation: one recorder per organisation, writing to that organisation's ledger and blob
 * store, so a run's record is in the chain and the blobs of the organisation that owns it and nowhere else.
 */
export class OrgTranscripts implements OrgScoped<TranscriptRecorder> {
  readonly redactor: Redactor;
  private readonly recorders = new Map<OrgId, TranscriptRecorder>();
  private readonly root: OrgScoped<TranscriptRecorder>;

  constructor(o: OrgTranscriptsOptions) {
    this.redactor = o.redactor ?? new Redactor();
    this.root = perOrg(
      (orgId) => {
        const recorder = new TranscriptRecorder({
          writer: new AuditWriter(o.ledger.forOrg(orgId), o.blobs.forOrg(orgId)),
          redactor: this.redactor,
          ...(o.strict ? { strict: true } : {}),
          ...(o.onError ? { onError: o.onError } : {}),
        });
        this.recorders.set(orgId, recorder);
        return recorder;
      },
      o.known ? { known: o.known } : {},
    );
  }

  forOrg(orgId: OrgId): TranscriptRecorder {
    return this.root.forOrg(orgId);
  }

  /** Closes every run still open in every organisation (server shutdown). */
  async closeAll(): Promise<void> {
    for (const r of this.recorders.values()) await r.closeAll();
  }
}
