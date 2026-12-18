import { API_BASE_PATH, type OrgId } from '@kramahq/contract';
import websocket from '@fastify/websocket';
import {
  MAX_RESCUE_BODY_BYTES,
  RUNNER_CONNECT_PATH as RUNNER_CONNECT_SUFFIX,
  RUNNER_RESCUE_PATH as RUNNER_RESCUE_SUFFIX,
} from '@kramahq/runner-protocol';
import type { RunnerHub } from '@kramahq/runner-hub';
import { webSocketTransport } from '@kramahq/runner-ws';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RunnerAccess } from '../runner-auth/verify.js';
import { RunnerAuthError } from '../runner-auth/verify.js';
import { ApiProblem } from './problems.js';

/** Where runners connect. The audience of a runner's access token is this address on the server's public URL. */
export const RUNNER_CONNECT_PATH = `${API_BASE_PATH}${RUNNER_CONNECT_SUFFIX}`;
/** Where a runner that cannot keep its WebSocket polls (feature `rescue`, PROTOCOL.md section 8.7). */
export const RUNNER_RESCUE_PATH = `${API_BASE_PATH}${RUNNER_RESCUE_SUFFIX}`;
/** The header that names the runner in development, where its identity is not yet a credential (`--dev-runner-connect`). */
export const RUNNER_ID_HEADER = 'x-krama-runner-id';

export interface RunnerConnectLimits {
  /** Largest message either end may send, in bytes. Default 1 MiB for a link frame plus 64 KiB. */
  maxMessageBytes: number;
  /**
   * Most sockets one runner may have open at once. Default 2: the live one and the one that replaces it while the old
   * one is still being found dead.
   */
  maxPerRunner: number;
  /** Most runner sockets open at once. Default 256. */
  maxTotal: number;
  /** A socket that has said nothing and answered no ping for this long is cut. Default 60 s. */
  idleTimeoutMs: number;
  /** How often the server pings. Default 20 s. */
  pingIntervalMs: number;
  /**
   * Browser origins that may open the connection. Default none: a runner is not a browser, so a request that carries an
   * `Origin` header is refused.
   */
  allowedOrigins: readonly string[];
}

export const DEFAULT_RUNNER_CONNECT_LIMITS: RunnerConnectLimits = {
  maxMessageBytes: 1024 * 1024 + 64 * 1024,
  maxPerRunner: 2,
  maxTotal: 256,
  idleTimeoutMs: 60_000,
  pingIntervalMs: 20_000,
  allowedOrigins: [],
};

const RUNNER_ID = /^rnr_[A-Za-z0-9_-]{1,100}$/;

export interface RunnerConnectOptions {
  hub: RunnerHub;
  limits?: Partial<RunnerConnectLimits>;
  /**
   * Who a runner is, from its attach (ADR-0038): the `Authorization: DPoP` access token and the `DPoP` proof of the upgrade
   * request, checked against the runner's record. Its organisation, id and kind come from that record. Throws
   * `RunnerAuthError` when the request is not a runner that may connect.
   */
  verify?: (req: FastifyRequest, target: 'connect' | 'rescue') => Promise<RunnerAccess>;
  /**
   * Development only (`--dev-runner-connect`): who may connect with a bearer token instead, from that token only (never a
   * cookie), and the organisation it acts in. Throws a problem when the caller is not allowed. The runner names itself in
   * `X-Krama-Runner-Id` and counts as a `client` runner.
   */
  authorize?: (req: FastifyRequest) => Promise<{ orgId: OrgId }>;
  /**
   * Accept the one-time join token of a hosted sandbox (`Authorization: Bearer krj1.…`, minted by the provisioner) as a
   * third credential beside `verify` and `authorize`. The hub checks it and admits the runner as `hosted` for its one run;
   * the organisation and runner id come from the token.
   */
  joinTokens?: boolean;
}

const JOIN_PREFIX = 'krj1.';

/**
 * `GET /api/v1/runners/connect`, upgraded to a WebSocket, hands the socket to the runner hub as a link transport (ADR-0035).
 * Beside it, `POST /api/v1/runners/rescue` is the rescue channel (feature `rescue`): a runner that cannot keep the
 * WebSocket polls there, authenticated exactly like the connection request, and gets one directive from the hub.
 *
 * A runner proves who it is with an access token bound to its device key and a DPoP proof for this very request
 * (`verify`, ADR-0038); its organisation, id and kind are those of its record, never what it says. With
 * `--dev-runner-connect` an admin bearer token also works, for development (`authorize`). The caller of this function
 * registers the route only when one of the two is available, so otherwise it does not exist (404).
 *
 * Every refusal happens before the upgrade, as an ordinary HTTP answer: 400 (no or bad runner id, in development), 401 (no
 * or bad credential, a revoked runner), 403 (not an admin in development, or a browser origin), 409 (the runner id
 * belongs to another organisation), 429 (too many sockets).
 */
export async function registerRunnerConnect(
  app: FastifyInstance,
  o: RunnerConnectOptions,
): Promise<void> {
  const limits = { ...DEFAULT_RUNNER_CONNECT_LIMITS, ...(o.limits ?? {}) };
  const open = new Map<string, number>();
  let total = 0;
  const identities = new WeakMap<
    object,
    { orgId: OrgId; runnerId: string; kind: 'client' | 'hosted'; joinToken?: string }
  >();

  /**
   * Who is asking, from the credential of the request and never from its body: the runner's DPoP-bound token and a
   * proof for this very request (`target` says which address the proof must name), a hosted sandbox's join token
   * (checked, not used up), or in development an admin bearer token and the runner id header. Throws a problem when the
   * request is not a runner that may connect. The rescue poll is authenticated exactly like the connection request.
   */
  async function identify(
    req: FastifyRequest,
    target: 'connect' | 'rescue',
  ): Promise<{ orgId: OrgId; runnerId: string; kind: 'client' | 'hosted'; joinToken?: string }> {
    // A browser always sends `Origin`; a runner never does. Browsers cannot set `Authorization` on a WebSocket either,
    // so this is a second wall, not the only one.
    const origin = req.headers.origin;
    if (origin !== undefined && !limits.allowedOrigins.includes(origin))
      throw new ApiProblem('forbidden', 'Runners do not connect from a browser origin');
    const authorization = req.headers.authorization;
    const bearer = /^Bearer (.+)$/i.exec(authorization ?? '')?.[1];
    const isJoin = o.joinTokens === true && bearer?.startsWith(JOIN_PREFIX) === true;
    const challenges = [
      ...(o.verify ? ['DPoP algs="EdDSA ES256"'] : []),
      ...(o.authorize || o.joinTokens ? ['Bearer'] : []),
    ];
    const challenge = challenges.join(', ') || 'Bearer';
    if (authorization === undefined)
      throw new ApiProblem('unauthenticated', 'A credential is required to connect a runner', {
        headers: { 'www-authenticate': challenge },
      });
    let orgId: OrgId;
    let runnerId: string;
    let kind: 'client' | 'hosted' = 'client';
    if (isJoin) {
      // Checked here, answered as an ordinary refusal; used up only when the connection is handed to the hub.
      const scope = o.hub.peekJoin(bearer!);
      if (!scope)
        throw new ApiProblem('unauthenticated', 'The join token is not valid', {
          headers: { 'www-authenticate': challenge },
        });
      orgId = scope.orgId as OrgId;
      runnerId = scope.runnerId;
      kind = 'hosted';
    } else if (o.verify && /^dpop /i.test(authorization)) {
      try {
        const who = await o.verify(req, target);
        orgId = who.orgId as OrgId;
        runnerId = who.runnerId;
        kind = who.kind;
      } catch (e) {
        if (e instanceof RunnerAuthError)
          throw new ApiProblem(e.status === 403 ? 'forbidden' : 'unauthenticated', e.message, {
            headers: { 'www-authenticate': e.challenge },
          });
        throw e;
      }
    } else if (o.authorize) {
      ({ orgId } = await o.authorize(req));
      const named = req.headers[RUNNER_ID_HEADER];
      if (typeof named !== 'string' || !RUNNER_ID.test(named))
        throw new ApiProblem(
          'bad_request',
          `The ${RUNNER_ID_HEADER} header must hold a runner id such as rnr_laptop`,
        );
      runnerId = named;
    } else {
      throw new ApiProblem('unauthenticated', 'This credential is not accepted here', {
        headers: { 'www-authenticate': challenge },
      });
    }
    return { orgId, runnerId, kind, ...(isJoin ? { joinToken: bearer! } : {}) };
  }

  await app.register(websocket, {
    options: {
      maxPayload: limits.maxMessageBytes,
      perMessageDeflate: false,
    },
  });

  app.get(
    RUNNER_CONNECT_PATH,
    {
      websocket: true,
      onRequest: async (req) => {
        const { orgId, runnerId, kind, joinToken } = await identify(req, 'connect');
        // The hub keys runners by id alone: an id in use by another organisation's runner is not available.
        const known = o.hub.runner(runnerId);
        if (known && known.orgId !== orgId)
          throw new ApiProblem('conflict', 'This runner id is in use');
        const key = `${orgId}/${runnerId}`;
        if (total >= limits.maxTotal || (open.get(key) ?? 0) >= limits.maxPerRunner)
          throw new ApiProblem('rate_limited', 'Too many runner connections', {
            headers: { 'retry-after': '5' },
          });
        identities.set(req.raw, { orgId, runnerId, kind, ...(joinToken ? { joinToken } : {}) });
      },
    },
    (socket, req) => {
      const who = identities.get(req.raw);
      if (!who) {
        socket.close(1008, 'not authorised');
        return;
      }
      const key = `${who.orgId}/${who.runnerId}`;
      total++;
      open.set(key, (open.get(key) ?? 0) + 1);
      const transport = webSocketTransport(socket, {
        keepAlive: { intervalMs: limits.pingIntervalMs, timeoutMs: limits.idleTimeoutMs },
      });
      transport.onClose(() => {
        total--;
        const n = (open.get(key) ?? 1) - 1;
        if (n <= 0) open.delete(key);
        else open.set(key, n);
      });
      if (who.joinToken) {
        try {
          o.hub.acceptJoin(transport, who.joinToken);
        } catch {
          // The hub closed the transport; the token is not echoed anywhere.
        }
        return;
      }
      o.hub.accept(transport, { orgId: who.orgId, runnerId: who.runnerId, kind: who.kind });
    },
  );

  // The rescue channel (feature `rescue`): one JSON poll, held by the hub's desk for up to 50 s, answered with one
  // directive. It carries no frame: the desk refuses a body with a frame, an address or a credential (400).
  let held = 0;
  app.post(RUNNER_RESCUE_PATH, { bodyLimit: MAX_RESCUE_BODY_BYTES * 2 }, async (req, reply) => {
    const who = await identify(req, 'rescue');
    const known = o.hub.runner(who.runnerId);
    if (known && known.orgId !== who.orgId)
      throw new ApiProblem('conflict', 'This runner id is in use');
    if (held >= limits.maxTotal)
      throw new ApiProblem('rate_limited', 'Too many runners waiting', {
        headers: { 'retry-after': '30' },
      });
    // A poll whose caller went away is answered (and forgotten) at once.
    const gone = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) gone.abort();
    });
    held++;
    try {
      const r = await o.hub.rescue.poll(
        { orgId: who.orgId, runnerId: who.runnerId, kind: who.kind },
        req.body,
        gone.signal,
      );
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    } finally {
      held--;
    }
  });
}
