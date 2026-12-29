import type {
  AuditBundleVerifyResult,
  AuditRecord,
  AuditSeal,
  AuditVerifyResult,
} from '@kramahq/contract';
import { buildBundle, verifyBundle, type ReadBundle } from '../domain/audit-bundle.js';
import type { AuditBlobs, AuditLedger } from '../ports/index.js';

/** The control record that says where a run's transcript ended. */
export const SEAL_KIND = 'transcript.sealed';

const PAGE = 500;

/** More records than one export holds in memory; a longer chain is exported in ranges. */
export class ExportTooLargeError extends Error {
  constructor(readonly max: number) {
    super(`The export would hold more than ${max} records`);
    this.name = 'ExportTooLargeError';
  }
}

/** The run's latest seal on the control chain, if it was sealed. */
export async function latestSeal(
  ledger: AuditLedger,
  runId: string,
): Promise<AuditSeal | undefined> {
  const [r] = await ledger.read('control', { kind: SEAL_KIND, runId, order: 'desc', limit: 1 });
  const p = r?.payload as { seq?: unknown; hash?: unknown } | undefined;
  if (!r || typeof p?.seq !== 'number' || typeof p.hash !== 'string') return undefined;
  return { seq: p.seq, hash: p.hash, at: r.at };
}

/** Whether a chain still holds the record a seal names; the reason when it does not. */
async function sealBreak(
  ledger: AuditLedger,
  chain: string,
  seal: AuditSeal,
): Promise<string | undefined> {
  const [at] = await ledger.read(chain, { afterSeq: seal.seq - 1, limit: 1 });
  if (!at || at.seq !== seal.seq) {
    const head = await ledger.head(chain);
    return `the transcript was sealed at ${seal.seq} but ends at ${Math.min(head?.seq ?? 0, seal.seq - 1)}`;
  }
  if (at.hash !== seal.hash) return `the record at ${seal.seq} is not the one that was sealed`;
  return undefined;
}

/**
 * A run's transcript checked as the ledger checks any chain, and against the run's latest seal: a tail cut off with the
 * stored head moved back passes the first check and fails the second.
 */
export async function verifyRunTranscript(
  ledger: AuditLedger,
  runId: string,
  blobs?: AuditBlobs,
): Promise<AuditVerifyResult> {
  const chain = `run:${runId}`;
  const result = await ledger.verify(chain, blobs ? { blobs } : {});
  const seal = await latestSeal(ledger, runId);
  if (!seal) return result;
  const broken = await sealBreak(ledger, chain, seal);
  if (broken && !result.firstBreak)
    return {
      ...result,
      ok: false,
      seal,
      firstBreak: {
        seq: Math.min(seal.seq, (result.head?.seq ?? 0) + 1),
        reason: 'seal_mismatch',
        detail: broken,
      },
    };
  return { ...result, ok: result.ok && !broken, seal };
}

async function readAll(ledger: AuditLedger, chain: string, max: number): Promise<AuditRecord[]> {
  const out: AuditRecord[] = [];
  for (let after = 0; ;) {
    const batch = await ledger.read(chain, { afterSeq: after, limit: PAGE });
    out.push(...batch);
    if (out.length > max) throw new ExportTooLargeError(max);
    if (batch.length < PAGE) return out;
    after = batch.at(-1)!.seq;
  }
}

async function bodiesOf(
  records: readonly AuditRecord[],
  blobs: AuditBlobs | undefined,
): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  for (const r of records) {
    if (!r.blob || out.has(r.blob.sha256) || !blobs) continue;
    // A body that is gone is left out: verifying the bundle then says so, at the record that points to it.
    const bytes = await blobs.get(r.blob.sha256);
    if (bytes) out.set(r.blob.sha256, bytes);
  }
  return out;
}

export interface ExportMeta {
  exportedAt: string;
  exportedBy?: { id: string; name?: string };
  versions: { api: string; server?: string };
  /** The most records one export holds (default 200 000). */
  maxRecords?: number;
}

const MAX_RECORDS = 200_000;

/** A run's whole transcript, with its bodies, head and seal, as a bundle. */
export async function exportRunBundle(
  ledger: AuditLedger,
  blobs: AuditBlobs | undefined,
  runId: string,
  meta: ExportMeta,
): Promise<{ bytes: Uint8Array; count: number }> {
  const chain = `run:${runId}`;
  const records = await readAll(ledger, chain, meta.maxRecords ?? MAX_RECORDS);
  const [head, seal] = await Promise.all([ledger.head(chain), latestSeal(ledger, runId)]);
  const { bytes } = buildBundle({
    kind: 'run',
    chain,
    runId,
    records,
    blobs: await bodiesOf(records, blobs),
    ...(head ? { chainHead: head } : {}),
    ...(seal ? { seal } : {}),
    exportedAt: meta.exportedAt,
    ...(meta.exportedBy ? { exportedBy: meta.exportedBy } : {}),
    versions: meta.versions,
  });
  return { bytes, count: records.length };
}

/** The control chain between two times (inclusive), as a bundle. */
export async function exportControlBundle(
  ledger: AuditLedger,
  blobs: AuditBlobs | undefined,
  range: { from?: string; to?: string },
  meta: ExportMeta,
): Promise<{ bytes: Uint8Array; count: number }> {
  const max = meta.maxRecords ?? MAX_RECORDS;
  // The range picks the first and the last position; everything between them goes in, so the part verifies on its own
  // even where a record's time is a little out of order with its position.
  const [lo] = await ledger.read('control', { ...range, limit: 1 });
  const [hi] = await ledger.read('control', { ...range, order: 'desc', limit: 1 });
  const records: AuditRecord[] = [];
  if (lo && hi)
    for (let after = lo.seq - 1; after < hi.seq;) {
      const batch = await ledger.read('control', {
        afterSeq: after,
        beforeSeq: hi.seq + 1,
        limit: PAGE,
      });
      if (batch.length === 0) break;
      records.push(...batch);
      if (records.length > max) throw new ExportTooLargeError(max);
      after = batch.at(-1)!.seq;
    }
  const head = await ledger.head('control');
  const { bytes } = buildBundle({
    kind: 'control',
    chain: 'control',
    records,
    blobs: await bodiesOf(records, blobs),
    ...(head ? { chainHead: head } : {}),
    ...(range.from || range.to ? { requested: range } : {}),
    exportedAt: meta.exportedAt,
    ...(meta.exportedBy ? { exportedBy: meta.exportedBy } : {}),
    versions: meta.versions,
  });
  return { bytes, count: records.length };
}

/**
 * Checks a bundle against itself and then, when this ledger holds its chain, against the ledger: the records at the
 * bundle's first and last positions must be the ones the ledger has, and a run bundle must hold the record the run's
 * latest seal names (a bundle made before the run last ended is older, not broken, and is reported so).
 */
export async function verifyBundleAgainst(
  bytes: Uint8Array,
  ledger: AuditLedger | undefined,
  holds: (b: ReadBundle) => Promise<boolean>,
): Promise<AuditBundleVerifyResult> {
  const { bundle, ...result } = verifyBundle(bytes);
  if (!bundle || !ledger || !(await holds(bundle))) return result;
  const m = bundle.manifest;
  const mismatch = async (seq: number, hash: string): Promise<string | undefined> => {
    const [r] = await ledger.read(m.chain, { afterSeq: seq - 1, limit: 1 });
    if (!r || r.seq !== seq) return `this server has no record at ${seq}`;
    return r.hash === hash ? undefined : `the record at ${seq} differs from this server's`;
  };
  const first = bundle.records[0];
  const last = bundle.records.at(-1);
  let detail = first ? await mismatch(first.seq, first.hash) : undefined;
  if (!detail && last) detail = await mismatch(last.seq, last.hash);
  let note: string | undefined;
  let complete = result.complete;
  if (!detail && m.kind === 'run' && m.runId) {
    const seals = await ledger.read('control', { kind: SEAL_KIND, runId: m.runId, limit: 1000 });
    const sealed = (s: { seq: number; hash: string }) =>
      seals.some((r) => {
        const p = r.payload as { seq?: unknown; hash?: unknown } | undefined;
        return p?.seq === s.seq && p.hash === s.hash;
      });
    // A seal the bundle carries must be one this server wrote: a forged one would excuse a cut tail.
    if (m.seal && !sealed(m.seal))
      detail = `the seal in the bundle (at ${m.seal.seq}) is not one this server wrote`;
    const seal = await latestSeal(ledger, m.runId);
    if (!detail && seal) {
      const at = bundle.records.find((r) => r.seq === seal.seq);
      if (at && at.hash !== seal.hash) detail = `the record at ${seal.seq} is not the one sealed`;
      else if (!at) {
        if ((last?.seq ?? 0) < seal.seq) {
          // An older bundle and one whose end was cut off look the same, so it is not called complete.
          note = `the bundle ends at ${last?.seq ?? 0} and the run was sealed at ${seal.seq}: it was made before the run ended, or its end is missing`;
          complete = false;
        } else detail = `the bundle has no record at the sealed position ${seal.seq}`;
      }
    }
  }
  return {
    ...result,
    ...(complete === undefined ? {} : { complete: complete && !detail }),
    anchored: true,
    anchor: { ok: !detail, ...(detail || note ? { detail: detail ?? note } : {}) },
    ...(detail ? { ok: false } : {}),
  };
}
