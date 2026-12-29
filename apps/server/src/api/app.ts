import { createHash, randomUUID, timingSafeEqual as safeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import {
  API_BASE_PATH,
  CSRF_HEADER,
  ORG_HEADER,
  ORG_LOCAL,
  ROUTES,
  buildOpenApi,
  type OrgId,
  type RouteDef,
} from '@kramahq/contract';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Krama } from '../compose.js';
import { TokenAuth, orgFor, satisfies, type Principal } from './auth.js';
import { isLoopback, type ServerConfig } from './config.js';
import type { ApiContext, ApiReply, Handler, Handlers, StreamHandlers } from './context.js';
import { STREAMED } from './context.js';
import { eventStreams } from './events.js';
import { OperationRegistry, operationHandlers, type Operations } from './operations.js';
import { SharedRequests } from './shared-requests.js';
import { etagOf, notModified, parseIfMatch, Versioned } from './helpers.js';
import { IDEMPOTENCY_HEADER, IdempotencyStore, type StoredResponse } from './idempotency.js';
import { Preferences, platformHandlers } from './platform.js';
import { RawBody } from './raw.js';
import { hasUi, serveUi } from './ui.js';
import { registerInstallScripts } from './install-scripts.js';
import { scheduleHandlers } from './schedules.js';
import { registerWebhook } from './triggers.js';
import { quotaHandlers } from './quotas.js';
import { sandboxHandlers } from './sandboxes.js';
import { workHandlers } from './work.js';
import { workspaceHandlers } from './workspaces.js';
import { artifactHandlers, registerUpload } from './artifacts.js';
import { auditHandlers, registerBundleVerify } from './audit.js';
import { packHandlers } from './packs.js';
import { studioHandlers } from './studio.js';
import { agentPoolHandlers } from './agent-pool.js';
import { transcriptHandlers } from './transcript.js';
import { changeHandlers } from './changes.js';
import { catalogHandlers } from './catalog.js';
import { ApiProblem, toProblem, validationProblem } from './problems.js';
import { registerRunnerConnect, type RunnerConnectLimits } from './runner-connect.js';
import { identityHandlers, registerSignIn } from './identity.js';
import { runnerHandlers } from './runners.js';
import { systemHealthHandlers } from './system-health.js';
import { secretHandlers } from './secrets.js';
import { toolHandlers } from './tools.js';
import { agentCatalogueHandlers } from './agent-catalogue.js';
import { gitHomeHandlers } from './git-home.js';
import { RunnerAuth } from '../runner-auth/index.js';
import { IdentityService } from '../identity/service.js';
import { syncIdentityFile } from '../identity/storage.js';

export interface ApiOptions {
  krama: Krama;
  config: ServerConfig;
  /** Who the static token stands for (default: the local administrator). Tests and embedding hosts set a narrower one. */
  principal?: Principal;
  /** Route handlers by `operationId`, layered over the platform ones. A route with none answers 501. */
  handlers?: Handlers;
  /** Check every success body against its contract schema. On in tests, off in production. */
  validateResponses?: boolean;
  idempotency?: IdempotencyStore;
  /**
   * Whether a newly created run is handed to the orchestrator at once (default). Off, a run stays in `planning` until
   * something else starts it, which is what route tests want.
   */
  autoStartRuns?: boolean;
  /** Told after a pack is installed or updated. Never waited for. */
  onPackInstalled?: ApiContext['onPackInstalled'];
  /** Idle event streams send a comment this often (ms). */
  heartbeatMs?: number;
  /** Most event streams open at once (default 100). */
  maxStreams?: number;
  /** Reported as `engineVersion`; defaults to this package's version. */
  version?: string;
  logger?: boolean;
  /**
   * Sign-in with identity providers (ADR-0038). Default: one over the database (`krama.identity`), with the identity
   * file's connections written into it at start.
   */
  identity?: IdentityService;
  /** Limits of the development runner endpoint (`--dev-runner-connect`); tests make them small. */
  runnerConnect?: Partial<RunnerConnectLimits>;
  /**
   * Runner identity (ADR-0038): the OAuth authorization server for runners, their records and the connect verifier. Default:
   * one over the database when the server knows its public URL; none otherwise.
   */
  runnerAuth?: RunnerAuth | undefined;
}

/** Two tokens compared without telling how much of them matched. */
const sameToken = (a: string, b: string): boolean =>
  safeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/** The sign-in steps a browser follows; they answer with redirects and are registered on their own. */
const SIGN_IN_ROUTES = new Set(['signIn', 'signInToOrganization', 'completeSignIn']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Builds the identity service a configuration describes, over the database: people, connections, sessions and sign-in
 * attempts outlive a restart and are shared by every replica. The identity file's connections are synchronised in first.
 */
export async function identityFromConfig(
  krama: Krama,
  config: ServerConfig,
): Promise<IdentityService> {
  const minutes = (m: number | undefined) => (m === undefined ? undefined : m * 60_000);
  const maxAgeMs = minutes(config.identity?.session?.maxAgeMinutes);
  const idleMs = minutes(config.identity?.session?.idleMinutes);
  await syncIdentityFile(krama.identity, config.identity?.connections ?? []);
  return new IdentityService({
    directory: krama.identity.directory,
    sessions: krama.identity.sessions,
    attempts: krama.identity.attempts,
    publicUrl: config.publicUrl,
    ids: krama.ports.ids,
    session: { ...(maxAgeMs ? { maxAgeMs } : {}), ...(idleMs ? { idleMs } : {}) },
    // A provider on loopback is reachable only when the server itself is a loopback (local) install.
    allowLoopbackProviders: isLoopback(config.host),
    // The operator's proxy and private-network allow-list for providers (docs/integrations-egress.md).
    providerProxy: config.policy.integrations.proxy,
    privateNetwork: config.policy.integrations.privateNetwork.identity,
    audit: (orgId, kind, actor, subject, detail) =>
      krama.control(orgId)(kind, actor, subject, detail),
  });
}

/**
 * Builds runner identity for a configuration: over the database, with the hub for revocation, and with the keys it
 * encrypts and signs derived from the identity key. Absent when the server has no public URL (an issuer needs one), or
 * has plain http on a non-loopback address.
 */
export async function runnerAuthFromConfig(
  krama: Krama,
  config: ServerConfig,
  identity: IdentityService,
): Promise<RunnerAuth | undefined> {
  if (!config.publicUrl) return undefined;
  const url = new URL(config.publicUrl);
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) return undefined;
  const hub = krama.runners.hub;
  return RunnerAuth.create({
    publicUrl: config.publicUrl,
    runners: krama.identity.runners,
    oauth: krama.identity.oauth,
    signingKeys: krama.identity.signingKeys,
    identity,
    ids: krama.ports.ids,
    audit: (orgId, kind, actor, subject, detail) =>
      krama.control(orgId)(kind, actor, subject, detail),
    orgName: async (orgId) => (await krama.orgs.get(orgId))?.name ?? orgId,
    cookieKey: krama.identity.deriveKey('runner-auth-cookies'),
    hub: {
      connected: (id) => hub.runner(id)?.connected ?? false,
      revoke: (id) => void hub.revoke(id),
      runner: (id) => hub.runner(id),
      live: (id) => {
        const r = hub.runner(id);
        if (!r) return undefined;
        return {
          version: r.version,
          ...(r.update ? { update: r.update } : {}),
          draining: r.draining,
          ...(r.lastUpdate ? { lastUpdate: r.lastUpdate } : {}),
          backends: r.capabilities.backends,
        };
      },
      settingsChanged: (orgId) => hub.refreshUpdates(orgId),
      fallback: (id) => hub.fallback(id),
      link: (id) => hub.registry.get(id),
      runs: (id) => hub.runsOf(id),
      onQuiet: (listener) =>
        hub.registry.subscribe((status, previous) => {
          if (status.state === 'disconnected' && previous !== 'disconnected')
            listener(status.runnerId, status.lastSeen);
        }),
    },
  });
}

/** How often ended sessions and expired sign-in attempts are removed. */
const IDENTITY_SWEEP_MS = 10 * 60_000;

/**
 * The version of the package this code was installed with: the nearest package.json above this file. That is the
 * server's own in a checkout or an image, and the `kramahq` package's when the server is bundled into it.
 */
export const packageVersion = (): string => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    try {
      const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      return typeof p.version === 'string' ? p.version : '0.0.0';
    } catch {
      const up = dirname(dir);
      if (up === dir) return '0.0.0';
      dir = up;
    }
  }
};

/** Loopback origins (any port) are always allowed: the UI dev server and the bundled UI run there. */
const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

const hostOf = (header: string | undefined): string => {
  const h = (header ?? '').toLowerCase();
  return h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.replace(/:\d+$/, '');
};

/**
 * Builds the `/api/v1` HTTP server over a composed Krama. Everything cross-cutting lives here (auth, problem+json,
 * validation, idempotency, ETags, the OpenAPI document) so route handlers only translate a request into engine calls.
 */
export async function buildApi(o: ApiOptions): Promise<FastifyInstance> {
  const { krama, config } = o;
  const eventsOf = (orgId: OrgId) => krama.forOrg(orgId).ports.events;
  // Servers that share a database answer for each other. Alone, a server keeps both in its memory.
  const shared =
    krama.requests &&
    new SharedRequests({ ...krama.requests, events: eventsOf, ids: krama.ports.ids });
  const operations: Operations = shared ?? new OperationRegistry(eventsOf, krama.ports.ids);
  const identity = o.identity ?? (await identityFromConfig(krama, config));
  const runnerAuth =
    'runnerAuth' in o ? o.runnerAuth : await runnerAuthFromConfig(krama, config, identity);
  const ctx: ApiContext = {
    krama,
    config,
    version: o.version ?? packageVersion(),
    operations,
    identity,
    runnerAuth,
    ...(o.onPackInstalled ? { onPackInstalled: o.onPackInstalled } : {}),
  };
  const tickets = krama.downloads.tickets;
  const events = eventStreams({
    tickets,
    ...(o.heartbeatMs ? { heartbeatMs: o.heartbeatMs } : {}),
    ...(o.maxStreams ? { maxStreams: o.maxStreams } : {}),
  });
  const auth = new TokenAuth(config.token, o.principal);
  const idem = o.idempotency ?? new IdempotencyStore();
  /** Takes an `Idempotency-Key` for a request: what was answered to it before, or what to do with the answer now. */
  const takeKey = async (
    orgId: OrgId,
    caller: string,
    key: string,
    fp: string,
  ): Promise<
    | { replay: StoredResponse }
    | { complete(r: StoredResponse): Promise<void>; abandon(): Promise<void> }
  > => {
    if (shared && !o.idempotency) {
      const taken = await shared.take(orgId, caller, key, fp);
      if ('replay' in taken) return taken;
      const { claim } = taken;
      return { complete: (r) => shared.complete(claim, r), abandon: () => shared.abandon(claim) };
    }
    const scope = `${orgId}:${caller}`;
    const replay = idem.begin(scope, key, fp);
    if (replay) return { replay };
    return {
      complete: async (r) => idem.complete(scope, key, r),
      abandon: async () => idem.abandon(scope, key),
    };
  };
  const handlers: Handlers = {
    ...platformHandlers(
      new Preferences(config.home, krama.documents?.document(ORG_LOCAL, 'preferences.json')),
    ),
    ...events.handlers,
    ...operationHandlers(),
    ...workHandlers({ autoStart: o.autoStartRuns ?? true }),
    ...scheduleHandlers(),
    ...workspaceHandlers(),
    ...artifactHandlers(),
    ...transcriptHandlers(),
    ...changeHandlers(),
    ...auditHandlers(),
    ...catalogHandlers(),
    // After the catalogue's, so the manifest is the installed one's.
    ...packHandlers(),
    ...studioHandlers(),
    ...agentPoolHandlers(),
    ...identityHandlers({ identity, tokenAuth: auth, ids: krama.ports.ids }),
    ...quotaHandlers(),
    ...sandboxHandlers(),
    ...runnerHandlers(),
    ...systemHealthHandlers(),
    ...secretHandlers(),
    ...toolHandlers(),
    ...agentCatalogueHandlers(),
    ...gitHomeHandlers(),
    ...(o.handlers ?? {}),
  };
  const streams: StreamHandlers = events.streams;
  const loopbackOnly = isLoopback(config.host);

  const app = Fastify({
    logger: o.logger ?? false,
    bodyLimit: config.bodyLimit,
    genReqId: () => `req_${randomUUID()}`,
    routerOptions: { ignoreTrailingSlash: true },
  });

  // An open event stream is an in-flight request, and `onClose` waits for those, so streams are ended earlier, in
  // `preClose`; otherwise closing the server would wait for them forever.
  app.addHook('preClose', async () => events.closeAll());

  // Sessions and attempts also end when touched; this removes those nobody comes back for.
  const sweeper = setInterval(
    () => void identity.sweep().catch(() => undefined),
    IDENTITY_SWEEP_MS,
  );
  sweeper.unref();
  app.addHook('onClose', async () => {
    clearInterval(sweeper);
    await shared?.close();
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    // DNS-rebinding guard: a loopback-bound server only answers requests addressed to a loopback name.
    if (loopbackOnly && !isLoopback(hostOf(req.headers.host)))
      throw new ApiProblem('forbidden', 'Requests must be addressed to a loopback host');
  });

  await app.register(cors, {
    origin: (origin, cb) =>
      cb(null, !origin || LOOPBACK_ORIGIN.test(origin) || config.corsOrigins.includes(origin)),
    exposedHeaders: ['etag', 'content-range', 'x-request-id', 'retry-after', 'location'],
    allowedHeaders: [
      'authorization',
      'content-type',
      'idempotency-key',
      'if-match',
      'if-none-match',
      'last-event-id',
      'x-krama-filename',
      'x-krama-sha256',
      CSRF_HEADER,
      ORG_HEADER,
    ],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  app.setErrorHandler((err, req, reply) => {
    const p = toProblem(err, req.id);
    if (p.problem.status >= 500) req.log.error({ err }, 'unhandled error');
    return reply
      .code(p.problem.status)
      .headers(p.headers)
      .type('application/problem+json')
      .send(p.problem);
  });
  const uiDir = hasUi(config.uiDir) ? config.uiDir : undefined;
  app.setNotFoundHandler(async (req, reply) => {
    if (uiDir && (await serveUi(uiDir, req, reply))) return reply;
    const p = new ApiProblem('not_found', 'No such route');
    return reply.code(404).type('application/problem+json').send(p.problem);
  });

  const unauthenticated = () =>
    new ApiProblem('unauthenticated', 'A valid bearer token or sign-in session is required', {
      headers: { 'www-authenticate': 'Bearer' },
    });

  /**
   * The caller: the bearer token when one is sent (it alone decides), else the sign-in session cookie. A request that
   * changes something with the cookie must carry the session's CSRF token and come from no foreign origin.
   */
  const authenticate = async (req: FastifyRequest): Promise<Principal> => {
    if (req.headers.authorization !== undefined) {
      const principal = auth.authenticate(req.headers.authorization);
      if (!principal) throw unauthenticated();
      return principal;
    }
    // The session and the person it is for, read together (issue #91).
    const found = await identity.signedIn(req.headers.cookie);
    if (!found) throw unauthenticated();
    if (!SAFE_METHODS.has(req.method)) {
      const origin = req.headers.origin;
      if (origin !== undefined && !sameOrigin(origin))
        throw new ApiProblem('forbidden', 'This request comes from another site');
      if (!identity.csrfMatches(found.session, req.headers[CSRF_HEADER]))
        throw new ApiProblem(
          'forbidden',
          `A request made with the session needs the ${CSRF_HEADER} header`,
        );
    }
    if (!found.principal) throw unauthenticated();
    return found.principal;
  };

  /** Origins that may make requests with the session cookie: this server's own and the configured app origins. */
  const sameOrigin = (origin: string): boolean => {
    if (config.publicUrl && new URL(config.publicUrl).origin === origin) return true;
    return LOOPBACK_ORIGIN.test(origin) || config.corsOrigins.includes(origin);
  };

  /** Authenticates, picks the organisation (`X-Krama-Org`) and checks the role the route needs there. */
  const authorize = async (
    req: FastifyRequest,
    perm: string,
    principal?: Principal,
  ): Promise<{ principal: Principal; orgId: OrgId }> => {
    const p = principal ?? (await authenticate(req));
    const orgId = orgFor(p, req.headers[ORG_HEADER]);
    // An organisation created since start-up (by another process on the same database) is picked up here; one the
    // database does not hold stays unknown, and its first use answers `org_unavailable`.
    await krama.orgs.ensure(orgId);
    if (!satisfies(p, perm, orgId))
      throw new ApiProblem('forbidden', `This needs the ${perm} role`);
    return { principal: p, orgId };
  };

  const ticketPrincipal = async (ticket: string, scope?: string): Promise<Principal> => {
    const principal = await tickets.consumeAnywhere(ticket, scope);
    if (!principal)
      throw new ApiProblem('unauthenticated', 'The ticket is invalid, expired or already used', {
        headers: { 'www-authenticate': 'Bearer' },
      });
    return principal;
  };

  // The webhook route reads its body raw, to check the signature over exactly the bytes sent, and an upload streams its
  // body to the artifact store; both are registered on their own below.
  for (const r of ROUTES)
    if (r.operationId !== 'receiveWebhook' && !r.rawBody && !SIGN_IN_ROUTES.has(r.operationId))
      registerRoute(app, r);
  await registerWebhook(app, () => ctx);
  const upload = ROUTES.find((r) => r.operationId === 'uploadArtifact')!;
  await registerUpload(app, { ctx: () => ctx, authorize, perm: upload.perm });
  const verifyBundle = ROUTES.find((r) => r.operationId === 'verifyAuditBundle')!;
  await registerBundleVerify(app, { ctx: () => ctx, authorize, perm: verifyBundle.perm });
  registerSignIn(app, identity);
  registerInstallScripts(app, config);
  // For a load balancer or Kubernetes: no credential, and nothing about any organisation. `healthz`: the process is up.
  // `readyz`: it can take requests (the database answers; it has joined the replicas; it is not shutting down).
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    const r = await krama.readiness().catch(() => ({ ready: false, checks: { server: 'error' } }));
    return reply
      .code(r.ready ? 200 : 503)
      .send({ status: r.ready ? 'ready' : 'not ready', checks: r.checks });
  });
  // Metrics for a scraper (M13.6c), only where the operator turned them on: the route does not exist otherwise.
  if (config.metrics) {
    const want = config.metrics.token;
    app.get('/metrics', async (req, reply) => {
      const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
      if (want && !(given && sameToken(given, want)))
        return reply.code(401).header('www-authenticate', 'Bearer').send('unauthorized\n');
      return reply
        .header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
        .send(await krama.metrics.render());
    });
  }
  runnerAuth?.register(app);
  app.addHook('onClose', async () => runnerAuth?.close());
  // Runners connect with the identity they attached with (ADR-0038). Development adds an admin bearer token
  // (`--dev-runner-connect`). Where sandboxes are provisioned, the one-time join token of a sandbox is a third credential.
  // With none of the three, the route does not exist.
  if (config.devRunnerConnect || runnerAuth || krama.runners.hosted)
    await registerRunnerConnect(app, {
      hub: krama.runners.hub,
      ...(o.runnerConnect ? { limits: o.runnerConnect } : {}),
      ...(runnerAuth
        ? { verify: (req, target) => runnerAuth.verifyRunnerAccess(req, target) }
        : {}),
      joinTokens: krama.runners.hosted !== undefined,
      ...(config.devRunnerConnect
        ? {
            // The bearer token alone, never a sign-in cookie, and an admin of the organisation it acts in.
            authorize: async (req) => {
              const principal = auth.authenticate(req.headers.authorization);
              if (!principal) throw unauthenticated();
              const { orgId } = await authorize(req, 'admin', principal);
              return { orgId };
            },
          }
        : {}),
    });

  // Agents are handed download links built from the address the server really listens on, unless told otherwise.
  app.addHook('onListen', async () => {
    const a = app.server.address();
    if (!krama.downloads.baseUrl && a && typeof a === 'object') {
      const host = a.family === 'IPv6' ? `[${a.address}]` : a.address;
      krama.downloads.baseUrl = `http://${host === '0.0.0.0' || host === '[::]' ? '127.0.0.1' : host}:${a.port}`;
    }
  });

  function registerRoute(a: FastifyInstance, r: RouteDef) {
    const url = `${API_BASE_PATH}${r.path.replace(/\{(\w+)\}/g, ':$1')}`;
    const wantsKey = r.method === 'POST' && r.idempotent === true;
    a.route({
      method: r.method,
      url,
      // Authentication runs before the body is parsed or validated, so an anonymous caller learns nothing.
      onRequest: async (req) => {
        if (r.perm === 'public') return;
        // A browser stream cannot send the header, so a stream route also takes a single-use `?ticket=`.
        const ticket =
          r.stream && !req.headers.authorization
            ? (req.query as { ticket?: string }).ticket
            : undefined;
        // A file link handed to an agent carries a ticket for that one artifact, which no other route accepts.
        const fileTicket =
          r.operationId === 'getArtifactContent' && !req.headers.authorization
            ? (req.query as { ticket?: string }).ticket
            : undefined;
        const fromTicket =
          ticket !== undefined
            ? await ticketPrincipal(ticket)
            : fileTicket !== undefined
              ? await ticketPrincipal(fileTicket, `artifact:${(req.params as { id: string }).id}`)
              : undefined;
        const { principal, orgId } = await authorize(req, r.perm, fromTicket);
        (req as unknown as { principal: Principal; orgId: OrgId }).principal = principal;
        (req as unknown as { principal: Principal; orgId: OrgId }).orgId = orgId;
      },
      handler: async (req, reply) => {
        const principal = (req as unknown as { principal?: Principal }).principal ?? {
          id: 'anonymous',
          name: 'Anonymous',
          memberships: [],
          permissions: [],
        };
        // A public route acts in the built-in organisation; every other carries the caller's.
        const orgId = (req as unknown as { orgId?: OrgId }).orgId ?? ORG_LOCAL;

        let query: unknown = req.query;
        if (r.query) {
          const parsed = r.query.safeParse(req.query);
          if (!parsed.success) throw validationProblem('query', parsed.error);
          query = parsed.data;
        }
        let body: unknown = req.body;
        if (r.body && r.method !== 'GET') {
          const parsed = r.body.safeParse(req.body ?? {});
          if (!parsed.success) throw validationProblem('body', parsed.error);
          body = parsed.data;
        }

        const ifMatch = r.ifMatch
          ? parseIfMatch(req.headers['if-match'] as string | undefined, true)
          : undefined;
        const apiReq = {
          params: req.params as Record<string, string>,
          query,
          body,
          headers: req.headers,
          principal,
          orgId,
          ifMatch,
          idempotencyKey: undefined,
          requestId: req.id,
          ctx,
        };
        if (r.stream) {
          const streamHandler = streams[r.operationId];
          if (!streamHandler)
            throw new ApiProblem(
              'not_implemented',
              `${r.operationId} is not available on this server yet`,
            );
          const reply1 = reply as FastifyReply;
          const out = await streamHandler(apiReq, {
            req: req.raw,
            hijack: () => {
              reply1.hijack();
              return reply1.raw;
            },
            headers: Object.fromEntries(
              Object.entries(reply1.getHeaders()).map(([k, v]) => [k, String(v)]),
            ),
          });
          if (out === STREAMED) return reply1;
          if (o.validateResponses && r.response && out !== undefined) {
            const check = r.response.safeParse(out);
            if (!check.success)
              throw new Error(
                `${r.operationId} returned a body that breaks the contract: ` +
                  check.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
              );
          }
          return reply1.code(200).send(out);
        }
        const handler: Handler | undefined = handlers[r.operationId];
        if (!handler)
          throw new ApiProblem(
            'not_implemented',
            `${r.operationId} is not available on this server yet`,
          );

        const key = wantsKey ? (req.headers[IDEMPOTENCY_HEADER] as string | undefined) : undefined;
        const send = async (): Promise<{
          status: number;
          body: unknown;
          headers: Record<string, string>;
        }> => {
          const headers: Record<string, string> = {};
          let status: number = r.status ?? 200;
          const rep: ApiReply = {
            code: (s) => void (status = s),
            header: (n, v) => void (headers[n.toLowerCase()] = v),
          };
          let result = await handler(
            {
              params: req.params as Record<string, string>,
              query,
              body,
              headers: req.headers,
              principal,
              orgId,
              ifMatch,
              idempotencyKey: key,
              requestId: req.id,
              ctx,
            },
            rep,
          );
          if (result instanceof Versioned) {
            headers['etag'] = etagOf(result.version);
            if (
              r.method === 'GET' &&
              notModified(req.headers['if-none-match'] as string | undefined, result.version)
            )
              return { status: 304, body: undefined, headers };
            result = result.body;
          }
          if (result instanceof RawBody)
            return {
              status: result.status,
              body: result.body,
              headers: { ...headers, ...result.o.headers, 'content-type': result.o.mediaType },
            };
          if (o.validateResponses && r.response && result !== undefined) {
            const check = r.response.safeParse(result);
            if (!check.success)
              throw new Error(
                `${r.operationId} returned a body that breaks the contract: ` +
                  check.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
              );
          }
          return {
            status: r.response ? status : 204,
            body: r.response ? result : undefined,
            headers,
          };
        };

        const reply0 = reply as FastifyReply;
        const emit = (
          res: { status: number; body: unknown; headers: Record<string, string> },
          replayed = false,
        ) => {
          reply0.code(res.status).headers(res.headers);
          if (replayed) reply0.header('idempotent-replayed', 'true');
          return res.status === 204 || res.status === 304 ? reply0.send() : reply0.send(res.body);
        };

        if (key === undefined) return emit(await send());

        const fp = IdempotencyStore.fingerprint(r.method, req.url, body);
        const taken = await takeKey(orgId, principal.id, key, fp);
        if ('replay' in taken) return emit(taken.replay, true);
        try {
          const res = await send();
          await taken.complete(res);
          return emit(res);
        } catch (e) {
          // A deliberate client error (4xx) is part of the answer to this key; anything else may be retried.
          if (e instanceof ApiProblem && e.problem.status < 500)
            await taken.complete({
              status: e.problem.status,
              body: e.problem,
              headers: { 'content-type': 'application/problem+json', ...e.headers },
            });
          else await taken.abandon();
          throw e;
        }
      },
    });
  }

  // The OpenAPI document is generated from the same route table the server registers.
  const openapi = buildOpenApi(ctx.version);
  app.get(`${API_BASE_PATH}/openapi.json`, async () => openapi);

  // Agents that Krama does not call itself report here with their per-instance token (not the user's token).
  // The body is left unread: the collector enforces its own size cap and parses it.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, _payload, done) => done(null));
    scope.route({
      method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      url: '/agent-events',
      handler: async (req, reply) => {
        reply.hijack();
        await krama.collector.handle(req.raw, reply.raw);
      },
    });
  });

  return app;
}
