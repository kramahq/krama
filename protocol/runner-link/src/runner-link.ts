import {
  RUNNER_PROTOCOL_SUPPORTED,
  checkFrame,
  type AgentStreamOpen,
  type Close,
  type CloseCode,
  type Hello,
  type ProtocolRange,
  type Reject,
  type RunnerEvent,
  type RunnerMethod,
  type ServerMethod,
  type UpdateNotice,
  type Welcome,
} from '@kramahq/runner-protocol';
import type { z } from 'zod';
import type { hello as helloSchema } from '@kramahq/runner-protocol';

import { systemClock, type Clock } from './clock.js';
import { LinkClosedError, LinkError } from './errors.js';
import { memoryReplayGuard, type ReplayGuard } from './replay.js';
import {
  LinkSession,
  mayReconnectAfter,
  type EndpointOpenSpec,
  type IncomingStream,
  type OutgoingStream,
  type RelayOpenSpec,
  type RequestInfo,
} from './session.js';
import type { Connector, Transport } from './transport.js';
import {
  Listeners,
  type EventDataIn,
  type IncomingRequest,
  type ParamsIn,
  type ResultOut,
  type SessionStatus,
} from './types.js';

/** What the runner serves for the control plane. */
export interface RunnerHandlers {
  /** A control request. Return the result, or throw `ControlFailure` to answer with a specific error. */
  request?: (request: IncomingRequest<ServerMethod>, info: RequestInfo) => unknown;
  /**
   * An A2A stream to one of this runner's agents. The handler checks it (`authorizeAgentStream`) and aborts with
   * `dispatched: false` when it refuses or fails before the first byte reached the agent.
   */
  stream?: (stream: IncomingStream & { open: AgentStreamOpen }) => void;
}

export type RunnerLinkState = 'idle' | 'connecting' | 'connected' | 'waiting' | 'stopped';

export interface RunnerLinkOptions {
  connect: Connector;
  runner: Hello['runner'];
  capabilities: z.input<typeof helloSchema>['capabilities'];
  /** Optional features this runner offers. */
  features?: string[];
  /** The protocol versions this runner speaks. */
  protocol?: ProtocolRange;
  handlers?: RunnerHandlers;
  clock?: Clock;
  /** Waits between attempts to connect: from `initialMs`, times `factor`, up to `maxMs`, with jitter. */
  backoff?: { initialMs?: number; maxMs?: number; factor?: number };
  random?: () => number;
  /** How long to wait for `welcome` after `hello`. */
  handshakeTimeoutMs?: number;
  /** Guards of `replay: never` requests, kept across sessions (default: in memory, for the life of this object). */
  replay?: { opened?: ReplayGuard; received?: ReplayGuard };
}

export interface SessionInfo {
  id: string;
  status: SessionStatus;
  /** With `reset`: why. */
  reason?: string;
  protocol: number;
  features: readonly string[];
  /** The version policy the control plane sent in `welcome` (feature `update.policy`). */
  update?: UpdateNotice;
}

interface RunnerLinkEvents extends Record<string, unknown> {
  /** A session started or continued on a new connection. */
  session: SessionInfo;
  state: RunnerLinkState;
  /** The control plane refused the connection. */
  rejected: Reject;
  /** A connection ended. `code` when a close frame said why. */
  disconnected: { code?: CloseCode; message?: string };
  /** The link stopped for good. */
  stopped: LinkClosedError;
}

/**
 * The runner's end of the link. It dials out, says `hello`, keeps the session across drops (resuming where each end
 * left off), reconnects with backoff, and starts a new session when the control plane answers `reset`.
 */
export class RunnerLink {
  private readonly clock: Clock;
  private readonly listeners = new Listeners<RunnerLinkEvents>();
  private readonly opened: ReplayGuard;
  private readonly received: ReplayGuard;
  private current: LinkSession | undefined;
  private transport: Transport | undefined;
  private stateValue: RunnerLinkState = 'idle';
  private attempt = 0;
  private retryTimer: unknown;
  private nextDelayMs: number | undefined;
  private correlation = 0;
  private stoppedWith: LinkClosedError | undefined;
  private firstSession: Promise<SessionInfo> | undefined;
  private settleFirst:
    { resolve: (s: SessionInfo) => void; reject: (e: Error) => void } | undefined;

  constructor(private readonly options: RunnerLinkOptions) {
    this.clock = options.clock ?? systemClock;
    this.opened = options.replay?.opened ?? memoryReplayGuard();
    this.received = options.replay?.received ?? memoryReplayGuard();
  }

  on<K extends keyof RunnerLinkEvents>(
    event: K,
    fn: (value: RunnerLinkEvents[K]) => void,
  ): () => void {
    return this.listeners.on(event, fn);
  }

  get state(): RunnerLinkState {
    return this.stateValue;
  }

  /** Whether the current session has a feature on (it was offered here and the control plane knows it). */
  supports(feature: string): boolean {
    return this.current?.has(feature) ?? false;
  }

  /** The current session, once there is one. */
  get session(): LinkSession | undefined {
    return this.current;
  }

  /** Starts connecting. Resolves with the first session; rejects when the control plane refuses for good. */
  start(): Promise<SessionInfo> {
    if (!this.firstSession) {
      this.firstSession = new Promise<SessionInfo>((resolve, reject) => {
        this.settleFirst = { resolve, reject };
      });
      this.firstSession.catch(() => undefined);
      void this.connect();
    }
    return this.firstSession;
  }

  /** Sends a control request to the control plane and waits for the result. */
  async request<M extends RunnerMethod>(
    method: M,
    params: ParamsIn<M>,
    options: { deadlineMs?: number } = {},
  ): Promise<ResultOut<M>> {
    return (await this.live().request(method, params, options.deadlineMs)) as ResultOut<M>;
  }

  /** Sends an event. Resolves when it is numbered (it is then delivered once, even across drops). */
  emit<E extends RunnerEvent>(event: E, data: EventDataIn<E>): Promise<void> {
    return this.live().emit(event, data);
  }

  /**
   * Opens a stream for an agent's call to a stand-in: to an endpoint of the control plane, or (with the `relay.agent`
   * feature on, else it throws `FeatureOffError`) to an agent on another runner, which the control plane relays.
   */
  openStream(spec: EndpointOpenSpec | RelayOpenSpec): OutgoingStream {
    return this.live().openStream(spec);
  }

  /** Stops the link: tells the control plane it is going away, ends the session and does not reconnect. */
  close(message = 'runner stopping'): void {
    if (this.stoppedWith) return;
    this.sendClose({ t: 'close', code: 'going_away', message });
    this.stop(new LinkClosedError('closed', message));
  }

  private live(): LinkSession {
    if (this.stoppedWith) throw this.stoppedWith;
    if (!this.current) throw new LinkError('the link has no session yet: call start() first');
    return this.current;
  }

  private setState(state: RunnerLinkState): void {
    if (this.stateValue === state) return;
    this.stateValue = state;
    this.listeners.emit('state', state);
  }

  private stop(err: LinkClosedError): void {
    if (this.stoppedWith) return;
    this.stoppedWith = err;
    this.clock.clearTimeout(this.retryTimer);
    const t = this.transport;
    this.transport = undefined;
    t?.close(err.message);
    this.current?.end('closed', err.message);
    this.settleFirst?.reject(err);
    this.setState('stopped');
    this.listeners.emit('stopped', err);
  }

  // ---- Connecting ------------------------------------------------------------

  private async connect(): Promise<void> {
    if (this.stoppedWith) return;
    this.setState('connecting');
    let transport: Transport;
    try {
      transport = await this.options.connect();
    } catch {
      return this.retry();
    }
    if (this.stoppedWith) return transport.close('stopped');
    this.transport = transport;
    let handshaken = false;
    const timer = this.clock.setTimeout(() => {
      if (!handshaken) this.dropConnection(transport, 'no welcome in time');
    }, this.options.handshakeTimeoutMs ?? 10_000);

    transport.onMessage((text) => {
      if (this.transport !== transport) return;
      if (!handshaken) {
        handshaken = this.handshake(transport, text);
        if (handshaken) this.clock.clearTimeout(timer);
        return;
      }
      const frame = this.current?.receive(text);
      if (frame?.t === 'close') this.peerClosed(transport, frame);
      else if (frame && (frame.t === 'welcome' || frame.t === 'reject'))
        this.fail(transport, 'protocol_error', `${frame.t} after the handshake`);
    });
    transport.onClose(() => {
      this.clock.clearTimeout(timer);
      if (this.transport !== transport) return;
      this.transport = undefined;
      this.current?.detach();
      this.listeners.emit('disconnected', {});
      this.retry();
    });

    const s = this.current;
    const hello = checkFrame(
      {
        t: 'hello',
        protocol: this.options.protocol ?? RUNNER_PROTOCOL_SUPPORTED,
        runner: this.options.runner,
        capabilities: this.options.capabilities,
        features: this.options.features ?? [],
        ...(s ? { resume: { sessionId: s.id, lastReceivedSeq: s.lastReceivedSeq } } : {}),
      },
      { direction: 'toServer', runnerKind: this.options.runner.kind },
    );
    if (!hello.ok) {
      transport.close('invalid hello');
      return this.stop(
        new LinkClosedError(
          'protocol_error',
          `hello is not valid: ${JSON.stringify(hello.violations)}`,
        ),
      );
    }
    transport.send(JSON.stringify(hello.frame));
  }

  /** Handles the first frame on a connection. Returns whether the session is now running on it. */
  private handshake(transport: Transport, text: string): boolean {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      this.fail(transport, 'protocol_error', 'the first frame is not JSON');
      return false;
    }
    const check = checkFrame(raw, { direction: 'toRunner', runnerKind: this.options.runner.kind });
    if (!check.ok || (check.frame.t !== 'welcome' && check.frame.t !== 'reject')) {
      this.fail(transport, 'protocol_error', 'the first frame is neither welcome nor reject');
      return false;
    }
    if (check.frame.t === 'reject') {
      this.rejected(transport, check.frame);
      return false;
    }
    const w: Welcome = check.frame;
    const offered = this.options.protocol ?? RUNNER_PROTOCOL_SUPPORTED;
    const features = this.options.features ?? [];
    if (
      w.protocol < offered.min ||
      w.protocol > offered.max ||
      !w.features.every((f) => features.includes(f)) ||
      w.runnerId !== this.options.runner.id
    ) {
      this.fail(transport, 'protocol_error', 'welcome does not match hello');
      return false;
    }

    const previous = this.current;
    const r = w.session.resume;
    let status: SessionStatus = r.status;
    if (r.status === 'resumed') {
      if (!previous || previous.id !== w.session.id || !previous.canResumeFrom(r.lastReceivedSeq)) {
        // The control plane would continue a session this end cannot: start again without resume.
        previous?.end('reset', 'the session could not be resumed');
        this.current = undefined;
        this.fail(transport, 'protocol_error', 'resumed a session this runner cannot continue');
        return false;
      }
      previous.attach(transport, r.lastReceivedSeq);
    } else {
      if (previous) {
        previous.end(
          'reset',
          `session reset by the control plane (${r.status === 'reset' ? r.reason : 'new'})`,
        );
        status = 'reset';
      }
      this.current = new LinkSession(
        {
          role: 'runner',
          runnerKind: this.options.runner.kind,
          id: w.session.id,
          protocol: w.protocol,
          features: w.features,
          limits: w.limits,
          heartbeat: w.heartbeat,
        },
        {
          clock: this.clock,
          handlers: this.sessionHandlers(),
          opened: this.opened,
          received: this.received,
          nextId: () => `r${(++this.correlation).toString(36)}`,
          fail: (code, message) => this.fail(transport, code, message),
        },
      );
      this.current.attach(transport, 0);
    }
    this.attempt = 0;
    this.nextDelayMs = undefined;
    this.setState('connected');
    const info: SessionInfo = {
      id: w.session.id,
      status,
      ...(r.status === 'reset' ? { reason: r.reason } : {}),
      protocol: w.protocol,
      features: w.features,
      ...(w.update ? { update: w.update } : {}),
    };
    this.settleFirst?.resolve(info);
    this.listeners.emit('session', info);
    return true;
  }

  private sessionHandlers() {
    const h = this.options.handlers ?? {};
    return {
      ...(h.request
        ? {
            request: (method: string, params: unknown, info: RequestInfo) =>
              h.request!({ method, params } as IncomingRequest<ServerMethod>, info),
          }
        : {}),
      ...(h.stream
        ? {
            stream: (s: IncomingStream) =>
              h.stream!(s as IncomingStream & { open: AgentStreamOpen }),
          }
        : {}),
    };
  }

  private rejected(transport: Transport, reject: Reject): void {
    this.listeners.emit('rejected', reject);
    this.transport = undefined;
    transport.close(reject.code);
    if (reject.retryAfterMs !== undefined) {
      this.current?.detach();
      this.nextDelayMs = reject.retryAfterMs;
      return this.retry();
    }
    this.stop(new LinkClosedError(reject.code, reject.message));
  }

  private peerClosed(transport: Transport, close: Close): void {
    this.listeners.emit('disconnected', { code: close.code, message: close.message });
    this.transport = undefined;
    this.current?.detach();
    transport.close(close.code);
    if (!close.reconnect)
      return this.stop(new LinkClosedError(close.code, close.message ?? `closed: ${close.code}`));
    this.nextDelayMs = close.reconnect.afterMs;
    this.retry();
  }

  /** This end found a fault on the connection: it says why, closes it, and connects again after a wait. */
  private fail(transport: Transport, code: CloseCode, message: string): void {
    if (this.transport !== transport) return;
    this.sendClose({
      t: 'close',
      code,
      message,
      ...(mayReconnectAfter(code) ? { reconnect: { afterMs: 0 } } : {}),
    });
    this.dropConnection(transport, message, code);
  }

  private dropConnection(transport: Transport, message: string, code?: CloseCode): void {
    if (this.transport !== transport) return;
    this.transport = undefined;
    this.current?.detach();
    transport.close(message);
    this.listeners.emit('disconnected', { ...(code ? { code } : {}), message });
    this.retry();
  }

  private sendClose(
    frame:
      Close | { t: 'close'; code: CloseCode; message?: string; reconnect?: { afterMs: number } },
  ): void {
    const t = this.transport;
    if (!t?.open) return;
    const check = checkFrame(frame, {
      direction: 'toServer',
      runnerKind: this.options.runner.kind,
    });
    if (check.ok) t.send(JSON.stringify(check.frame));
  }

  private retry(): void {
    if (this.stoppedWith) return;
    this.clock.clearTimeout(this.retryTimer);
    const b = this.options.backoff ?? {};
    const initial = b.initialMs ?? 250;
    const max = b.maxMs ?? 30_000;
    const factor = b.factor ?? 2;
    const backoff = Math.min(max, initial * factor ** this.attempt);
    const jittered = backoff / 2 + (this.options.random ?? Math.random)() * (backoff / 2);
    const delay = Math.max(this.nextDelayMs ?? 0, jittered);
    this.attempt++;
    this.nextDelayMs = undefined;
    this.setState('waiting');
    this.retryTimer = this.clock.setTimeout(() => void this.connect(), delay);
  }
}
