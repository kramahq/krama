import { z } from 'zod';
import { iso } from './common.js';

/** What `prev` holds for the first record of a chain. */
export const AUDIT_GENESIS = '0'.repeat(64);

/** `control` (who did what, platform-wide) or `run:<runId>` (everything said and emitted in one run). */
export const auditChainName = z.string().regex(/^(control|run:[A-Za-z0-9_-]+)$/);
export type AuditChain = z.infer<typeof auditChainName>;

export const AUDIT_SOURCES = [
  'a2a-stream',
  'http-sink',
  'gateway-tap',
  'mcp',
  'api',
  'system',
] as const;

export const auditActor = z.object({
  type: z.enum(['user', 'orchestrator', 'agent', 'system']),
  id: z.string(),
  instanceId: z.string().optional(),
  role: z.string().optional(),
});
export type AuditActor = z.infer<typeof auditActor>;

/** A body too large to keep inline, stored by its content hash. */
export const auditBlobRef = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative(),
  mediaType: z.string(),
});
export type AuditBlobRef = z.infer<typeof auditBlobRef>;

/**
 * One append-only, hash-chained record. `hash` covers every other field including `prev`, so changing, removing or
 * reordering a record breaks the chain at that point. `seq` has no gaps within a chain; a gap is a finding.
 */
export const auditRecord = z.object({
  id: z.string(),
  chain: auditChainName,
  seq: z.number().int().min(1),
  at: iso,
  actor: auditActor,
  /** `message.user`, `message.agent`, `tool.call`, `tool.result`, `thinking`, `decision.resolved`, `install.pack`, ... */
  kind: z.string().min(1),
  runId: z.string().optional(),
  phaseId: z.string().optional(),
  stepId: z.string().optional(),
  decisionId: z.string().optional(),
  correlation: z.record(z.string(), z.string()).optional(),
  source: z.enum(AUDIT_SOURCES),
  /** The sender's own event id; a second record with the same value in a chain is not written (de-duplication). */
  sourceEventId: z.string().optional(),
  /** The body, when small enough to keep inline. */
  payload: z.unknown().optional(),
  /** The body, when it is not. Exactly one of `payload` and `blob` is meaningful; both absent means no body. */
  blob: auditBlobRef.optional(),
  redaction: z.object({ applied: z.boolean(), rules: z.array(z.string()) }).optional(),
  prev: z.string().regex(/^[0-9a-f]{64}$/),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type AuditRecord = z.infer<typeof auditRecord>;

/** What a writer supplies; the ledger adds `id`, `seq`, `prev` and `hash` (and `at` when omitted). */
export type AuditDraft = Omit<AuditRecord, 'id' | 'seq' | 'prev' | 'hash' | 'at'> & { at?: string };

export type AuditBreakReason =
  | 'hash_mismatch'
  | 'prev_mismatch'
  | 'seq_gap'
  | 'chain_mismatch'
  | 'head_mismatch'
  | 'blob_missing'
  | 'blob_mismatch'
  /** The chain does not hold the record its seal (on the control chain) names: the tail was cut or replaced. */
  | 'seal_mismatch'
  /** A bundle's manifest does not describe the records in it, or a file of the bundle cannot be read. */
  | 'bundle_invalid';

/** Where a run's transcript stood when the run ended, written to the control chain (`transcript.sealed`). */
export const auditSeal = z.object({
  seq: z.number().int(),
  hash: z.string(),
  /** When the seal was written. */
  at: iso,
});
export type AuditSeal = z.infer<typeof auditSeal>;

export const auditVerifyResult = z.object({
  ok: z.boolean(),
  chain: z.string(),
  /** Records checked. */
  count: z.number().int(),
  /** The last record's position and hash, when the chain is not empty. */
  head: z.object({ seq: z.number().int(), hash: z.string() }).optional(),
  /** The first problem found, if any. */
  firstBreak: z
    .object({
      seq: z.number().int(),
      reason: z.enum([
        'hash_mismatch',
        'prev_mismatch',
        'seq_gap',
        'chain_mismatch',
        'head_mismatch',
        'blob_missing',
        'blob_mismatch',
        'seal_mismatch',
        'bundle_invalid',
      ]),
      detail: z.string().optional(),
    })
    .optional(),
  /** A run's latest seal, when it has one: the chain must still hold the record it names. */
  seal: auditSeal.optional(),
});
export type AuditVerifyResult = z.infer<typeof auditVerifyResult>;

export const AUDIT_BUNDLE_FORMAT = 'krama.audit-bundle';

/**
 * `manifest.json` of an audit bundle: a gzipped tar holding the records in order (one canonical JSON record per line),
 * the bodies they point to under `blobs/<sha256>`, and this description of them.
 */
export const auditBundleManifest = z.object({
  format: z.literal(AUDIT_BUNDLE_FORMAT),
  version: z.literal(1),
  /** `run`: one run's whole transcript. `control`: the control chain, in a time range. */
  kind: z.enum(['run', 'control']),
  chain: auditChainName,
  runId: z.string().optional(),
  /** The records file: `transcript.ndjson` or `control.ndjson`. */
  file: z.string(),
  count: z.number().int().nonnegative(),
  /** The first record's position and the hash it follows (genesis for a whole chain). */
  first: z.object({ seq: z.number().int().min(1), prev: z.string() }).optional(),
  /** The last record's position and hash. */
  last: z.object({ seq: z.number().int().min(1), hash: z.string() }).optional(),
  /** The time of the first and the last record. */
  span: z.object({ from: iso, to: iso }).optional(),
  /** The range asked for (a control export). */
  requested: z.object({ from: iso.optional(), to: iso.optional() }).optional(),
  /** The chain's head when the bundle was made. */
  chainHead: z.object({ seq: z.number().int(), hash: z.string() }).optional(),
  /** A run's latest seal when the bundle was made. */
  seal: auditSeal.optional(),
  /** Bodies in `blobs/`. */
  blobs: z.number().int().nonnegative(),
  /** What the capture says it missed (`capture.gap` records of the run), so a reader sees the holes without searching. */
  gaps: z.array(z.object({ seq: z.number().int(), reason: z.string() })),
  exportedAt: iso,
  exportedBy: z.object({ id: z.string(), name: z.string().optional() }).optional(),
  versions: z.object({ api: z.string(), server: z.string().optional() }),
});
export type AuditBundleManifest = z.infer<typeof auditBundleManifest>;

export const auditBundleVerifyResult = auditVerifyResult.extend({
  kind: z.enum(['run', 'control']).optional(),
  runId: z.string().optional(),
  /**
   * Whether the bundle was also checked against what this server holds (the same records at its first and last position,
   * and the run's latest seal). A bundle checked only against itself proves it is whole, not that it is the one the
   * server wrote.
   */
  anchored: z.boolean(),
  /**
   * A run's bundle only: whether it reaches the seal written when the run ended. `false`: the run had not ended when the
   * bundle was made, or ended on a server that wrote no seals (before 0.2.0), or its end was cut off and the manifest
   * changed to match. Nothing in the bundle tells these apart, so `ok` then says only that the records it holds are
   * unchanged and in order.
   */
  complete: z.boolean().optional(),
  /** What the check against the server found, when it was made. */
  anchor: z.object({ ok: z.boolean(), detail: z.string().optional() }).optional(),
});
export type AuditBundleVerifyResult = z.infer<typeof auditBundleVerifyResult>;
