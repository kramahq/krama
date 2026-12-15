import { API_BASE_PATH, type OrgId } from '@kramahq/contract';
import websocket from '@fastify/websocket';
import type { RunnerHub } from '@kramahq/runner-hub';
import { webSocketTransport } from '@kramahq/runner-ws';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiProblem } from './problems.js';

/** Where runners connect. */
export const RUNNER_CONNECT_PATH = `${API_BASE_PATH}/runners/connect`;
/** The header that names the runner until its identity comes from a credential (ADR-0038, M13.3b). */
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
   * Who may connect: the caller of an upgrade request, from its bearer token only (never a cookie), and the organisation
   * it acts in. Throws a problem when the caller is not allowed. Development only, until runners have identities.
   */
  authorize: (req: FastifyRequest) => Promise<{ orgId: OrgId }>;
}

/**
 * `GET /api/v1/runners/connect`, upgraded to a WebSocket, hands the socket to the runner hub as a link transport (ADR-0035).
 *
 * DEVELOPMENT ONLY. Runner identity (ADR-0038) is not built yet, so the caller proves itself with an admin bearer token of
 * its organisation and is treated as a runner of kind `client`; the runner names itself in `X-Krama-Runner-Id`. The caller
 * of this function registers it only when the server was started with `--dev-runner-connect`, so by default the route does
 * not exist (404).
 *
 * Every refusal happens before the upgrade, as an ordinary HTTP answer: 400 (no or bad runner id), 401 (no bearer token),
 * 403 (not an admin, or a browser origin), 409 (the runner id belongs to another organisation), 429 (too many sockets).
 */
export async function registerRunnerConnect(
  app: FastifyInstance,
  o: RunnerConnectOptions,
): Promise<void> {
  const limits = { ...DEFAULT_RUNNER_CONNECT_LIMITS, ...(o.limits ?? {}) };
  const open = new Map<string, number>();
  let total = 0;
  const identities = new WeakMap<object, { orgId: OrgId; runnerId: string }>();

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
        // A browser always sends `Origin`; a runner never does. Browsers cannot set `Authorization` on a WebSocket either,
        // so this is a second wall, not the only one.
        const origin = req.headers.origin;
        if (origin !== undefined && !limits.allowedOrigins.includes(origin))
          throw new ApiProblem('forbidden', 'Runners do not connect from a browser origin');
        if (req.headers.authorization === undefined)
          throw new ApiProblem(
            'unauthenticated',
            'A bearer token is required to connect a runner',
            {
              headers: { 'www-authenticate': 'Bearer' },
            },
          );
        const { orgId } = await o.authorize(req);
        const runnerId = req.headers[RUNNER_ID_HEADER];
        if (typeof runnerId !== 'string' || !RUNNER_ID.test(runnerId))
          throw new ApiProblem(
            'bad_request',
            `The ${RUNNER_ID_HEADER} header must hold a runner id such as rnr_laptop`,
          );
        // The hub keys runners by id alone: an id in use by another organisation's runner is not available.
        const known = o.hub.runner(runnerId);
        if (known && known.orgId !== orgId)
          throw new ApiProblem('conflict', 'This runner id is in use');
        const key = `${orgId}/${runnerId}`;
        if (total >= limits.maxTotal || (open.get(key) ?? 0) >= limits.maxPerRunner)
          throw new ApiProblem('rate_limited', 'Too many runner connections', {
            headers: { 'retry-after': '5' },
          });
        identities.set(req.raw, { orgId, runnerId });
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
      o.hub.accept(transport, { orgId: who.orgId, runnerId: who.runnerId, kind: 'client' });
    },
  );
}
