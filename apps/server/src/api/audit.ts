import {
  API_BASE_PATH,
  type ActorRef,
  type AuditEntry,
  type AuditRecord,
  type OrgId,
} from '@kramahq/contract';
import { exportControlBundle, verifyBundleAgainst } from '@kramahq/engine';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Principal } from './auth.js';
import type { ApiContext, Handlers } from './context.js';
import { ApiProblem } from './problems.js';
import { bundleBody, exportBundle, exportMeta, ledgerOf } from './transcript.js';
import { actorOf } from './work.js';
import { orgOf } from './context.js';

const DEFAULT_LIMIT = 50;

interface Query {
  limit?: number;
  cursor?: string;
  actor?: string;
  action?: string;
  from?: string;
  to?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A control record as the audit log shows it. The control chain holds two shapes: a command (`payload` has the subject,
 * the actor's display name and what changed) and a finding the platform wrote itself (`payload` is the finding).
 */
export function presentControlRecord(r: AuditRecord): AuditEntry {
  const p = isObject(r.payload) ? r.payload : {};
  const subject = isObject(p['subject']) ? p['subject'] : undefined;
  const isCommand = typeof subject?.['type'] === 'string' && typeof subject['id'] === 'string';
  const detail = isCommand ? p['detail'] : r.payload;
  const actor: ActorRef = {
    type: r.actor.type,
    id: r.actor.id,
    ...(typeof p['actorName'] === 'string' ? { name: p['actorName'] } : {}),
    ...(r.actor.role ? { role: r.actor.role } : {}),
  };
  return {
    id: r.id,
    at: r.at,
    actor,
    action: r.kind,
    subject: isCommand
      ? { type: String(subject['type']), id: String(subject['id']) }
      : { type: 'control', id: r.id },
    ...(isObject(detail) ? { detail } : {}),
    seq: r.seq,
    hash: r.hash,
  };
}

const encodeCursor = (beforeSeq: number): string =>
  Buffer.from(JSON.stringify({ b: beforeSeq })).toString('base64url');

function decodeCursor(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { b?: unknown };
    if (typeof v.b === 'number' && Number.isInteger(v.b) && v.b > 0) return v.b;
  } catch {
    /* falls through to the problem below */
  }
  throw new ApiProblem('validation_failed', 'The cursor is not valid', {
    errors: [{ field: 'cursor', message: 'Use the nextCursor of a previous page' }],
  });
}

/** An instant as the ledger stores it (UTC, milliseconds), so a range compares correctly as text. */
function instant(raw: string | undefined, field: string): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  const t = Date.parse(raw);
  if (Number.isNaN(t))
    throw new ApiProblem('validation_failed', 'Not a date and time', {
      errors: [
        { field, message: 'Use an ISO 8601 date or date and time, e.g. 2026-10-01T00:00:00Z' },
      ],
    });
  return new Date(t).toISOString();
}

/** `GET /audit`: the control chain (who did what), newest first, by actor, action and time range. */
export function auditHandlers(): Handlers {
  return {
    listAudit: async (req) => {
      const q = req.query as Query;
      const { ledger } = ledgerOf(orgOf(req).ports);
      const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_LIMIT), 1), 200);
      const from = instant(q.from, 'from');
      const to = instant(q.to, 'to');
      if (from && to && from > to)
        throw new ApiProblem('validation_failed', 'The range ends before it starts', {
          errors: [{ field: 'to', message: '`to` must not be before `from`' }],
        });
      const before = decodeCursor(q.cursor);
      const rows = await ledger.read('control', {
        order: 'desc',
        limit: limit + 1,
        ...(before ? { beforeSeq: before } : {}),
        ...(q.actor ? { actor: q.actor } : {}),
        ...(q.action ? { kind: q.action } : {}),
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      });
      const items = rows.slice(0, limit).map(presentControlRecord);
      return {
        items,
        ...(rows.length > limit ? { nextCursor: encodeCursor(items.at(-1)!.seq!) } : {}),
      };
    },

    exportAudit: async (req) => {
      const q = req.query as Query;
      const { ports } = orgOf(req);
      const { ledger, blobs } = ledgerOf(ports);
      const from = instant(q.from, 'from');
      const to = instant(q.to, 'to');
      if (from && to && from > to)
        throw new ApiProblem('validation_failed', 'The range ends before it starts', {
          errors: [{ field: 'to', message: '`to` must not be before `from`' }],
        });
      const range = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
      const { bytes, count } = await exportBundle(() =>
        exportControlBundle(ledger, blobs, range, exportMeta(req, ports)),
      );
      // Before the bundle leaves: a copy nobody can see was taken is what the record is for.
      await req.ctx.krama.control(req.orgId)(
        'audit.exported',
        actorOf(req.principal, req.orgId),
        { type: 'audit', id: 'control' },
        { ...range, count },
      );
      const day = (t?: string) => t?.slice(0, 10) ?? 'all';
      return bundleBody(bytes, `krama-audit-${day(from)}-to-${day(to)}.tar.gz`);
    },
  };
}

/** The largest bundle `POST /audit/verify` reads. */
export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;

/**
 * `POST /audit/verify`: the body is a bundle, read whole (up to `MAX_BUNDLE_BYTES`). Checked against itself, and against
 * this organisation's ledger when it holds the chain: a run of this organisation, or its control chain.
 */
export async function registerBundleVerify(
  app: FastifyInstance,
  o: {
    ctx: () => ApiContext;
    authorize: (
      req: FastifyRequest,
      perm: string,
    ) => Promise<{ principal: Principal; orgId: OrgId }>;
    perm: string;
  },
): Promise<void> {
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    scope.route({
      method: 'POST',
      url: `${API_BASE_PATH}/audit/verify`,
      bodyLimit: MAX_BUNDLE_BYTES,
      onRequest: async (req) => {
        const { orgId } = await o.authorize(req, o.perm);
        (req as unknown as { orgId: OrgId }).orgId = orgId;
        req.headers['content-type'] = 'application/octet-stream';
      },
      handler: async (req) => {
        const { orgId } = req as unknown as { orgId: OrgId };
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of req.body as AsyncIterable<Buffer>) {
          size += c.byteLength;
          if (size > MAX_BUNDLE_BYTES)
            throw new ApiProblem(
              'payload_too_large',
              'The bundle is larger than this server reads',
            );
          chunks.push(c);
        }
        if (size === 0)
          throw new ApiProblem('validation_failed', 'The body is empty: send the bundle');
        const engine = o.ctx().krama.forOrg(orgId);
        const ledger = engine.ports.ledger;
        return verifyBundleAgainst(new Uint8Array(Buffer.concat(chunks)), ledger, async (b) =>
          b.manifest.kind === 'control'
            ? true
            : Boolean(b.manifest.runId && (await engine.ports.store.runs.get(b.manifest.runId))),
        );
      },
    });
  });
}
