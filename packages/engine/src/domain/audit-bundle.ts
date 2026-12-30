import { gunzipSync, gzipSync } from 'node:zlib';
import {
  AUDIT_BUNDLE_FORMAT,
  AUDIT_GENESIS,
  auditBundleManifest,
  auditRecord,
  type AuditBreakReason,
  type AuditBundleManifest,
  type AuditBundleVerifyResult,
  type AuditRecord,
  type AuditSeal,
} from '@kramahq/contract';
import { ChainVerifier, canonicalJson, sha256Hex } from './audit-chain.js';

// ---- tar (ustar), the little of it a bundle needs ---------------------------------------------------------------------

export interface TarEntry {
  name: string;
  bytes: Uint8Array;
}

const BLOCK = 512;
const enc = new TextEncoder();
const dec = new TextDecoder();

function field(h: Uint8Array, at: number, len: number, value: string): void {
  h.set(enc.encode(value).subarray(0, len), at);
}
const octal = (n: number, len: number): string => n.toString(8).padStart(len - 1, '0') + '\0';

/** Plain files only, names up to 100 bytes, every file with the same time: the same entries make the same bytes. */
export function writeTar(entries: readonly TarEntry[], mtime: Date = new Date(0)): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const e of entries) {
    if (enc.encode(e.name).byteLength > 100)
      throw new Error(`Name too long for a bundle: ${e.name}`);
    const h = new Uint8Array(BLOCK);
    field(h, 0, 100, e.name);
    field(h, 100, 8, octal(0o644, 8));
    field(h, 108, 8, octal(0, 8));
    field(h, 116, 8, octal(0, 8));
    field(h, 124, 12, octal(e.bytes.byteLength, 12));
    field(h, 136, 12, octal(Math.floor(mtime.getTime() / 1000), 12));
    field(h, 148, 8, '        ');
    h[156] = '0'.charCodeAt(0);
    field(h, 257, 6, 'ustar\0');
    field(h, 263, 2, '00');
    let sum = 0;
    for (const b of h) sum += b;
    field(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
    const pad = (BLOCK - (e.bytes.byteLength % BLOCK)) % BLOCK;
    parts.push(h, e.bytes, new Uint8Array(pad));
    total += BLOCK + e.bytes.byteLength + pad;
  }
  parts.push(new Uint8Array(BLOCK * 2));
  total += BLOCK * 2;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

const text = (h: Uint8Array, at: number, len: number): string => {
  const raw = h.subarray(at, at + len);
  const end = raw.indexOf(0);
  return dec.decode(end < 0 ? raw : raw.subarray(0, end));
};

/** Reads the plain files of a tar; anything else in it is skipped. Throws on a tar that is cut short or malformed. */
export function readTar(buf: Uint8Array): TarEntry[] {
  const out: TarEntry[] = [];
  let at = 0;
  let ended = false;
  while (at + BLOCK <= buf.byteLength) {
    const h = buf.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) {
      ended = true;
      break;
    }
    const stored = parseInt(text(h, 148, 8).trim(), 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    if (stored !== sum) throw new Error(`Not a tar file (bad header at byte ${at})`);
    const size = parseInt(text(h, 124, 12).trim() || '0', 8);
    const prefix = text(h, 345, 155);
    const name = (prefix ? `${prefix}/` : '') + text(h, 0, 100);
    const type = String.fromCharCode(h[156] ?? 0);
    const start = at + BLOCK;
    if (start + size > buf.byteLength) throw new Error(`The tar file is cut short in ${name}`);
    if (type === '0' || type === '\0') out.push({ name, bytes: buf.slice(start, start + size) });
    at = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!ended) throw new Error('The tar file is cut short: it has no end marker');
  return out;
}

// ---- bundles -----------------------------------------------------------------------------------------------------

export const BUNDLE_MANIFEST = 'manifest.json';
export const bundleFileFor = (kind: 'run' | 'control'): string =>
  kind === 'run' ? 'transcript.ndjson' : 'control.ndjson';

export interface BundleInput {
  kind: 'run' | 'control';
  chain: string;
  runId?: string;
  /** In order of position, with no gaps. */
  records: readonly AuditRecord[];
  /** The bodies the records point to, by hash. */
  blobs: ReadonlyMap<string, Uint8Array>;
  chainHead?: { seq: number; hash: string };
  seal?: AuditSeal;
  requested?: { from?: string; to?: string };
  exportedAt: string;
  exportedBy?: { id: string; name?: string };
  versions: { api: string; server?: string };
}

/** The manifest and the gzipped tar of a bundle. */
export function buildBundle(b: BundleInput): { manifest: AuditBundleManifest; bytes: Uint8Array } {
  const first = b.records[0];
  const last = b.records.at(-1);
  const file = bundleFileFor(b.kind);
  const manifest: AuditBundleManifest = {
    format: AUDIT_BUNDLE_FORMAT,
    version: 1,
    kind: b.kind,
    chain: b.chain,
    ...(b.runId ? { runId: b.runId } : {}),
    file,
    count: b.records.length,
    ...(first ? { first: { seq: first.seq, prev: first.prev } } : {}),
    ...(last ? { last: { seq: last.seq, hash: last.hash } } : {}),
    ...(first && last ? { span: { from: first.at, to: last.at } } : {}),
    ...(b.requested ? { requested: b.requested } : {}),
    ...(b.chainHead ? { chainHead: b.chainHead } : {}),
    ...(b.seal ? { seal: b.seal } : {}),
    blobs: b.blobs.size,
    gaps: b.records
      .filter((r) => r.kind === 'capture.gap')
      .map((r) => ({
        seq: r.seq,
        reason: String((r.payload as { reason?: unknown } | undefined)?.reason ?? 'unknown'),
      })),
    exportedAt: b.exportedAt,
    ...(b.exportedBy ? { exportedBy: b.exportedBy } : {}),
    versions: b.versions,
  };
  const lines = b.records.map((r) => canonicalJson(r)).join('\n');
  const entries: TarEntry[] = [
    { name: BUNDLE_MANIFEST, bytes: enc.encode(JSON.stringify(manifest, null, 2) + '\n') },
    { name: file, bytes: enc.encode(lines ? `${lines}\n` : '') },
    ...[...b.blobs.keys()]
      .sort()
      .map((sha) => ({ name: `blobs/${sha}`, bytes: b.blobs.get(sha)! })),
  ];
  return { manifest, bytes: gzipSync(writeTar(entries, new Date(b.exportedAt))) };
}

export interface ReadBundle {
  manifest: AuditBundleManifest;
  records: AuditRecord[];
  blobs: Map<string, Uint8Array>;
}

const invalid = (detail: string, seq = 0): AuditBundleVerifyResult => ({
  ok: false,
  chain: '',
  count: 0,
  firstBreak: { seq, reason: 'bundle_invalid', detail },
  anchored: false,
});

/** Opens a bundle (gzipped or not) into its parts, or says why it cannot be read. */
export function openBundle(bytes: Uint8Array): ReadBundle | { error: string; seq?: number } {
  let tar: Uint8Array;
  try {
    tar = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
  } catch {
    return { error: 'The bundle is not a gzip file that can be read' };
  }
  let entries: TarEntry[];
  try {
    entries = readTar(tar);
  } catch (e) {
    return { error: (e as Error).message };
  }
  const byName = new Map(entries.map((e) => [e.name, e.bytes]));
  const rawManifest = byName.get(BUNDLE_MANIFEST);
  if (!rawManifest) return { error: 'The bundle has no manifest.json' };
  let manifest: AuditBundleManifest;
  try {
    const parsed = auditBundleManifest.safeParse(JSON.parse(dec.decode(rawManifest)));
    if (!parsed.success)
      return {
        error: `manifest.json is not a bundle manifest: ${parsed.error.issues[0]?.message}`,
      };
    manifest = parsed.data;
  } catch {
    return { error: 'manifest.json is not JSON' };
  }
  const rawRecords = byName.get(manifest.file);
  if (!rawRecords) return { error: `The bundle has no ${manifest.file}` };
  const records: AuditRecord[] = [];
  const lines = dec.decode(rawRecords).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === '') continue;
    let r: unknown;
    try {
      r = JSON.parse(line);
    } catch {
      return { error: `Line ${i + 1} of ${manifest.file} is not JSON`, seq: records.length + 1 };
    }
    const parsed = auditRecord.safeParse(r);
    if (!parsed.success)
      return { error: `Line ${i + 1} of ${manifest.file} is not an audit record` };
    // The record as written, not as the schema reshapes it: its hash is over exactly these fields.
    records.push(r as AuditRecord);
  }
  const blobs = new Map<string, Uint8Array>();
  for (const [name, b] of byName) if (name.startsWith('blobs/')) blobs.set(name.slice(6), b);
  return { manifest, records, blobs };
}

/**
 * Recomputes a bundle: every record's hash, the link from each record to the one before (from the hash the first one
 * follows), positions without gaps, every body against its hash, the manifest against the records, and for a run the
 * seal it carries (`complete` says whether it has one). Reports the first break by position. This checks the bundle
 * against itself: `anchored` is false.
 */
export function verifyBundle(bytes: Uint8Array): AuditBundleVerifyResult & { bundle?: ReadBundle } {
  const opened = openBundle(bytes);
  if ('error' in opened) return invalid(opened.error, opened.seq);
  const { manifest: m, records } = opened;
  const firstSeq = m.first?.seq ?? 1;
  const start =
    m.kind === 'control' && firstSeq > 1 && m.first
      ? { seq: firstSeq - 1, hash: m.first.prev }
      : undefined;
  const v = new ChainVerifier(m.chain, start);
  // The verifier keeps the first break it is told of, so everything is told in order of position.
  if (m.kind === 'run' && m.first && (m.first.seq !== 1 || m.first.prev !== AUDIT_GENESIS))
    v.note(m.first.seq, 'bundle_invalid', 'A run bundle starts at the first record of the run');
  for (const r of records) {
    v.push(r);
    if (r.blob) {
      const b = opened.blobs.get(r.blob.sha256);
      if (!b) v.note(r.seq, 'blob_missing', r.blob.sha256);
      else if (sha256Hex(b) !== r.blob.sha256) v.note(r.seq, 'blob_mismatch', r.blob.sha256);
    }
  }
  const result = v.finish(m.last ? { expectedHead: m.last } : {});
  // What the manifest says beyond the chain is checked once the chain itself holds together.
  const notes: { seq: number; reason: AuditBreakReason; detail: string }[] = [];
  if (records.length !== m.count)
    notes.push({
      seq: records.at(-1)?.seq ?? 0,
      reason: 'bundle_invalid',
      detail: `The manifest counts ${m.count} records, the bundle holds ${records.length}`,
    });
  // A seal is a position the chain reached: the record there must be in the bundle, unchanged.
  if (m.seal) {
    const at = records.find((r) => r.seq === m.seal!.seq);
    if (!at || at.hash !== m.seal.hash)
      notes.push({
        seq: Math.min(m.seal.seq, (records.at(-1)?.seq ?? 0) + 1),
        reason: 'seal_mismatch',
        detail: at
          ? `the record at ${m.seal.seq} is not the one that was sealed`
          : `the transcript was sealed at ${m.seal.seq} but ends at ${records.at(-1)?.seq ?? 0}`,
      });
  }
  const extra = result.firstBreak ? undefined : notes.sort((a, b) => a.seq - b.seq)[0];
  return {
    ...result,
    ...(extra
      ? { ok: false, firstBreak: { seq: extra.seq, reason: extra.reason, detail: extra.detail } }
      : {}),
    kind: m.kind,
    ...(m.runId ? { runId: m.runId } : {}),
    ...(m.seal ? { seal: m.seal } : {}),
    ...(m.kind === 'run' ? { complete: result.ok && !extra && m.seal !== undefined } : {}),
    anchored: false,
    bundle: opened,
  };
}
