import type { Readable } from 'node:stream';
import { API_BASE_PATH, type Artifact, type OrgId } from '@kramahq/contract';
import {
  ArtifactDigestMismatchError,
  ArtifactTooLargeError,
  EmptyArtifactError,
  safeFileName,
} from '@kramahq/engine';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Principal } from './auth.js';
import type { ApiContext, Handlers } from './context.js';
import { paginate, pickFieldsPage } from './helpers.js';
import { ApiProblem, notFound } from './problems.js';
import { RawBody, negotiate } from './raw.js';
import { actorOf, presentArtifact } from './work.js';
import { orgOf } from './context.js';

const STATUSES = ['draft', 'in_review', 'final', 'rejected', 'superseded'] as const;

interface ListQuery {
  limit?: number;
  cursor?: string;
  fields?: string;
  phase?: string;
  type?: string;
  status?: string;
}

/** A name safe to put in a `Content-Disposition` header: no controls, quotes or separators, percent-encoded as RFC 8187 asks. */
const downloadName = (name: string): string =>
  encodeURIComponent(
    [...name]
      .map((ch) => {
        const code = ch.charCodeAt(0);
        return code < 0x20 || code === 0x7f || '"\\/'.includes(ch) ? '_' : ch;
      })
      .join(''),
  ).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Types a browser shows without running anything. Only these are served `inline`; every other type is a download, so an
 * uploaded HTML or SVG file can never run as a page of this app's origin.
 */
const PASSIVE =
  /^(image\/(png|jpeg|gif|webp|avif)|audio\/[a-z0-9.+-]+|video\/(mp4|webm)|application\/pdf|text\/plain)$/;
export const isPassiveType = (mediaType: string): boolean =>
  PASSIVE.test(mediaType.split(';')[0]!.trim().toLowerCase());

export function artifactHandlers(): Handlers {
  return {
    listRunArtifacts: async (req) => {
      const { ports } = orgOf(req);
      const runId = req.params['id']!;
      const q = req.query as ListQuery;
      if (!(await ports.store.runs.get(runId))) throw notFound('Run', runId);
      if (q.status && !(STATUSES as readonly string[]).includes(q.status))
        throw new ApiProblem('validation_failed', 'Unknown status', {
          errors: [{ field: 'status', message: `"${q.status}" is not an artifact status` }],
        });
      const items = await ports.artifacts.listByRun(runId, {
        ...(q.phase ? { phaseId: q.phase } : {}),
        ...(q.type ? { type: q.type } : {}),
        ...(q.status ? { status: q.status as Artifact['status'] } : {}),
      });
      const page = paginate(items.map(presentArtifact), q);
      return pickFieldsPage(page, q.fields);
    },

    getArtifact: async (req) => {
      const a = await orgOf(req).ports.artifacts.get(req.params['id']!);
      if (!a) throw notFound('Artifact', req.params['id']);
      return presentArtifact(a);
    },

    getArtifactContent: async (req) => {
      const { artifacts } = orgOf(req).ports;
      const id = req.params['id']!;
      const a = await artifacts.get(id);
      if (!a) throw notFound('Artifact', id);
      // Content is addressed by its hash, so the hash is a strong validator.
      const neg = negotiate(req, a.size, { etag: `"${a.sha256}"`, mediaType: a.mediaType });
      if (neg.kind === 'not_modified' || neg.kind === 'unsatisfiable') return neg.response;
      const content = await artifacts.read(id, neg.range);
      if (!content) throw notFound('Artifact content', id);
      return new RawBody(Buffer.from(content.bytes), {
        status: neg.kind === 'partial' ? 206 : 200,
        mediaType: a.mediaType,
        headers: {
          ...neg.headers,
          // The bytes are whatever the uploader sent: no sniffing, no scripts, and a download unless the type is passive.
          'content-security-policy': 'sandbox',
          'content-disposition': `${isPassiveType(a.mediaType) ? 'inline' : 'attachment'}; filename*=UTF-8''${downloadName(a.name)}`,
        },
      });
    },

    listArtifactVersions: async (req) => {
      const { artifacts } = orgOf(req).ports;
      const id = req.params['id']!;
      if (!(await artifacts.get(id))) throw notFound('Artifact', id);
      const q = req.query as ListQuery;
      return pickFieldsPage(
        paginate((await artifacts.versions(id)).map(presentArtifact), q),
        q.fields,
      );
    },
  };
}

// ---- Upload ------------------------------------------------------------------

const MAX_NAME_HEADER = 1024;
const TYPE_PARAM = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SHA256 = /^[0-9a-fA-F]{64}$/;
const MEDIA_TYPE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(\s*;[\x20-\x7e]*)?$/;

const header = (req: FastifyRequest, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};
const invalid = (field: string, message: string) =>
  new ApiProblem('validation_failed', message, { errors: [{ field, message }] });

/** The label the uploader gave the bytes, or a plain `application/octet-stream`. It is never acted on. */
const mediaTypeOf = (raw: string | undefined): string =>
  raw && raw.length <= 200 && MEDIA_TYPE.test(raw.trim())
    ? raw.trim().toLowerCase()
    : 'application/octet-stream';

/**
 * `POST /artifacts`: the body is the file. It is registered on its own, with a parser that hands the request stream to
 * the artifact store untouched, so a large file is never held in memory; authentication runs before any byte is read.
 */
export async function registerUpload(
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
      url: `${API_BASE_PATH}/artifacts`,
      onRequest: async (req) => {
        const { principal, orgId } = await o.authorize(req, o.perm);
        (req as unknown as { principal: Principal; orgId: OrgId }).principal = principal;
        (req as unknown as { principal: Principal; orgId: OrgId }).orgId = orgId;
        // The media type is a label, so whatever the sender wrote (or nothing) is kept as one and the body is read as
        // plain bytes; Fastify would otherwise refuse a type it cannot parse.
        (req as unknown as { label: string }).label = mediaTypeOf(header(req, 'content-type'));
        req.headers['content-type'] = 'application/octet-stream';
      },
      handler: async (req, reply) => {
        const ctx = o.ctx();
        const { maxUploadBytes } = ctx.config.attachments;
        const { principal, orgId } = req as unknown as { principal: Principal; orgId: OrgId };

        const type = (req.query as { type?: string }).type ?? 'input';
        if (!TYPE_PARAM.test(type))
          throw invalid('type', 'The type is a short word such as "input"');

        const rawName = header(req, 'x-krama-filename');
        if (rawName === undefined || rawName.trim() === '')
          throw invalid(
            'x-krama-filename',
            'The x-krama-filename header (percent-encoded UTF-8) is required',
          );
        let original: string;
        try {
          if (rawName.length > MAX_NAME_HEADER) throw new RangeError('long');
          original = decodeURIComponent(rawName);
        } catch {
          throw invalid(
            'x-krama-filename',
            'The file name must be percent-encoded UTF-8, up to 1024 characters',
          );
        }

        const sha = header(req, 'x-krama-sha256');
        if (sha !== undefined && !SHA256.test(sha.trim()))
          throw invalid('x-krama-sha256', 'The checksum is 64 hexadecimal characters');

        // Said up front when the sender says how much is coming, so nothing is read for a file that will be refused.
        const declared = Number(header(req, 'content-length') ?? NaN);
        if (declared === 0) throw invalid('body', 'The file is empty');
        const tooLarge = () =>
          new ApiProblem(
            'payload_too_large',
            `The file is larger than the ${maxUploadBytes} bytes this server accepts`,
          );
        if (declared > maxUploadBytes) throw tooLarge();

        // Over the storage limit, nothing is read: the organisation is told before the bytes are sent.
        await ctx.krama
          .forOrg(orgId)
          .quotas.assertCanStore(Number.isFinite(declared) ? declared : 0);

        const stream = req.body as Readable | undefined;
        if (!stream || typeof stream[Symbol.asyncIterator] !== 'function')
          throw invalid('body', 'The file is empty');

        const name = safeFileName(original);
        let artifact: Artifact;
        try {
          artifact = await ctx.krama.forOrg(orgId).ports.artifacts.putStream({
            name,
            type,
            mediaType: (req as unknown as { label: string }).label,
            producer: actorOf(principal, orgId),
            stream,
            maxBytes: maxUploadBytes,
            rejectEmpty: true,
            ...(sha ? { expectedSha256: sha.trim() } : {}),
            // What the person called it, kept as it was; `name` is the one that is safe to show and to use as a path.
            meta: { originalName: original.slice(0, MAX_NAME_HEADER) },
          });
        } catch (e) {
          if (e instanceof ArtifactTooLargeError) throw tooLarge();
          if (e instanceof EmptyArtifactError) throw invalid('body', 'The file is empty');
          if (e instanceof ArtifactDigestMismatchError)
            throw invalid(
              'x-krama-sha256',
              'The SHA-256 of the uploaded bytes does not match the one given',
            );
          throw e;
        }
        return reply
          .code(201)
          .header('location', `${API_BASE_PATH}/artifacts/${artifact.id}`)
          .send(presentArtifact(artifact));
      },
    });
  });
}
