import { WORKSPACE_CHANGES_KIND, type AuditRecord, type RunChangeSet } from '@kramahq/contract';
import type { Handlers } from './context.js';
import { orgOf } from './context.js';
import { ApiProblem, notFound } from './problems.js';
import { RawBody } from './raw.js';
import { ledgerOf, parseSeq, transcriptChain } from './transcript.js';

const DEFAULT_LIMIT = 50;
/** Records read from the ledger per round trip. */
const SCAN = 500;
/** The most records one request looks at, so a run with a long transcript is not read whole for a few turns. */
const MAX_SCAN = 20_000;

interface Query {
  step?: string;
  agent?: string;
  after?: string;
  limit?: number;
}

/** A transcript record of kind `workspace.changes` as the API shows it: the runner's report, tied to its step. */
async function toChangeSet(
  r: AuditRecord,
  blobs: { get(sha256: string): Promise<Uint8Array | undefined> } | undefined,
): Promise<RunChangeSet | undefined> {
  let p = r.payload as Record<string, unknown> | undefined;
  if (!p && r.blob && blobs) {
    const bytes = await blobs.get(r.blob.sha256);
    if (bytes) p = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  }
  if (!p) return undefined;
  const {
    runnerId,
    runId: _r,
    agentInstanceId: _a,
    ...rest
  } = p as {
    runnerId?: string;
    runId?: string;
    agentInstanceId?: string;
  } & Record<string, unknown>;
  void _r;
  void _a;
  return {
    id: r.id,
    seq: r.seq,
    at: r.at,
    runId: r.runId ?? '',
    ...(r.stepId ? { stepId: r.stepId } : {}),
    ...(r.phaseId ? { phaseId: r.phaseId } : {}),
    agent: { id: r.actor.id, ...(r.actor.role ? { role: r.actor.role } : {}) },
    ...(runnerId ? { runnerId } : {}),
    ...(rest as Omit<RunChangeSet, 'id' | 'seq' | 'at' | 'runId' | 'agent'>),
  };
}

/**
 * What each agent turn changed in its workspace (M13.3f), read from the run's transcript: the records a runner's report
 * was written as. The content of a changed file is read by its hash, but only content that a change set of this run names.
 */
export function changeHandlers(): Handlers {
  return {
    listRunChanges: async (req) => {
      const { ports } = orgOf(req);
      const runId = req.params['id']!;
      const q = req.query as Query;
      if (!(await ports.store.runs.get(runId))) throw notFound('Run', runId);
      const { ledger, blobs } = ledgerOf(ports);
      const chain = transcriptChain(runId);
      const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_LIMIT), 1), 200);
      let last = parseSeq(q.after, 'after') ?? 0;
      const items: RunChangeSet[] = [];
      let nextCursor: string | undefined;
      let scanned = 0;
      scan: for (;;) {
        const batch = await ledger.read(chain, { afterSeq: last, limit: SCAN });
        for (const r of batch) {
          last = r.seq;
          scanned++;
          if (
            r.kind !== WORKSPACE_CHANGES_KIND ||
            (q.step && r.stepId !== q.step) ||
            (q.agent && r.actor.id !== q.agent)
          )
            continue;
          if (items.length === limit) {
            nextCursor = String(items.at(-1)!.seq);
            break scan;
          }
          const set = await toChangeSet(r, blobs);
          if (set) items.push(set);
        }
        if (batch.length < SCAN) break;
        if (scanned >= MAX_SCAN) {
          nextCursor = String(last);
          break;
        }
      }
      return { items, ...(nextCursor ? { nextCursor } : {}) };
    },

    getRunChangeContent: async (req) => {
      const { ports } = orgOf(req);
      const runId = req.params['id']!;
      const sha = req.params['sha256']!;
      if (!/^[0-9a-f]{64}$/.test(sha))
        throw new ApiProblem('validation_failed', 'Not a content hash', {
          errors: [{ field: 'sha256', message: 'Content is addressed by its 64-character sha256' }],
        });
      if (!(await ports.store.runs.get(runId))) throw notFound('Run', runId);
      const { ledger, blobs } = ledgerOf(ports);
      if (!blobs) throw new ApiProblem('not_implemented', 'This server keeps no blob store');
      // Only content a change set of this run names: a hash is not a capability to read any run's content.
      let named = false;
      for (let after = 0; !named;) {
        const batch = await ledger.read(transcriptChain(runId), { afterSeq: after, limit: SCAN });
        if (batch.length === 0) break;
        for (const r of batch) {
          if (r.kind !== WORKSPACE_CHANGES_KIND) continue;
          const set = await toChangeSet(r, blobs);
          if (set?.patch?.sha256 === sha || set?.files.some((f) => f.body?.sha256 === sha)) {
            named = true;
            break;
          }
        }
        after = batch.at(-1)!.seq;
      }
      if (!named) throw notFound('Change content', sha);
      const bytes = await blobs.get(sha);
      if (!bytes) throw notFound('Change content', sha);
      return new RawBody(Buffer.from(bytes), {
        mediaType: 'text/plain; charset=utf-8',
        headers: {
          etag: `"${sha}"`,
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
          'content-disposition': 'attachment',
        },
      });
    },
  };
}
