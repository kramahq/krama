import {
  RESCUE_FEATURE,
  RUNNER_PROTOCOL_SUPPORTED,
  acceptRetryAt,
  checkFrame,
  checkRescueMessage,
  type AgentStreamOpen,
  type Close,
  type CloseCode,
  type Hello,
  type ProtocolRange,
  type Reject,
  type RescueDirective,
  type RescuePoll,
  type RescueReason,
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
  RESCUE_UNSUPPORTED_STATUSES,
  type RescueResponse,
  type RescueStatus,
  type RunnerRescueOptions,
} from './rescue.js';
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
  /**
   * The rescue channel (feature `rescue`, offered in `hello` when this is set): when the WebSocket cannot be established
   * or kept, poll the control plane over HTTPS for one directive that helps the runner back onto it.
   */
  rescue?: RunnerRescueOptions;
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
  /** The rescue channel started, acted on a directive, or ended (feature `rescue`). */
  rescue: RescueStatus;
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

  // ---- The rescue channel (feature `rescue`) ----
  /** Attempts to use the WebSocket that failed in a row, and why the last one did. */
  private failures = 0;
  private lastReason: RescueReason = 'unknown';
  /** When the current connection's session started (clock time); unset while there is none. */
  private connectedAt: number | undefined;
  /** The control plane has no rescue channel, or did not turn the feature on: do not poll it. */
  private rescueOff = false;
  private rescueRunning = false;
  private rescueAbort: AbortController | undefined;
  private rescueWake: (() => void) | undefined;
  private rescueState: RescueStatus = { active: false };
  /** Called when the next attempt to connect has ended, either way. */
  private attemptWaiters: (() => void)[] = [];
  /** A WebSocket attempt is scheduled. */
  private retryPending = false;
  /** No WebSocket attempt before this clock time (`wait`). */
  private suspendUntil = 0;
  /** Another address of the same service, from a `retry_at` this runner accepted. Dropped when an attempt there fails. */
  private target: URL | undefined;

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

  /** What the rescue channel is doing (feature `rescue`). */
  get rescue(): RescueStatus {
    return this.rescueState;
  }

  /** The features this runner offers: the ones it was given, and `rescue` when it has a rescue channel. */
  private offered(): string[] {
    const f = this.options.features ?? [];
    return this.options.rescue && !f.includes(RESCUE_FEATURE) ? [...f, RESCUE_FEATURE] : f;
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
    this.retryPending = false;
    this.endRescue();
    this.attemptDone();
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
    this.retryPending = false;
    let transport: Transport;
    const target = this.target;
    try {
      transport = await (target ? this.options.connect({ url: target }) : this.options.connect());
    } catch (e) {
      // An address from `retry_at` that does not work is not tried again: the next attempt goes home.
      if (target) this.target = undefined;
      this.noteFailure(this.options.rescue?.classify?.(e) ?? 'unknown');
      return this.retry();
    }
    if (this.stoppedWith) return transport.close('stopped');
    this.transport = transport;
    let handshaken = false;
    const timer = this.clock.setTimeout(() => {
      if (!handshaken)
        this.dropConnection(transport, 'no welcome in time', undefined, 'ws_timeout');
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
      this.connectionEnded('ws_closed');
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
        features: this.offered(),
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
    const features = this.offered();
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
    this.connectedAt = this.clock.now();
    // A control plane that does not turn the feature on is not polled (an older one has no rescue address at all).
    if (this.options.rescue) this.rescueOff = !w.features.includes(RESCUE_FEATURE);
    this.setState('connected');
    this.endRescue();
    this.attemptDone();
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
    this.connectedAt = undefined;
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
    this.connectionEnded('ws_closed');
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

  private dropConnection(
    transport: Transport,
    message: string,
    code?: CloseCode,
    early: RescueReason = 'ws_closed',
  ): void {
    if (this.transport !== transport) return;
    this.transport = undefined;
    this.connectionEnded(early);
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
    const delay = Math.max(this.nextDelayMs ?? 0, jittered, this.suspendUntil - this.clock.now());
    this.attempt++;
    this.nextDelayMs = undefined;
    this.schedule(delay);
    this.attemptDone();
    this.maybeRescue();
  }

  /** The next WebSocket attempt, in `ms`, replacing one already scheduled. */
  private schedule(ms: number): void {
    this.clock.clearTimeout(this.retryTimer);
    this.setState('waiting');
    this.retryPending = true;
    this.retryTimer = this.clock.setTimeout(() => void this.connect(), Math.max(0, ms));
  }

  // ---- The rescue channel (feature `rescue`, PROTOCOL.md section 8.7) ----------------------

  /** An attempt to use the WebSocket failed. */
  private noteFailure(reason: RescueReason): void {
    this.failures++;
    this.lastReason = reason;
  }

  /** A connection ended: before its session started, or soon after, it counts as a failed attempt. */
  private connectionEnded(early: RescueReason): void {
    const since = this.connectedAt;
    this.connectedAt = undefined;
    if (since === undefined) return this.noteFailure(early);
    const keep = this.options.rescue?.keepMs ?? 30_000;
    if (this.clock.now() - since < keep) this.noteFailure('ws_closed');
    else this.failures = 0;
  }

  private attemptDone(): void {
    const waiters = this.attemptWaiters;
    this.attemptWaiters = [];
    for (const w of waiters) w();
  }

  /** Resolves when the next attempt to connect has ended (or the link stopped, or is connected). */
  private nextAttempt(): Promise<void> {
    if (this.stoppedWith || this.stateValue === 'connected') return Promise.resolve();
    return new Promise((resolve) => this.attemptWaiters.push(resolve));
  }

  private rescuing(): boolean {
    return (
      !this.stoppedWith &&
      this.stateValue !== 'connected' &&
      !this.rescueOff &&
      !!this.options.rescue
    );
  }

  private maybeRescue(): void {
    const r = this.options.rescue;
    if (!r || this.rescueRunning || !this.rescuing()) return;
    if (this.failures < (r.afterFailures ?? 3)) return;
    void this.rescueLoop(r);
  }

  private endRescue(): void {
    this.rescueAbort?.abort();
    this.rescueWake?.();
    if (this.rescueState.active) this.emitRescue({ active: false });
  }

  private emitRescue(status: RescueStatus): void {
    this.rescueState = status;
    this.listeners.emit('rescue', status);
  }

  /** Waits `ms`, or less when the link connects or stops. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.clock.clearTimeout(timer);
        if (this.rescueWake === done) this.rescueWake = undefined;
        resolve();
      };
      const timer = this.clock.setTimeout(done, ms);
      this.rescueWake = done;
    });
  }

  private buildPoll(): RescuePoll {
    const s = this.current;
    const poll: RescuePoll = {
      ...(s
        ? { sessionId: s.id as RescuePoll['sessionId'], lastReceivedSeq: s.lastReceivedSeq }
        : {}),
      reason: this.lastReason,
      attempts: this.failures,
      runnerVersion: this.options.runner.version,
    };
    const check = checkRescueMessage('poll', poll);
    if (check.ok) return check.message;
    // A version this channel cannot carry is left out; nothing else here comes from outside.
    const { runnerVersion, ...rest } = poll;
    void runnerVersion;
    return rest;
  }

  /**
   * Polls while the WebSocket cannot be used, acting on one directive each time, until a session is up again, the link
   * stops, or the control plane turns out to have no rescue channel.
   */
  private async rescueLoop(r: RunnerRescueOptions): Promise<void> {
    this.rescueRunning = true;
    const initial = r.backoff?.initialMs ?? 1000;
    const max = r.backoff?.maxMs ?? 60_000;
    let backoff = initial;
    const status = (more: Partial<RescueStatus> = {}): RescueStatus => ({
      active: true,
      reason: this.lastReason,
      attempts: this.failures,
      ...more,
    });
    this.emitRescue(status());
    try {
      while (this.rescuing()) {
        const ctl = new AbortController();
        this.rescueAbort = ctl;
        const started = this.clock.now();
        let res: RescueResponse | undefined;
        try {
          res = await r.poll(this.buildPoll(), { signal: ctl.signal });
        } catch {
          res = undefined;
        } finally {
          if (this.rescueAbort === ctl) this.rescueAbort = undefined;
        }
        if (!this.rescuing()) break;
        if (res && RESCUE_UNSUPPORTED_STATUSES.has(res.status)) {
          this.rescueOff = true;
          this.emitRescue({ active: false, unsupported: true });
          return;
        }
        const answer = res?.status === 200 ? checkRescueMessage('answer', res.body) : undefined;
        if (!answer?.ok) {
          if (answer) this.emitRescue(status({ refused: 'the answer is not a rescue directive' }));
          await this.pause(backoff);
          backoff = Math.min(max, backoff * 2);
          continue;
        }
        const quick = this.clock.now() - started < Math.min(1000, initial);
        const directive = answer.message.directive;
        if ((await this.act(r, directive, (refused) => status({ directive, refused }))) === 'stop')
          return;
        // A control plane that answers at once every time is not polled in a tight loop.
        if (quick && directive.do !== 'wait') {
          await this.pause(backoff);
          backoff = Math.min(max, backoff * 2);
        } else backoff = initial;
      }
    } finally {
      this.rescueRunning = false;
      if (this.rescueState.active && !this.rescuing()) this.emitRescue({ active: false });
    }
  }

  /** Acts on one directive. Returns `stop` when the link stopped. */
  private async act(
    r: RunnerRescueOptions,
    d: RescueDirective,
    status: (refused?: string) => RescueStatus,
  ): Promise<'poll' | 'stop'> {
    const tryNow = async (afterMs: number) => {
      // An attempt already under way is waited for; another is not started beside it.
      if (this.stateValue !== 'connecting') this.schedule(afterMs);
      await this.nextAttempt();
    };
    switch (d.do) {
      case 'retry':
        this.emitRescue(status());
        await tryNow(d.afterMs);
        return 'poll';
      case 'retry_at': {
        const url = r.home ? acceptRetryAt(d.url, r.home, r.allowedOrigins) : undefined;
        if (!url) {
          this.emitRescue(status('retry_at names an address this runner does not use'));
          if (!this.retryPending && this.stateValue !== 'connecting') this.retry();
          return 'poll';
        }
        this.target = url;
        this.emitRescue(status());
        await tryNow(d.afterMs);
        return 'poll';
      }
      case 'wait':
        this.emitRescue(status());
        this.suspendUntil = this.clock.now() + d.afterMs;
        if (this.stateValue !== 'connecting') this.schedule(d.afterMs);
        await this.pause(d.afterMs);
        return 'poll';
      case 'update':
        this.emitRescue(status());
        try {
          r.onUpdate?.(d.version);
        } catch {
          // The update flow reports its own failures.
        }
        if (!this.retryPending && this.stateValue !== 'connecting') this.retry();
        return 'poll';
      case 'stop':
        this.emitRescue(status());
        this.stop(
          new LinkClosedError(d.reason, d.message ?? `The control plane said: ${d.reason}`),
        );
        return 'stop';
      case 'none':
        this.emitRescue(status());
        if (!this.retryPending && this.stateValue !== 'connecting') this.retry();
        return 'poll';
    }
  }
}
