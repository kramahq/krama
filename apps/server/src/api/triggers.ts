import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { API_BASE_PATH } from '@kramahq/contract';
import type { Engine } from '@kramahq/engine';
import type { FastifyInstance } from 'fastify';
import type { ApiContext } from './context.js';
import { WEBHOOK_SEEN_KIND } from '../compose.js';
import { ApiProblem } from './problems.js';

/** Most bytes a webhook body may carry. A webhook is a nudge, not an upload. */
export const WEBHOOK_BODY_LIMIT = 256 * 1024;
/** How far a signed timestamp may be from the server's clock, either way. */
export const WEBHOOK_TOLERANCE_MS = 5 * 60_000;
/** How long a delivery id is remembered. Far longer than the tolerance, so a replay cannot outlive its record. */
export const WEBHOOK_SEEN_MS = 24 * 3_600_000;
const SCHEDULE_ID = /^sch_[A-Za-z0-9]+$/;
const HEX_SHA256 = /^sha256=([0-9a-f]{64})$/i;
const DELIVERY_ID = /^[\x21-\x7e]{1,128}$/;

/** The same answer for a missing schedule, a schedule that is not a webhook one, no secret, and a wrong signature. */
const rejected = () =>
  new ApiProblem('unauthenticated', 'The signature is missing or does not match');

/** A header's value, or undefined when it is absent or empty. */
const header = (v: string | string[] | undefined): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

/** Two calls in the same millisecond must not share the engine's per-time key, or they would be merged into one run. */
let lastAt = 0;
const uniqueAt = (now: Date): Date => {
  lastAt = Math.max(now.getTime(), lastAt + 1);
  return new Date(lastAt);
};

const asPayload = (raw: Buffer): Record<string, unknown> => {
  if (raw.length === 0) return {};
  const text = raw.toString('utf8');
  let value: unknown = text;
  try {
    value = JSON.parse(text);
  } catch {
    /* not JSON: kept as the text it is */
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { body: value };
};

/**
 * `POST /triggers/webhooks/{token}`: a webhook schedule's inbound call. The token is the schedule's id, and there is no bearer
 * token on this route; the caller proves it holds the schedule's secret with HMAC-SHA256, and a delivery is accepted once.
 * Krama's scheme: `x-krama-timestamp` (unix seconds, within 5 minutes of the server clock) and `x-krama-signature:
 * sha256=<hex of HMAC(secret, timestamp + "." + body)>`. GitHub-style senders (`x-hub-signature-256`, body only) are also
 * accepted, but must name the delivery. Replays are caught by a delivery id kept for 24 hours as a `webhook.seen` job.
 * It is registered here, apart from the other routes, because the signature is over the bytes as received.
 */
export async function registerWebhook(app: FastifyInstance, ctx: () => ApiContext): Promise<void> {
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT },
      (_req, body, done) => done(null, body),
    );
    scope.route({
      method: 'POST',
      url: `${API_BASE_PATH}/triggers/webhooks/:token`,
      bodyLimit: WEBHOOK_BODY_LIMIT,
      handler: async (req, reply) => {
        const { krama } = ctx();
        const id = (req.params as { token: string }).token;
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

        // Krama's own scheme signs `<timestamp>.<body>`; GitHub-style senders sign the body alone and send no timestamp.
        const kramaSig = header(req.headers['x-krama-signature']);
        const timestamp = header(req.headers['x-krama-timestamp']);
        const github = kramaSig === undefined;
        const supplied = HEX_SHA256.exec(
          (github ? header(req.headers['x-hub-signature-256']) : kramaSig)?.trim() ?? '',
        )?.[1];

        // The URL names a schedule and no organisation: the schedule's own organisation is the one it fires in. Every
        // organisation is asked, so the work does not depend on where the schedule is.
        let secret: string | undefined;
        let found = false;
        let org: Engine | undefined;
        if (SCHEDULE_ID.test(id)) {
          for (const orgId of krama.orgs.list()) {
            const engine = krama.forOrg(orgId);
            const cur = await engine.ports.store.schedules?.get(id);
            if (cur && cur.value.trigger.type === 'webhook' && !found) {
              found = true;
              org = engine;
              secret = await engine.ports.secrets.resolve(cur.value.trigger.secretRef);
            }
          }
        }
        // The same work whatever was wrong, so timing does not say whether the id exists.
        const mac = createHmac('sha256', secret ?? randomBytes(32));
        if (!github) mac.update(`${timestamp ?? ''}.`);
        const expected = mac.update(raw).digest();
        const given = Buffer.from(supplied ?? '', 'hex');
        const same = given.length === expected.length && timingSafeEqual(given, expected);
        if (!found || !org || !secret || !same || (!github && timestamp === undefined))
          throw rejected();

        // From here the caller has shown it holds the secret, so saying what is wrong reveals nothing.
        const now = org.ports.clock.now();
        if (!github) {
          const sent = /^\d{1,12}$/.test(timestamp!) ? Number(timestamp) * 1000 : NaN;
          if (!(Math.abs(now.getTime() - sent) <= WEBHOOK_TOLERANCE_MS))
            throw new ApiProblem(
              'unauthenticated',
              'The x-krama-timestamp is not unix seconds within 5 minutes of the server clock',
            );
        }
        const named =
          header(req.headers['x-krama-delivery']) ?? header(req.headers['x-github-delivery']);
        if (named === undefined && github)
          throw new ApiProblem(
            'bad_request',
            'A call signed with x-hub-signature-256 carries no timestamp, so it needs an x-krama-delivery or x-github-delivery header to be protected against replay',
          );
        const delivery =
          named ?? createHash('sha256').update(`${timestamp}.`).update(raw).digest('hex');
        if (!DELIVERY_ID.test(delivery))
          throw new ApiProblem(
            'bad_request',
            'The delivery id must be 1 to 128 printable characters without spaces',
          );

        // Remember the delivery for a day. A second record under the same key is the replay: the queue hands back the first.
        const jobs = org.ports.store.jobs;
        if (!jobs) throw new Error('The job queue is not available');
        const nonce = randomBytes(8).toString('hex');
        const seen = await jobs.enqueue({
          kind: WEBHOOK_SEEN_KIND,
          dueAt: new Date(now.getTime() + WEBHOOK_SEEN_MS).toISOString(),
          payload: { nonce },
          owner: `webhook:${id}`,
          dedupeKey: `webhook:${id}:${delivery}`,
        });
        if (seen.payload['nonce'] !== nonce) return reply.code(200).send({ outcome: 'duplicate' });

        let result;
        try {
          result = await org.schedules.fire(
            id,
            { at: uniqueAt(now), payload: asPayload(raw) },
            { type: 'schedule', id },
          );
        } catch (e) {
          await jobs.cancel(seen.id).catch(() => undefined);
          throw e;
        }
        // Only a run that started, or one held for its machine, uses the delivery up: a sender that retries a skipped or
        // failed one must get its turn, and a held one must not be held twice.
        if (result.outcome !== 'started' && result.outcome !== 'waiting')
          await jobs.cancel(seen.id).catch(() => undefined);
        return reply.code(202).send({
          outcome: result.outcome,
          ...(result.outcome === 'started' || result.outcome === 'duplicate'
            ? { runId: result.run.id }
            : {}),
          ...(result.outcome === 'skipped' ? { reason: result.reason } : {}),
          ...(result.outcome === 'waiting' ? { reason: result.reason } : {}),
          ...(result.outcome === 'ignored' ? { status: result.status } : {}),
          ...(result.outcome === 'failed' ? { error: result.error } : {}),
        });
      },
    });
  });
}
