import type { OrgId, RunnerSummary } from '@kramahq/contract';
import type {
  IdGenerator,
  OAuthStorage,
  RunnerRecord,
  RunnerStore,
  SigningKeyStorage,
} from '@kramahq/engine';
import { AUTH_PATHS, type RunnerCapabilities } from '@kramahq/runner-protocol';
import type { FastifyInstance } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { IdentityService } from '../identity/service.js';
import { RunnerAuthority } from './authority.js';
import { registerInteraction } from './interaction.js';
import { registerRegistration } from './registration.js';
import {
  RunnerService,
  type RunnerAudit,
  type RunnerLinkState,
  type RunnerLive,
} from './service.js';
import { SigningKeys, type SigningKeyOptions } from './signing-keys.js';
import { RunnerVerifier, type AccessRequest, type RunnerAccess } from './verify.js';
import { deviceCodePage, deviceConfirmPage, deviceDonePage, messagePage } from './views.js';

export * from './authority.js';
export * from './dpop.js';
export * from './service.js';
export * from './updates.js';
export * from './signing-keys.js';
export * from './verify.js';
export { toRunnerKey } from './registration.js';
export { deriveKey } from './keys.js';

export interface RunnerAuthOptions {
  /** The server's public URL: the issuer. Runner attach is unavailable without one. */
  publicUrl: string;
  runners: RunnerStore;
  oauth: OAuthStorage;
  signingKeys: SigningKeyStorage;
  identity: IdentityService;
  ids: IdGenerator;
  audit: RunnerAudit;
  /** The display name of an organisation, for the approval page. */
  orgName: (orgId: OrgId) => Promise<string>;
  /** Derived from the identity key (`deriveKey`): signs the library's cookies. */
  cookieKey: Uint8Array;
  /** The hub: whether a runner is connected, and how to close its link when it is revoked. */
  hub?: {
    connected(runnerId: string): boolean;
    revoke(runnerId: string): void;
    runner(runnerId: string): { capabilities: RunnerCapabilities } | undefined;
    /** What the hub knows of a connected runner (its version, update state, backends). */
    live?(runnerId: string): RunnerLive | undefined;
    /** A runner that reaches the service only through the rescue channel (feature `rescue`). */
    fallback?(runnerId: string): RunnerSummary['fallback'];
    /** An organisation's settings changed: decide again which version its runners are steered to. */
    settingsChanged?(orgId: OrgId): void | Promise<void>;
    /** The registry's view of a runner's link (state, session, last contact). */
    link?(runnerId: string): RunnerLinkState | undefined;
    /** The runs a runner holds agents of here, with its lease on each. */
    runs?(runnerId: string): RunnerSummary['runs'];
    /**
     * Tells `listener` each time a runner's link goes quiet, with the last time it was heard from (epoch ms), so the
     * record keeps it after the hub forgets. Returns how to stop.
     */
    onQuiet?(listener: (runnerId: string, lastSeen: number) => void): () => void;
  };
  signing?: SigningKeyOptions;
  now?: () => number;
  onError?: (e: unknown, where: string) => void;
}

const BRIDGED = ['GET', 'POST', 'OPTIONS'] as const;

/**
 * Runner identity for one server (ADR-0038): the authorization server, the approval page, registration, the runners'
 * records and the verifier the connect endpoint calls. Built once at start; `register` puts its routes on the server.
 */
export class RunnerAuth {
  readonly service: RunnerService;
  readonly authority: RunnerAuthority;
  readonly verifier: RunnerVerifier;
  readonly keys: SigningKeys;
  private readonly timers: NodeJS.Timeout[] = [];
  private stopQuiet: (() => void) | undefined;
  private bridge = new WeakMap<object, (req: IncomingMessage, res: ServerResponse) => unknown>();

  private constructor(private readonly o: RunnerAuthOptions) {
    const now = o.now ?? Date.now;
    this.keys = new SigningKeys(o.signingKeys, { ...(o.signing ?? {}), now });
    this.service = new RunnerService({
      runners: o.runners,
      ids: o.ids,
      audit: o.audit,
      now: () => new Date(now()),
      ...(o.hub
        ? {
            connected: (id) => o.hub!.connected(id),
            said: (id) => {
              const c = o.hub!.runner(id)?.capabilities;
              if (!c) return undefined;
              return {
                acceptsUnattended: c.acceptsUnattended,
                ...(c.keepAwake ? { keepAwake: c.keepAwake } : {}),
              };
            },
            ...(o.hub.live ? { live: (id: string) => o.hub!.live!(id) } : {}),
            ...(o.hub.fallback ? { fallback: (id: string) => o.hub!.fallback!(id) } : {}),
            ...(o.hub.settingsChanged
              ? { onSettingsChanged: (orgId: OrgId) => o.hub!.settingsChanged!(orgId) }
              : {}),
            ...(o.hub.link ? { link: (id: string) => o.hub!.link!(id) } : {}),
            ...(o.hub.runs ? { runs: (id: string) => o.hub!.runs!(id) } : {}),
            onRevoked: (r: RunnerRecord) => o.hub!.revoke(r.id),
          }
        : {}),
      forget: async (r) => {
        if (r.grantId) await o.oauth.revokeByGrantId(r.grantId);
      },
    });
    this.authority = new RunnerAuthority({
      issuer: o.publicUrl,
      storage: o.oauth,
      runners: o.runners,
      keys: this.keys,
      service: this.service,
      cookieKeys: [Buffer.from(o.cookieKey).toString('base64url')],
      now,
      views: {
        deviceCodeForm: (_c, form, error) => deviceCodePage(form, error),
        deviceConfirm: (_c, form, name, code) => deviceConfirmPage(form, name, code),
        deviceDone: () => deviceDonePage(),
        error: (m) => messagePage('Something went wrong', m),
      },
      ...(o.onError ? { onError: o.onError } : {}),
    });
    this.verifier = new RunnerVerifier({
      connectUrl: this.authority.connectUrl,
      issuer: this.authority.issuer,
      keys: this.keys,
      storage: o.oauth,
      runners: o.runners,
      now,
      onDenied: (runnerId, reason) =>
        void this.service
          .denied(runnerId, 'runner.access.denied', { reason })
          .catch((e: unknown) => o.onError?.(e, 'runner-auth')),
    });
    // The hub forgets a runner when this server stops: its record keeps when it was last heard from.
    this.stopQuiet = o.hub?.onQuiet?.(
      (runnerId, lastSeen) =>
        void this.service
          .markSeen(runnerId, lastSeen)
          .catch((e: unknown) => o.onError?.(e, 'runner-auth last seen')),
    );
  }

  static async create(o: RunnerAuthOptions): Promise<RunnerAuth> {
    const a = new RunnerAuth(o);
    await a.authority.start();
    // Keys age, replicas rotate, artifacts expire: a quiet loop keeps all three current.
    const every = (ms: number, fn: () => Promise<unknown>, where: string) => {
      const t = setInterval(() => void fn().catch((e: unknown) => o.onError?.(e, where)), ms);
      t.unref();
      a.timers.push(t);
    };
    every(60_000, () => a.authority.refresh(), 'runner-auth keys');
    every(10 * 60_000, () => o.oauth.sweep((o.now ?? Date.now)()), 'runner-auth sweep');
    return a;
  }

  /**
   * What the runner connect endpoint calls (M13.3a) with the upgrade request: the runner's organisation, id and kind, or a
   * `RunnerAuthError` whose `status` and `challenge` are the answer. Nothing but a valid, key-bound, current token passes.
   */
  verifyRunnerAccess(
    request: AccessRequest,
    target: 'connect' | 'rescue' = 'connect',
  ): Promise<RunnerAccess> {
    return this.verifier.verify(request, target);
  }

  close(): void {
    this.stopQuiet?.();
    this.stopQuiet = undefined;
    for (const t of this.timers) clearInterval(t);
    this.timers.length = 0;
  }

  /** Puts the authorization server, the approval page and registration on the server. */
  register(app: FastifyInstance): void {
    const { authority } = this;
    const issuer = new URL(authority.issuer);
    const prefix = issuer.pathname.replace(/\/+$/, '');

    // RFC 8414: the metadata is at the well-known path, with the issuer's own path after it when it has one.
    const metadata = async (_req: unknown, reply: import('fastify').FastifyReply) =>
      reply
        .headers({ 'cache-control': 'public, max-age=300' })
        .type('application/json')
        .send(authority.metadata());
    app.get(AUTH_PATHS.metadata, metadata);
    if (prefix) app.get(`${AUTH_PATHS.metadata}${prefix}`, metadata);

    // The pages and registration read ordinary bodies (forms and JSON).
    void app.register(async (scope) => {
      scope.addContentTypeParser(
        'application/x-www-form-urlencoded',
        { parseAs: 'string', bodyLimit: 16 * 1024 },
        (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))),
      );
      registerInteraction(scope, {
        authority,
        identity: this.o.identity,
        service: this.service,
        orgName: this.o.orgName,
        ...(this.o.onError ? { onError: this.o.onError } : {}),
      });
      registerRegistration(scope, {
        authority,
        service: this.service,
        storage: this.o.oauth,
        runners: this.o.runners,
        audit: this.o.audit,
        now: this.o.now ?? Date.now,
        ...(this.o.onError ? { onError: this.o.onError } : {}),
      });
    });

    // Everything else under /oauth belongs to the library, which reads its own bodies.
    void app.register(async (scope) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_req, _payload, done) => done(null));
      scope.route({
        method: [...BRIDGED],
        url: '/oauth/*',
        handler: async (req, reply) => {
          reply.hijack();
          // The library must see the address people use, not the one a proxy forwarded to us.
          req.raw.headers['x-forwarded-proto'] = issuer.protocol.slice(0, -1);
          req.raw.headers['x-forwarded-host'] = issuer.host;
          const provider = authority.provider;
          let handle = this.bridge.get(provider);
          if (!handle) this.bridge.set(provider, (handle = provider.callback()));
          try {
            await handle(req.raw, reply.raw);
          } catch (e) {
            this.o.onError?.(e, 'runner-auth');
            if (!reply.raw.headersSent) {
              reply.raw.statusCode = 500;
              reply.raw.end();
            }
          }
        },
      });
    });
  }
}
