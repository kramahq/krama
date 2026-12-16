import {
  CONTROL_STREAM,
  RELAY_AGENT_FEATURE,
  REQUEST_HEADERS,
  RESPONSE_HEADERS,
  RUNNER_EVENT_NAMES,
  RUNNER_METHOD_NAMES,
  SERVER_METHOD_NAMES,
  checkFrame,
  httpDataBytes,
  isSequenced,
  type AgentStreamOpen,
  type CloseCode,
  type ControlError,
  type Direction,
  type EndpointStreamOpen,
  type HeaderList,
  type LinkLimits,
  type RelayStreamOpen,
  type ReplayPolicy,
  type RunnerFrame,
  type RunnerKind,
  type StreamAbortCode,
  type Violation,
} from '@kramahq/runner-protocol';

import { BodyReader } from './body.js';
import type { Clock } from './clock.js';
import {
  ControlFailure,
  ControlRequestError,
  FeatureOffError,
  FrameRefusedError,
  LinkError,
  OutcomeUnknownError,
  ReplayRefusedError,
  StreamAbortedError,
} from './errors.js';
import type { ReplayGuard } from './replay.js';
import type { Transport } from './transport.js';

/**
 * One session of the link, on one end: everything PROTOCOL.md sections 4 to 7 say about numbered frames, whatever
 * connection carries them. A session outlives connections (`attach`, `detach`) and ends on a reset or a close (`end`).
 * The runner and server ends (`RunnerLink`, `LinkServer`) do the handshake and own the connection; this does the rest.
 */

export type Role = 'runner' | 'server';
type Frame = { t: string } & Record<string, unknown>;

/** A numbered frame this end holds until the other end acknowledges it. */
export interface Held {
  readonly seq: number;
  readonly text: string;
  readonly bytes: number;
  /** Written to a connection at least once: it may have arrived. */
  written: boolean;
}

export interface EnqueueOptions {
  /** Checked when the frame's turn comes: `true` drops it unsent (the promise rejects). */
  cancelled?: () => boolean;
  /** Called the moment the frame gets its number, before anything else can happen. */
  numbered?: (held: Held) => void;
}

interface Waiter extends EnqueueOptions {
  build: (seq: number) => Frame;
  resolve: (held: Held) => void;
  reject: (err: Error) => void;
}

interface PendingRequest {
  method: string;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  held?: Held;
  timer?: unknown;
}

export interface RequestInfo {
  /** The requester stops waiting after this long. */
  deadlineMs?: number;
}

/** What the application on one end serves. Loosely typed here; `RunnerLink` and `LinkServer` type it per side. */
export interface SessionHandlers {
  request?: (method: string, params: unknown, info: RequestInfo) => unknown;
  event?: (event: string, data: unknown) => void;
  stream?: (stream: IncomingStream) => void;
}

export interface SessionConfig {
  role: Role;
  runnerKind: RunnerKind;
  id: string;
  protocol: number;
  features: readonly string[];
  limits: LinkLimits;
  heartbeat: { intervalMs: number; timeoutMs: number };
}

export interface SessionDeps {
  clock: Clock;
  handlers: SessionHandlers;
  /** `replay: never` requests this end opened, across sessions. */
  opened: ReplayGuard;
  /** `replay: never` requests this end received, across sessions. */
  received: ReplayGuard;
  /** Correlation ids, unique across the link's sessions. */
  nextId: () => string;
  /** Ends the current connection with this code. The owner sends `close` and decides about reconnecting. */
  fail: (code: CloseCode, message: string) => void;
}

/** A receiver acknowledges at least every this many frames (PROTOCOL.md 4.2). */
export const ACK_EVERY_FRAMES = 64;
/** ... or this long after the first frame it has not acknowledged. */
export const ACK_DELAY_MS = 250;
/** A sender whose held frames saw no ack for this long pings; the answer carries an ack (acks may be lost). */
export const ACK_STALL_MS = 1000;

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const byteLength = (text: string): number => utf8.encode(text).length;

/** Drops headers that do not cross the link (PROTOCOL.md 8.5: the sender drops what is not listed). */
export function filterHeaders(
  headers: Iterable<[string, string]> | undefined,
  allowed: readonly string[],
): HeaderList {
  const out: HeaderList = [];
  for (const [name, value] of headers ?? []) {
    const n = name.toLowerCase();
    if (allowed.includes(n)) out.push([n, value]);
  }
  return out;
}

const RECONNECT_ON = new Set<CloseCode>(['going_away', 'heartbeat_timeout', 'busy', 'replaced']);
/** Close codes after which the runner may reconnect and resume (PROTOCOL.md 8.6). */
export const mayReconnectAfter = (code: CloseCode): boolean => RECONNECT_ON.has(code);

const violationCode = (violations: Violation[]): CloseCode =>
  violations.some((v) => v.rule !== 'schema') ? 'invariant_violation' : 'protocol_error';

export class LinkSession {
  readonly id: string;
  readonly role: Role;
  readonly protocol: number;
  readonly features: readonly string[];
  readonly limits: LinkLimits;
  readonly heartbeat: { intervalMs: number; timeoutMs: number };
  readonly runnerKind: RunnerKind;
  private readonly out: Direction;
  private readonly in: Direction;

  // Sending.
  private nextSeq = 1;
  private held: Held[] = [];
  private heldBytes = 0;
  private peerAcked = 0;
  private waiting: Waiter[] = [];

  // Receiving.
  private recvPos = 0;
  private lastAckSent = 0;
  private inSinceAck = 0;
  private inBytesSinceAck = 0;
  private ackTimer: unknown;

  // Connection.
  private transport: Transport | undefined;
  private lastSentAt = 0;
  private lastRecvAt = 0;
  private tickTimer: unknown;
  private pingCount = 0;
  private lastAckProgressAt = 0;
  private lastPingAt = 0;

  // Above the frames.
  private pending = new Map<string, PendingRequest>();
  private streams = new Map<number, LinkStream>();
  private nextStreamId: number;
  private highestPeerStream = 0;
  private openedByMe = 0;
  private openedByPeer = 0;
  private slotWaiters: (() => void)[] = [];
  private endedWith: Error | undefined;

  constructor(
    config: SessionConfig,
    private readonly deps: SessionDeps,
  ) {
    this.id = config.id;
    this.role = config.role;
    this.protocol = config.protocol;
    this.features = config.features;
    this.limits = config.limits;
    this.heartbeat = config.heartbeat;
    this.runnerKind = config.runnerKind;
    this.out = config.role === 'runner' ? 'toServer' : 'toRunner';
    this.in = config.role === 'runner' ? 'toRunner' : 'toServer';
    // The control plane opens odd streams, the runner even ones.
    this.nextStreamId = config.role === 'server' ? 1 : 2;
  }

  // ---- Positions -----------------------------------------------------------

  /** The highest number received in order from the other end. */
  get lastReceivedSeq(): number {
    return this.recvPos;
  }
  /** The highest number this end has given a frame. */
  get lastSentSeq(): number {
    return this.nextSeq - 1;
  }
  /** Frames held until acknowledged, and their size. */
  get unacked(): { frames: number; bytes: number } {
    return { frames: this.held.length, bytes: this.heldBytes };
  }
  get connected(): boolean {
    return this.transport?.open === true;
  }
  get ended(): boolean {
    return this.endedWith !== undefined;
  }

  /** Whether a feature was turned on for this session in the handshake. */
  has(feature: string): boolean {
    return this.features.includes(feature);
  }

  /** Whether this end still holds every frame a peer at `peerPosition` needs, so the session can continue. */
  canResumeFrom(peerPosition: number): boolean {
    return peerPosition >= this.peerAcked && peerPosition <= this.lastSentSeq;
  }

  // ---- Connection ----------------------------------------------------------

  /**
   * Continues the session on a new connection. `peerPosition` is the last number the other end received (from the
   * handshake); it acknowledges everything up to it. Every held frame after it is written again, in order, with its
   * own number. This end's own position was told to the other end in the handshake, so it counts as acknowledged.
   */
  attach(transport: Transport, peerPosition: number): void {
    if (this.endedWith) throw this.endedWith;
    this.detach();
    // Released (and newly numbered) before the connection is set, so every held frame goes out below, in order.
    this.release(peerPosition);
    this.transport = transport;
    this.lastAckSent = this.recvPos;
    this.inSinceAck = 0;
    this.inBytesSinceAck = 0;
    const now = this.deps.clock.now();
    this.lastRecvAt = now;
    this.lastSentAt = now;
    this.lastAckProgressAt = now;
    for (const h of this.held) this.write(h);
    this.scheduleTick();
    this.pump();
  }

  /** The connection is gone. Numbered frames stay held; new ones are still numbered while the window allows. */
  detach(): void {
    this.transport = undefined;
    this.deps.clock.clearTimeout(this.tickTimer);
    this.deps.clock.clearTimeout(this.ackTimer);
    this.tickTimer = undefined;
    this.ackTimer = undefined;
  }

  /**
   * Ends the session: after a `reset`, an expiry or a close. Nothing of it is sent again. Requests and streams that
   * may have reached the other end fail as uncertain; those that certainly did not fail with `uncertain: false`.
   */
  end(reason: 'reset' | 'closed', message: string): void {
    if (this.endedWith) return;
    this.detach();
    this.endedWith = new OutcomeUnknownError(message, reason, false);
    for (const w of this.waiting.splice(0))
      w.reject(new OutcomeUnknownError(message, reason, false));
    for (const [id, p] of this.pending) {
      this.deps.clock.clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new OutcomeUnknownError(message, reason, p.held?.written ?? false));
    }
    for (const s of [...this.streams.values()]) s.lost(reason, message);
    this.streams.clear();
    for (const wake of this.slotWaiters.splice(0)) wake();
    this.held = [];
    this.heldBytes = 0;
  }

  // ---- Sending -------------------------------------------------------------

  /**
   * Queues a numbered frame. It gets its number when the window has room (not when it is written), and the promise
   * resolves then. While the window is full the producer waits: nothing is dropped (PROTOCOL.md 4.2).
   */
  enqueue(build: (seq: number) => Frame, options: EnqueueOptions = {}): Promise<Held> {
    if (this.endedWith) return Promise.reject(this.endedWith);
    return new Promise<Held>((resolve, reject) => {
      this.waiting.push({ build, ...options, resolve, reject });
      this.pump();
    });
  }

  private pump(): void {
    while (this.waiting.length > 0 && !this.endedWith) {
      const w = this.waiting[0]!;
      if (w.cancelled?.()) {
        this.waiting.shift();
        w.reject(new LinkError('cancelled'));
        continue;
      }
      if (this.held.length >= this.limits.maxUnackedFrames) return;
      const seq = this.nextSeq;
      const check = checkFrame(w.build(seq), { direction: this.out, runnerKind: this.runnerKind });
      if (!check.ok) {
        this.waiting.shift();
        w.reject(new FrameRefusedError(check.violations));
        continue;
      }
      const text = JSON.stringify(check.frame);
      const bytes = byteLength(text);
      if (bytes > this.limits.maxFrameBytes || bytes > this.limits.maxUnackedBytes) {
        this.waiting.shift();
        w.reject(
          new FrameRefusedError([
            { rule: 'schema', path: '', message: `frame of ${bytes} bytes is over the limit` },
          ]),
        );
        continue;
      }
      if (this.heldBytes + bytes > this.limits.maxUnackedBytes) return;
      this.waiting.shift();
      this.nextSeq++;
      const held: Held = { seq, text, bytes, written: false };
      this.held.push(held);
      this.heldBytes += bytes;
      w.numbered?.(held);
      this.write(held);
      w.resolve(held);
    }
  }

  private write(held: Held): void {
    const t = this.transport;
    if (!t?.open) return;
    t.send(held.text);
    held.written = true;
    this.lastSentAt = this.deps.clock.now();
  }

  /** Sends a frame without a number (ack, ping, pong, close) on the current connection, if there is one. */
  sendUnsequenced(frame: Frame): void {
    const t = this.transport;
    if (!t?.open) return;
    const check = checkFrame(frame, { direction: this.out, runnerKind: this.runnerKind });
    if (!check.ok) throw new FrameRefusedError(check.violations);
    t.send(JSON.stringify(check.frame));
    this.lastSentAt = this.deps.clock.now();
  }

  /** Drops held frames up to `position`: the other end has them. */
  private release(position: number): void {
    if (position <= this.peerAcked) return;
    this.peerAcked = position;
    this.lastAckProgressAt = this.deps.clock.now();
    while (this.held.length > 0 && this.held[0]!.seq <= position) {
      const h = this.held.shift()!;
      this.heldBytes -= h.bytes;
    }
    this.pump();
  }

  private sendAck(): void {
    this.deps.clock.clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    if (!this.transport?.open || this.recvPos === this.lastAckSent) return;
    this.sendUnsequenced({ t: 'ack', ack: this.recvPos });
    this.lastAckSent = this.recvPos;
    this.inSinceAck = 0;
    this.inBytesSinceAck = 0;
  }

  // ---- Heartbeat -----------------------------------------------------------

  private scheduleTick(): void {
    const { intervalMs, timeoutMs } = this.heartbeat;
    const every = Math.max(1, Math.floor(Math.min(intervalMs, timeoutMs, ACK_STALL_MS * 2) / 4));
    this.tickTimer = this.deps.clock.setTimeout(() => this.tick(), every);
  }

  private tick(): void {
    this.tickTimer = undefined;
    if (!this.transport?.open) return;
    const now = this.deps.clock.now();
    if (now - this.lastRecvAt >= this.heartbeat.timeoutMs) {
      this.deps.fail('heartbeat_timeout', `nothing received for ${now - this.lastRecvAt} ms`);
      return;
    }
    // An ack may be lost. When held frames wait for one too long, a ping asks the other end to say its position again.
    const stalled =
      this.held.length > 0 &&
      now - this.lastAckProgressAt >= ACK_STALL_MS &&
      now - this.lastPingAt >= ACK_STALL_MS;
    if (stalled || now - this.lastSentAt >= this.heartbeat.intervalMs) {
      this.sendUnsequenced({ t: 'ping', nonce: `p${++this.pingCount}` });
      this.lastPingAt = now;
    }
    this.scheduleTick();
  }

  // ---- Receiving -----------------------------------------------------------

  /**
   * Handles one message from the connection. Handshake and `close` frames are the owner's; it passes the rest here.
   * Returns the parsed frame for the owner to look at, or `undefined` when the message was refused.
   */
  receive(text: string): RunnerFrame | undefined {
    this.lastRecvAt = this.deps.clock.now();
    const bytes = byteLength(text);
    if (bytes > this.limits.maxFrameBytes) {
      this.deps.fail('frame_too_large', `a frame of ${bytes} bytes`);
      return undefined;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      this.deps.fail('protocol_error', 'a message that is not JSON');
      return undefined;
    }
    const check = checkFrame(raw, { direction: this.in, runnerKind: this.runnerKind });
    if (!check.ok) {
      if (this.receiveUnknown(raw, check.violations, bytes)) return undefined;
      this.deps.fail(violationCode(check.violations), describe(check.violations));
      return undefined;
    }
    const frame = check.frame as RunnerFrame & Frame;
    if (isSequenced(frame)) {
      if (!this.accept(frame.seq, bytes)) return undefined;
      this.dispatch(frame);
      return frame;
    }
    switch (frame.t) {
      case 'ack':
        if (frame.ack > this.lastSentSeq)
          this.deps.fail('protocol_error', `ack ${frame.ack} for a frame never sent`);
        else this.release(frame.ack);
        break;
      case 'ping':
        this.sendUnsequenced({ t: 'pong', nonce: frame.nonce });
        // Acks may be lost: a ping is answered with this end's position too, so a sender never waits for ever.
        if (this.recvPos > 0) {
          this.sendUnsequenced({ t: 'ack', ack: this.recvPos });
          this.lastAckSent = this.recvPos;
          this.inSinceAck = 0;
          this.inBytesSinceAck = 0;
        }
        break;
      case 'pong':
        break;
      default:
        // hello, welcome, reject and close are the owner's.
        break;
    }
    return frame;
  }

  /**
   * A request for a method this end does not know is answered `method_not_found` and the connection stays up; an
   * unknown event is ignored (PROTOCOL.md 8.3, 8.4). A request for a known method whose params do not fit is answered
   * `invalid_params`. Each still takes its number. Anything else that fails the gate closes the connection.
   */
  private receiveUnknown(raw: unknown, violations: Violation[], bytes: number): boolean {
    if (violations.some((v) => v.rule !== 'schema')) return false;
    if (!raw || typeof raw !== 'object') return false;
    const r = raw as Record<string, unknown>;
    const seq = r.seq;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return false;
    if (r.stream !== CONTROL_STREAM) return false;
    if (r.t === 'req') {
      const known: readonly string[] =
        this.in === 'toRunner' ? SERVER_METHOD_NAMES : RUNNER_METHOD_NAMES;
      const id = r.id;
      if (typeof r.method !== 'string') return false;
      if (typeof id !== 'string' || id.length < 1 || id.length > 64) return false;
      const method = r.method.slice(0, 64);
      if (!this.accept(seq, bytes)) return true;
      this.answerError(
        id,
        method,
        known.includes(r.method)
          ? { code: 'invalid_params', message: describe(violations), retryable: false }
          : {
              code: 'method_not_found',
              message: `This end does not know the method "${method}"`,
              retryable: false,
            },
      );
      return true;
    }
    if (r.t === 'evt' && this.in === 'toServer') {
      if (typeof r.event !== 'string' || (RUNNER_EVENT_NAMES as string[]).includes(r.event))
        return false;
      this.accept(seq, bytes);
      return true;
    }
    return false;
  }

  /** Applies the numbering rules to an incoming frame. `false`: a repeat (dropped) or a fault (connection closed). */
  private accept(seq: number, bytes: number): boolean {
    if (seq <= this.recvPos) return false;
    if (seq > this.recvPos + 1) {
      this.deps.fail('seq_gap', `expected ${this.recvPos + 1}, received ${seq}`);
      return false;
    }
    if (
      seq - this.lastAckSent > this.limits.maxUnackedFrames ||
      this.inBytesSinceAck + bytes > this.limits.maxUnackedBytes
    ) {
      this.deps.fail('unacked_overflow', 'the other end ran past the unacknowledged window');
      return false;
    }
    this.recvPos = seq;
    this.inSinceAck++;
    this.inBytesSinceAck += bytes;
    const everyFrames = Math.min(
      ACK_EVERY_FRAMES,
      Math.max(1, Math.floor(this.limits.maxUnackedFrames / 2)),
    );
    if (
      this.inSinceAck >= everyFrames ||
      this.inBytesSinceAck >= Math.floor(this.limits.maxUnackedBytes / 2)
    )
      this.sendAck();
    else if (this.ackTimer === undefined)
      this.ackTimer = this.deps.clock.setTimeout(() => this.sendAck(), ACK_DELAY_MS);
    return true;
  }

  private dispatch(frame: Frame): void {
    switch (frame.t) {
      case 'req':
        return this.serveRequest(frame);
      case 'res':
      case 'err':
        return this.settleRequest(frame);
      case 'evt':
        this.deps.handlers.event?.(frame.event as string, frame.data);
        return;
      case 'http.open':
        return this.acceptStream(frame as unknown as OpenFrame);
      default: {
        const stream = this.streams.get(frame.stream as number);
        // Frames for a stream this end already finished or aborted may still be in flight: they are dropped.
        stream?.onFrame(frame);
      }
    }
  }

  // ---- Control requests ----------------------------------------------------

  /** Sends a control request and waits for its response. */
  request(method: string, params: unknown, deadlineMs?: number): Promise<unknown> {
    if (this.endedWith) return Promise.reject(this.endedWith);
    const id = this.deps.nextId();
    return new Promise<unknown>((resolve, reject) => {
      const p: PendingRequest = { method, resolve, reject };
      this.pending.set(id, p);
      let gaveUp = false;
      if (deadlineMs !== undefined)
        p.timer = this.deps.clock.setTimeout(() => {
          gaveUp = true;
          this.pending.delete(id);
          reject(
            new OutcomeUnknownError(
              `${method}: no response within ${deadlineMs} ms`,
              'deadline',
              p.held?.written ?? false,
            ),
          );
        }, deadlineMs);
      this.enqueue(
        (seq) => ({
          t: 'req',
          seq,
          stream: CONTROL_STREAM,
          id,
          method,
          params,
          ...(deadlineMs !== undefined ? { deadlineMs } : {}),
        }),
        { cancelled: () => gaveUp, numbered: (held) => (p.held = held) },
      ).then(
        () => undefined,
        (err: Error) => {
          if (!this.pending.has(id)) return;
          this.deps.clock.clearTimeout(p.timer);
          this.pending.delete(id);
          reject(err);
        },
      );
    });
  }

  private settleRequest(frame: Frame): void {
    const p = this.pending.get(frame.id as string);
    if (!p) return; // A late answer to a request the caller gave up on.
    this.pending.delete(frame.id as string);
    this.deps.clock.clearTimeout(p.timer);
    if (frame.t === 'res') p.resolve(frame.result);
    else p.reject(new ControlRequestError(frame.method as string, frame.error as ControlError));
  }

  private serveRequest(frame: Frame): void {
    const id = frame.id as string;
    const method = frame.method as string;
    const handler = this.deps.handlers.request;
    if (!handler) {
      this.answerError(id, method, {
        code: 'unavailable',
        message: 'This end serves no requests',
        retryable: false,
      });
      return;
    }
    const info: RequestInfo =
      typeof frame.deadlineMs === 'number' ? { deadlineMs: frame.deadlineMs } : {};
    Promise.resolve()
      .then(() => handler(method, frame.params, info))
      .then(
        (result) => this.answer(id, method, result),
        (err: unknown) =>
          this.answerError(
            id,
            method,
            err instanceof ControlFailure
              ? err.error
              : { code: 'internal', message: 'The request failed', retryable: false },
          ),
      );
  }

  private answer(id: string, method: string, result: unknown): void {
    if (this.endedWith) return;
    this.enqueue((seq) => ({ t: 'res', seq, stream: CONTROL_STREAM, id, method, result })).catch(
      (err: unknown) => {
        if (!(err instanceof FrameRefusedError)) return;
        const secret = err.violations.some((v) => v.rule === 'no_secret_value_off_hosted');
        this.answerError(id, method, {
          code: secret ? 'secret_values_forbidden' : 'internal',
          message: secret
            ? `secret values are not sent to a ${this.runnerKind} runner`
            : 'The response was not valid',
          retryable: false,
        });
      },
    );
  }

  private answerError(id: string, method: string, error: ControlError): void {
    if (this.endedWith) return;
    this.enqueue((seq) => ({ t: 'err', seq, stream: CONTROL_STREAM, id, method, error })).catch(
      () => undefined,
    );
  }

  /** Sends an event (runner to control plane only). Resolves when it is numbered. */
  async emit(event: string, data: unknown): Promise<void> {
    await this.enqueue((seq) => ({ t: 'evt', seq, stream: CONTROL_STREAM, event, data }));
  }

  // ---- Streams -------------------------------------------------------------

  /** Opens an HTTP stream. Throws at once when the open is not valid or would open a `never` request again. */
  openStream(spec: OpenSpec): OutgoingStream {
    if (this.endedWith) throw this.endedWith;
    const id = this.nextStreamId;
    const open = {
      ...spec,
      t: 'http.open',
      stream: id,
      headers: filterHeaders(spec.headers, REQUEST_HEADERS),
      noBody: spec.noBody ?? false,
    } as Frame;
    const check = checkFrame(
      { ...open, seq: 1 },
      { direction: this.out, runnerKind: this.runnerKind },
    );
    if (!check.ok) throw new FrameRefusedError(check.violations);
    // A call to an agent on another runner exists only behind its feature: a control plane that did not turn it on
    // would not know the frame.
    if (this.role === 'runner' && spec.target.kind === 'agent' && !this.has(RELAY_AGENT_FEATURE))
      throw new FeatureOffError(RELAY_AGENT_FEATURE);
    if (spec.replay === 'never' && !this.deps.opened.claim(spec.requestId))
      throw new ReplayRefusedError(spec.requestId);
    this.nextStreamId += 2;
    const stream = new LinkStream(this, id, true, check.frame as unknown as OpenFrame);
    this.streams.set(id, stream);
    const numbered = this.takeSlot().then(() => {
      if (stream.isFinished) {
        this.releaseSlot();
        throw new LinkError('cancelled');
      }
      stream.counted = true;
      return this.enqueue((seq) => ({ ...open, seq }), {
        cancelled: () => stream.isFinished,
        numbered: (held) => stream.setOpenHeld(held),
      });
    });
    stream.start(numbered);
    return stream;
  }

  private takeSlot(): Promise<void> {
    if (this.slotWaiters.length === 0 && this.openedByMe < this.limits.maxOpenStreams) {
      this.openedByMe++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) =>
      this.slotWaiters.push(() => {
        if (this.endedWith) return reject(this.endedWith);
        this.openedByMe++;
        resolve();
      }),
    );
  }

  private releaseSlot(): void {
    this.openedByMe--;
    this.slotWaiters.shift()?.();
  }

  private acceptStream(open: OpenFrame): void {
    if (open.stream <= this.highestPeerStream) {
      this.deps.fail('protocol_error', `stream ${open.stream} was already used`);
      return;
    }
    this.highestPeerStream = open.stream;
    const stream = new LinkStream(this, open.stream, false, open);
    this.streams.set(open.stream, stream);
    this.openedByPeer++;
    if (this.openedByPeer > this.limits.maxOpenStreams)
      return stream.abort('too_many_streams', { dispatched: false });
    if (this.role === 'server' && open.target.kind === 'agent' && !this.has(RELAY_AGENT_FEATURE))
      return stream.abort('not_allowed', {
        dispatched: false,
        message: `the ${RELAY_AGENT_FEATURE} feature is not on for this session`,
      });
    if (open.replay === 'never' && !this.deps.received.claim(open.requestId)) {
      // The first one may have reached the agent: this one is refused, without promising anything about the first.
      return stream.abort('duplicate_request', {
        message: `request ${open.requestId} was already received`,
      });
    }
    const handler = this.deps.handlers.stream;
    if (!handler) return stream.abort('not_allowed', { dispatched: false });
    stream.initialGrant();
    handler(stream);
  }

  /** @internal Called by a stream when it is over. */
  streamDone(stream: LinkStream): void {
    if (this.streams.get(stream.id) !== stream) return;
    this.streams.delete(stream.id);
    if (stream.opener) {
      if (stream.counted) this.releaseSlot();
    } else this.openedByPeer--;
  }

  /** @internal */
  get guards(): { opened: ReplayGuard; received: ReplayGuard } {
    return { opened: this.deps.opened, received: this.deps.received };
  }

  /** @internal */
  failConnection(code: CloseCode, message: string): void {
    this.deps.fail(code, message);
  }

  /** @internal */
  get clock(): Clock {
    return this.deps.clock;
  }
}

const describe = (violations: Violation[]): string =>
  violations
    .slice(0, 3)
    .map((v) => `${v.rule} at ${v.path || '(frame)'}`)
    .join('; ');

// ---- HTTP streams ---------------------------------------------------------------

type OpenFrame = AgentStreamOpen | EndpointStreamOpen | RelayStreamOpen;
type OpenFields<F> = Omit<F, 't' | 'seq' | 'stream' | 'headers' | 'noBody'> & {
  headers?: Iterable<[string, string]>;
  noBody?: boolean;
};
/** What the control plane gives to open a stream to an agent. */
export type AgentOpenSpec = OpenFields<AgentStreamOpen>;
/** What a runner gives to open a stream to an endpoint of the control plane. */
export type EndpointOpenSpec = OpenFields<EndpointStreamOpen>;
/** What a runner gives to open a stream to an agent on another runner, relayed by the control plane (`relay.agent`). */
export type RelayOpenSpec = OpenFields<RelayStreamOpen>;
export type OpenSpec = AgentOpenSpec | EndpointOpenSpec | RelayOpenSpec;

export interface HttpResponse {
  status: number;
  headers: HeaderList;
  body: BodyReader;
}

export interface AbortOptions {
  /** `false` promises that none of the request reached the agent or endpoint (receiver only). */
  dispatched?: boolean;
  message?: string;
}

/** A stream this end opened. */
export interface OutgoingStream {
  readonly id: number;
  readonly requestId: string;
  readonly replay: ReplayPolicy;
  /** The response head and body. Rejects with `StreamAbortedError` or `OutcomeUnknownError`. */
  readonly response: Promise<HttpResponse>;
  /** Resolves when both ends have ended the stream; rejects when it was aborted or lost. */
  readonly done: Promise<void>;
  /** Sends body bytes. Waits for stream credit and for room in the window. */
  write(data: string | Uint8Array): Promise<void>;
  /** The request body is complete. */
  end(): Promise<void>;
  abort(code: StreamAbortCode, options?: { message?: string }): void;
}

/** A stream the other end opened. */
export interface IncomingStream {
  readonly id: number;
  readonly open: OpenFrame;
  /** The request body. */
  readonly body: BodyReader;
  readonly done: Promise<void>;
  /** Sends the response status and headers. Once, before any body. */
  respond(status: number, headers?: Iterable<[string, string]>): Promise<void>;
  write(data: string | Uint8Array): Promise<void>;
  end(): Promise<void>;
  abort(code: StreamAbortCode, options?: AbortOptions): void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: Error) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

const toBase64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');

/** One HTTP stream on one end. It is both `OutgoingStream` (opener) and `IncomingStream` (receiver). */
export class LinkStream implements OutgoingStream, IncomingStream {
  readonly requestId: string;
  readonly replay: ReplayPolicy;
  readonly body: BodyReader;
  /** @internal Whether this stream holds one of the opener's slots. */
  counted = false;

  private sendCredit: number;
  private creditWake: (() => void) | undefined;
  private localEnded: boolean;
  private headSent = false;
  private remoteEnded: boolean;
  private headReceived = false;
  private allowance: number;
  private pendingGrant = 0;
  private readonly grantAt: number;
  private readonly window: number;
  private chain: Promise<unknown> = Promise.resolve();
  private openHeld: Held | undefined;
  private openCancelled = false;
  private finished = false;
  private failure: Error | undefined;
  private readonly head = deferred<HttpResponse>();
  private readonly finish = deferred<void>();

  constructor(
    private readonly session: LinkSession,
    readonly id: number,
    readonly opener: boolean,
    readonly open: OpenFrame,
  ) {
    this.requestId = open.requestId;
    this.replay = open.replay;
    const { initialStreamCredit, maxChunkBytes } = session.limits;
    this.sendCredit = initialStreamCredit;
    this.allowance = initialStreamCredit;
    // Credit goes back once half a window was read. With no initial credit the window is one chunk, granted up front.
    this.window = initialStreamCredit > 0 ? initialStreamCredit : maxChunkBytes;
    this.grantAt = Math.max(1, Math.floor(this.window / 2));
    this.body = new BodyReader((n) => this.consumed(n));
    // The opener sends nothing more when there is no body; the receiver then has a complete (empty) body.
    this.localEnded = opener && open.noBody;
    this.remoteEnded = !opener && open.noBody;
    if (this.remoteEnded) this.body.end();
  }

  get response(): Promise<HttpResponse> {
    return this.head.promise;
  }
  get done(): Promise<void> {
    return this.finish.promise;
  }

  /** @internal The open frame is on its way (opener). */
  start(numbered: Promise<Held>): void {
    this.chain = numbered.then(
      () => undefined,
      (err: Error) => {
        if (!this.openHeld && this.replay === 'never')
          this.session.guards.opened.release(this.requestId);
        this.fail(err);
        throw err;
      },
    );
    this.chain.catch(() => undefined);
  }

  /** @internal */
  setOpenHeld(held: Held): void {
    this.openHeld = held;
  }

  /** @internal */
  get isFinished(): boolean {
    return this.finished || this.openCancelled;
  }

  /** @internal With no initial credit the opener could never send a body: the receiver grants a first window. */
  initialGrant(): void {
    if (this.session.limits.initialStreamCredit === 0) this.grant(this.window);
  }

  // ---- Sending ---------------------------------------------------------------

  write(data: string | Uint8Array): Promise<void> {
    return this.queue(() => this.sendBody(data));
  }

  end(): Promise<void> {
    return this.queue(async () => {
      if (this.localEnded) return;
      if (!this.opener && !this.headSent)
        throw new LinkError('respond() before end(): the response has no status yet');
      await this.send((seq) => ({ t: 'http.end', seq, stream: this.id }));
      this.localEnded = true;
      this.maybeDone();
    });
  }

  respond(status: number, headers?: Iterable<[string, string]>): Promise<void> {
    if (this.opener) return Promise.reject(new LinkError('the opener does not respond'));
    return this.queue(async () => {
      if (this.headSent) throw new LinkError('the response head was already sent');
      this.headSent = true;
      const list = filterHeaders(headers, RESPONSE_HEADERS);
      await this.send((seq) => ({
        t: 'http.head',
        seq,
        stream: this.id,
        status,
        headers: list,
      }));
    });
  }

  abort(code: StreamAbortCode, options: AbortOptions = {}): void {
    if (this.finished) return;
    const dispatched = this.opener ? undefined : options.dispatched;
    const err = new StreamAbortedError(code, dispatched, false, options.message);
    this.fail(err);
    if (!this.opener && dispatched === false && this.replay === 'never')
      this.session.guards.received.release(this.requestId);
    if (this.opener && !this.openHeld) {
      // The open was never numbered: nothing is sent, and the request may be made again.
      this.openCancelled = true;
      if (this.replay === 'never') this.session.guards.opened.release(this.requestId);
      return;
    }
    this.session
      .enqueue((seq) => ({
        t: 'http.abort',
        seq,
        stream: this.id,
        code,
        ...(options.message !== undefined ? { message: options.message } : {}),
        ...(dispatched !== undefined ? { dispatched } : {}),
      }))
      .catch(() => undefined);
  }

  private queue(step: () => Promise<void>): Promise<void> {
    const next = this.chain.then(() => {
      if (this.failure) throw this.failure;
      return step();
    });
    this.chain = next.catch(() => undefined);
    return next;
  }

  private send(build: (seq: number) => Frame): Promise<Held> {
    return this.session.enqueue(build, { cancelled: () => this.isFinished });
  }

  private async sendBody(data: string | Uint8Array): Promise<void> {
    if (this.localEnded) throw new LinkError('the body was already ended');
    if (!this.opener && !this.headSent)
      throw new LinkError('respond() before write(): the response has no status yet');
    const text = typeof data === 'string';
    const bytes = text ? utf8.encode(data) : data;
    let at = 0;
    while (at < bytes.length) {
      await this.waitForCredit();
      let n = Math.min(bytes.length - at, this.session.limits.maxChunkBytes, this.sendCredit);
      // Text is cut on a character boundary where it can be, so the chunk can travel as text.
      if (text && at + n < bytes.length) {
        let m = n;
        while (m > 0 && (bytes[at + m]! & 0xc0) === 0x80) m--;
        if (m > 0) n = m;
      }
      const piece = bytes.subarray(at, at + n);
      let encoding: 'utf8' | 'base64' = 'base64';
      let payload = '';
      if (text) {
        try {
          payload = strictUtf8.decode(piece);
          encoding = 'utf8';
        } catch {
          encoding = 'base64';
        }
      }
      if (encoding === 'base64') payload = toBase64(piece);
      this.sendCredit -= n;
      await this.send((seq) => ({ t: 'http.data', seq, stream: this.id, encoding, data: payload }));
      at += n;
    }
  }

  private async waitForCredit(): Promise<void> {
    while (this.sendCredit <= 0) {
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => (this.creditWake = resolve));
    }
    if (this.failure) throw this.failure;
  }

  private wakeWriter(): void {
    const wake = this.creditWake;
    this.creditWake = undefined;
    wake?.();
  }

  // ---- Receiving -------------------------------------------------------------

  private consumed(n: number): void {
    this.pendingGrant += n;
    if (this.pendingGrant >= this.grantAt) {
      const bytes = this.pendingGrant;
      this.pendingGrant = 0;
      this.grant(bytes);
    }
  }

  private grant(bytes: number): void {
    if (this.finished || this.remoteEnded || bytes <= 0) return;
    this.allowance += bytes;
    this.session
      .enqueue((seq) => ({ t: 'credit', seq, stream: this.id, bytes }), {
        cancelled: () => this.finished,
      })
      .catch(() => undefined);
  }

  /** @internal A numbered frame for this stream, in order. */
  onFrame(frame: Frame): void {
    if (this.finished) return;
    switch (frame.t) {
      case 'credit':
        this.sendCredit += frame.bytes as number;
        this.wakeWriter();
        return;
      case 'http.head':
        if (!this.opener || this.headReceived)
          return this.session.failConnection(
            'protocol_error',
            `unexpected head on stream ${this.id}`,
          );
        this.headReceived = true;
        this.head.resolve({
          status: frame.status as number,
          headers: frame.headers as HeaderList,
          body: this.body,
        });
        // With no initial credit, the opener grants a first window for the response body.
        if (this.session.limits.initialStreamCredit === 0) this.grant(this.window);
        return;
      case 'http.data': {
        if (this.remoteEnded || (this.opener && !this.headReceived))
          return this.session.failConnection(
            'protocol_error',
            `unexpected body on stream ${this.id}`,
          );
        const f = frame as unknown as { encoding: 'utf8' | 'base64'; data: string };
        const n = httpDataBytes(f);
        if (n > this.allowance)
          return this.session.failConnection(
            'flow_control_violation',
            `stream ${this.id}: ${n} bytes with ${this.allowance} allowed`,
          );
        this.allowance -= n;
        this.body.push(f.encoding === 'utf8' ? utf8.encode(f.data) : Buffer.from(f.data, 'base64'));
        return;
      }
      case 'http.end':
        if (this.remoteEnded || (this.opener && !this.headReceived))
          return this.session.failConnection(
            'protocol_error',
            `unexpected end on stream ${this.id}`,
          );
        this.remoteEnded = true;
        this.body.end();
        this.maybeDone();
        return;
      case 'http.abort': {
        const dispatched = frame.dispatched as boolean | undefined;
        if (this.opener && dispatched === false && this.replay === 'never')
          this.session.guards.opened.release(this.requestId);
        this.fail(
          new StreamAbortedError(
            frame.code as StreamAbortCode,
            this.opener ? dispatched : undefined,
            true,
            frame.message as string | undefined,
          ),
        );
        return;
      }
    }
  }

  private maybeDone(): void {
    if (this.finished || !this.localEnded || !this.remoteEnded) return;
    if (this.opener ? !this.headReceived : !this.headSent) return;
    this.finished = true;
    this.finish.resolve();
    this.session.streamDone(this);
  }

  private fail(err: Error): void {
    if (this.finished) return;
    this.finished = true;
    this.failure = err;
    this.head.reject(err);
    this.body.fail(err);
    this.finish.reject(err);
    this.wakeWriter();
    this.session.streamDone(this);
  }

  /** @internal The session ended under this stream. */
  lost(reason: 'reset' | 'closed', message: string): void {
    if (this.finished) return;
    const mayHaveArrived = this.opener ? (this.openHeld?.written ?? false) : true;
    if (this.opener && !mayHaveArrived && this.replay === 'never')
      this.session.guards.opened.release(this.requestId);
    this.fail(
      this.opener
        ? new OutcomeUnknownError(message, reason, mayHaveArrived)
        : new StreamAbortedError('stream_lost', undefined, false, message),
    );
  }
}
