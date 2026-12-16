import {
  DEFAULT_LINK_LIMITS,
  RUNNER_PROTOCOL_SUPPORTED,
  UPDATE_POLICY_FEATURE,
  checkFrame,
  negotiateFeatures,
  negotiateProtocol,
  versionMismatch,
  type CloseCode,
  type EndpointStreamOpen,
  type Hello,
  type LinkLimits,
  type ProtocolRange,
  type Reject,
  type RelayStreamOpen,
  type RunnerKind,
  type RunnerMethod,
  type ServerMethod,
  type SessionResume,
  type UpdateNotice,
  type Welcome,
} from '@kramahq/runner-protocol';

import { systemClock, type Clock } from './clock.js';
import { memoryReplayGuard, type ReplayGuard } from './replay.js';
import {
  LinkSession,
  mayReconnectAfter,
  type AgentOpenSpec,
  type IncomingStream,
  type OutgoingStream,
  type RequestInfo,
} from './session.js';
import type { Transport } from './transport.js';
import {
  Listeners,
  type IncomingEvent,
  type IncomingRequest,
  type ParamsIn,
  type ResultOut,
  type SessionStatus,
} from './types.js';

/** Who is at the other end of a connection, as the transport established it (the runner's credential). */
export interface RunnerIdentity {
  orgId: string;
  runnerId: string;
  /** The kind from the control plane's own records. It decides what may be sent (PROTOCOL.md 3, 9). */
  kind: RunnerKind;
}

/** What the control plane serves for its runners. */
export interface ServerHandlers {
  request?: (
    session: ServerSession,
    request: IncomingRequest<RunnerMethod>,
    info: RequestInfo,
  ) => unknown;
  event?: (session: ServerSession, event: IncomingEvent) => void;
  /**
   * A call from an agent through the runner's stand-in: to an endpoint of the control plane, or (`relay.agent`) to an
   * agent on another runner. The handler checks the binding (`authorizeEndpointStream`, `authorizeRelayStream`) and
   * aborts with `dispatched: false` when it refuses.
   */
  stream?: (
    session: ServerSession,
    stream: IncomingStream & { open: EndpointStreamOpen | RelayStreamOpen },
  ) => void;
}

export interface LinkServerOptions {
  /** The protocol versions this control plane speaks. */
  protocol?: ProtocolRange;
  /** Optional features this control plane knows; the ones a runner offers too are turned on. */
  features?: string[];
  /**
   * The version policy to put in `welcome` for a runner (feature `update.policy`). Called only when the runner turned the
   * feature on; it must not wait on anything.
   */
  update?: (identity: RunnerIdentity, hello: Hello) => UpdateNotice | undefined;
  limits?: LinkLimits;
  heartbeat?: { intervalMs: number; timeoutMs: number };
  /** How long a session is kept after its connection drops, for the runner to resume. Default 5 minutes. */
  sessionTtlMs?: number;
  handshakeTimeoutMs?: number;
  handlers?: ServerHandlers;
  clock?: Clock;
  /** The ISO time put in `welcome`. */
  now?: () => string;
  /** Guards of `replay: never` requests per runner, kept across its sessions (default: in memory). */
  replayGuards?: (runnerId: string) => { opened: ReplayGuard; received: ReplayGuard };
}

export const DEFAULT_HEARTBEAT = { intervalMs: 15_000, timeoutMs: 45_000 } as const;

interface ServerEvents extends Record<string, unknown> {
  /** A runner connected: a new session, a resumed one, or a new one after a reset. */
  session: { session: ServerSession; status: SessionStatus; reason?: string };
  /** A runner's connection dropped (sleep, a network change, a close). Its session waits to be resumed until it expires. */
  down: { session: ServerSession; reason: string };
  /** A session is over (reset, replaced by a new one, expired or closed). Its pending work failed. */
  ended: { session: ServerSession; reason: string };
  /** A runner was refused at the handshake. */
  rejected: { identity: RunnerIdentity; reject: Reject };
}

const MAX_EXPIRED_REMEMBERED = 10_000;

/**
 * The control plane's end of the link: it accepts connections from runners, answers `hello`, keeps each runner's
 * session while its connection is down (for `sessionTtlMs`), and resumes or resets it when the runner comes back.
 */
export class LinkServer {
  private readonly clock: Clock;
  private readonly listeners = new Listeners<ServerEvents>();
  private readonly records = new Map<string, ServerSession>();
  private readonly guards = new Map<string, { opened: ReplayGuard; received: ReplayGuard }>();
  private readonly expired = new Set<string>();
  private correlation = 0;
  private closed = false;

  constructor(private readonly options: LinkServerOptions = {}) {
    this.clock = options.clock ?? systemClock;
  }

  on<K extends keyof ServerEvents>(event: K, fn: (value: ServerEvents[K]) => void): () => void {
    return this.listeners.on(event, fn);
  }

  /** The current session of a runner, connected or waiting to be resumed. */
  session(runnerId: string): ServerSession | undefined {
    return this.records.get(runnerId);
  }

  sessions(): ServerSession[] {
    return [...this.records.values()];
  }

  /** Takes a new connection from a runner whose identity the transport has established. */
  accept(transport: Transport, identity: RunnerIdentity): void {
    if (this.closed) return transport.close('closed');
    let done = false;
    const timer = this.clock.setTimeout(() => {
      if (!done) transport.close('no hello in time');
    }, this.options.handshakeTimeoutMs ?? 10_000);
    const off = transport.onMessage((text) => {
      if (done) return;
      done = true;
      off();
      this.clock.clearTimeout(timer);
      this.hello(transport, identity, text);
    });
    transport.onClose(() => this.clock.clearTimeout(timer));
  }

  /** Closes every connection (`going_away`, the runners may come back) and ends every session. */
  close(message = 'server stopping'): void {
    this.closed = true;
    for (const s of [...this.records.values()]) {
      s.close('going_away', message, { afterMs: 0 });
      this.endSession(s, message);
    }
  }

  private reject(transport: Transport, identity: RunnerIdentity, reject: Reject): void {
    const check = checkFrame(reject, { direction: 'toRunner', runnerKind: identity.kind });
    if (check.ok) transport.send(JSON.stringify(check.frame));
    transport.close(reject.code);
    this.listeners.emit('rejected', { identity, reject });
  }

  private hello(transport: Transport, identity: RunnerIdentity, text: string): void {
    if (this.closed) return transport.close('closed');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = undefined;
    }
    const check = checkFrame(raw, { direction: 'toServer', runnerKind: identity.kind });
    if (!check.ok || check.frame.t !== 'hello')
      return this.reject(transport, identity, {
        t: 'reject',
        code: 'protocol_error',
        message: 'The first frame must be a valid hello',
      });
    const hello: Hello = check.frame;
    if (hello.runner.id !== identity.runnerId)
      return this.reject(transport, identity, {
        t: 'reject',
        code: 'unauthorized',
        message: 'The runner id does not match the credential',
      });
    if (hello.runner.kind !== identity.kind)
      return this.reject(transport, identity, {
        t: 'reject',
        code: 'runner_kind_not_allowed',
        message: `This runner is enrolled as "${identity.kind}"`,
      });
    const supported = this.options.protocol ?? RUNNER_PROTOCOL_SUPPORTED;
    const version = negotiateProtocol(hello.protocol, supported);
    if (version === undefined)
      return this.reject(transport, identity, versionMismatch(hello.protocol, supported));
    const features = negotiateFeatures(hello.features, this.options.features ?? []);

    const previous = this.records.get(identity.runnerId);
    let resume: SessionResume;
    let session: ServerSession;
    const wanted = hello.resume;
    if (
      wanted &&
      previous &&
      !previous.ended &&
      previous.id === wanted.sessionId &&
      previous.link.protocol === version &&
      previous.link.canResumeFrom(wanted.lastReceivedSeq)
    ) {
      session = previous;
      resume = { status: 'resumed', lastReceivedSeq: session.link.lastReceivedSeq };
      session.cancelExpiry();
      session.replaceConnection();
    } else {
      let reason: 'unknown_session' | 'expired' | 'position_lost' | undefined;
      if (wanted)
        reason =
          previous && previous.id === wanted.sessionId
            ? 'position_lost'
            : this.expired.has(wanted.sessionId)
              ? 'expired'
              : 'unknown_session';
      if (previous)
        this.endSession(
          previous,
          reason ? `reset: ${reason}` : 'the runner started a new session (it restarted)',
        );
      session = this.newSession(identity, hello, version, features);
      resume = reason ? { status: 'reset', reason } : { status: 'new' };
    }

    const welcome: Welcome = {
      t: 'welcome',
      protocol: version,
      features: [...session.link.features],
      orgId: identity.orgId as Welcome['orgId'],
      runnerId: identity.runnerId as Welcome['runnerId'],
      session: { id: session.id as Welcome['session']['id'], resume },
      limits: session.link.limits,
      heartbeat: session.link.heartbeat,
      serverTime: (this.options.now ?? (() => new Date().toISOString()))(),
    };
    if (session.link.features.includes(UPDATE_POLICY_FEATURE)) {
      const update = this.options.update?.(identity, hello);
      if (update) welcome.update = update;
    }
    const w = checkFrame(welcome, { direction: 'toRunner', runnerKind: identity.kind });
    if (!w.ok) {
      transport.close('invalid welcome');
      return;
    }
    transport.send(JSON.stringify(w.frame));
    session.hello = hello;
    session.connect(transport, resume.status === 'resumed' ? wanted!.lastReceivedSeq : 0);
    this.listeners.emit('session', {
      session,
      status: resume.status,
      ...(resume.status === 'reset' ? { reason: resume.reason } : {}),
    });
  }

  private newSession(
    identity: RunnerIdentity,
    hello: Hello,
    version: number,
    features: string[],
  ): ServerSession {
    const id = `rns_${globalThis.crypto.randomUUID().replaceAll('-', '')}`;
    let guards = this.guards.get(identity.runnerId);
    if (!guards) {
      guards = this.options.replayGuards?.(identity.runnerId) ?? {
        opened: memoryReplayGuard(),
        received: memoryReplayGuard(),
      };
      this.guards.set(identity.runnerId, guards);
    }
    const session: ServerSession = new ServerSession(this, identity, hello, (fail) => {
      const h = this.options.handlers ?? {};
      return new LinkSession(
        {
          role: 'server',
          runnerKind: identity.kind,
          id,
          protocol: version,
          features,
          limits: this.options.limits ?? DEFAULT_LINK_LIMITS,
          heartbeat: this.options.heartbeat ?? DEFAULT_HEARTBEAT,
        },
        {
          clock: this.clock,
          opened: guards.opened,
          received: guards.received,
          nextId: () => `s${(++this.correlation).toString(36)}`,
          fail,
          handlers: {
            ...(h.request
              ? {
                  request: (method: string, params: unknown, info: RequestInfo) =>
                    h.request!(session, { method, params } as IncomingRequest<RunnerMethod>, info),
                }
              : {}),
            ...(h.event
              ? {
                  event: (event: string, data: unknown) =>
                    h.event!(session, { event, data } as IncomingEvent),
                }
              : {}),
            ...(h.stream
              ? {
                  stream: (s: IncomingStream) =>
                    h.stream!(
                      session,
                      s as IncomingStream & { open: EndpointStreamOpen | RelayStreamOpen },
                    ),
                }
              : {}),
          },
        },
      );
    });
    this.records.set(identity.runnerId, session);
    return session;
  }

  /** @internal */
  connectionDown(session: ServerSession, reason: string): void {
    this.listeners.emit('down', { session, reason });
  }

  /** @internal */
  endSession(session: ServerSession, reason: string): void {
    if (session.ended) return;
    session.finish(reason);
    if (this.records.get(session.runnerId) === session) this.records.delete(session.runnerId);
    this.listeners.emit('ended', { session, reason });
  }

  /** @internal */
  expire(session: ServerSession): void {
    this.expired.add(session.id);
    if (this.expired.size > MAX_EXPIRED_REMEMBERED)
      this.expired.delete(this.expired.values().next().value!);
    this.endSession(session, 'expired');
  }

  /** @internal */
  get ttlMs(): number {
    return this.options.sessionTtlMs ?? 5 * 60_000;
  }

  /** @internal */
  get timers(): Clock {
    return this.clock;
  }
}

/** One runner's session on the control plane. It lives across the runner's connections until reset or expiry. */
export class ServerSession {
  readonly link: LinkSession;
  /** The latest `hello` of the runner: its capabilities and versions. */
  hello: Hello;
  private transport: Transport | undefined;
  private expiry: unknown;
  private endedReason: string | undefined;

  constructor(
    private readonly server: LinkServer,
    readonly identity: RunnerIdentity,
    hello: Hello,
    make: (fail: (code: CloseCode, message: string) => void) => LinkSession,
  ) {
    this.hello = hello;
    this.link = make((code, message) => this.fail(code, message));
  }

  get id(): string {
    return this.link.id;
  }
  get runnerId(): string {
    return this.identity.runnerId;
  }
  get connected(): boolean {
    return this.link.connected;
  }
  get ended(): boolean {
    return this.endedReason !== undefined;
  }

  /** Sends a control request to the runner and waits for the result. */
  async request<M extends ServerMethod>(
    method: M,
    params: ParamsIn<M>,
    options: { deadlineMs?: number } = {},
  ): Promise<ResultOut<M>> {
    return (await this.link.request(method, params, options.deadlineMs)) as ResultOut<M>;
  }

  /** Opens an A2A stream to one of the runner's agents. */
  openStream(spec: AgentOpenSpec): OutgoingStream {
    return this.link.openStream(spec);
  }

  /**
   * Closes the connection with `code`. With `reconnect` the runner may come back and resume; without it (`revoked`,
   * `unauthorized`) the session ends now.
   */
  close(code: CloseCode, message?: string, reconnect?: { afterMs: number }): void {
    this.sendClose(code, message, reconnect);
    this.drop(message ?? code);
    if (!reconnect) this.server.endSession(this, message ?? code);
  }

  /** @internal */
  connect(transport: Transport, peerPosition: number): void {
    this.transport = transport;
    transport.onMessage((text) => {
      if (this.transport !== transport) return;
      const frame = this.link.receive(text);
      if (!frame) return;
      if (frame.t === 'close') this.drop(frame.code);
      else if (frame.t === 'hello') this.fail('protocol_error', 'hello after the handshake');
    });
    transport.onClose(() => {
      if (this.transport === transport) this.drop('connection closed');
    });
    this.link.attach(transport, peerPosition);
  }

  /** @internal A new connection takes over this session: the old one, if still up, is told it was replaced. */
  replaceConnection(): void {
    if (!this.transport) return;
    this.sendClose('replaced', 'another connection resumed this session', { afterMs: 0 });
    this.drop('replaced');
  }

  /** @internal */
  cancelExpiry(): void {
    this.server.timers.clearTimeout(this.expiry);
    this.expiry = undefined;
  }

  /** @internal */
  finish(reason: string): void {
    this.endedReason = reason;
    this.cancelExpiry();
    const t = this.transport;
    this.transport = undefined;
    t?.close(reason);
    this.link.end(reason === 'expired' || reason.startsWith('reset') ? 'reset' : 'closed', reason);
  }

  private fail(code: CloseCode, message: string): void {
    this.sendClose(code, message, mayReconnectAfter(code) ? { afterMs: 0 } : undefined);
    this.drop(message);
  }

  private sendClose(code: CloseCode, message?: string, reconnect?: { afterMs: number }): void {
    const t = this.transport;
    if (!t?.open) return;
    const check = checkFrame(
      { t: 'close', code, ...(message ? { message } : {}), ...(reconnect ? { reconnect } : {}) },
      { direction: 'toRunner', runnerKind: this.identity.kind },
    );
    if (check.ok) t.send(JSON.stringify(check.frame));
  }

  /** The connection is gone; the session waits for the runner to resume, until it expires. */
  private drop(reason: string): void {
    const t = this.transport;
    if (!t) return;
    this.transport = undefined;
    this.link.detach();
    t.close(reason);
    if (this.ended) return;
    // A connection replaced by the same runner's new one is a resume, not an absence.
    if (reason !== 'replaced') this.server.connectionDown(this, reason);
    this.cancelExpiry();
    this.expiry = this.server.timers.setTimeout(() => this.server.expire(this), this.server.ttlMs);
  }
}
