import {
  RESCUE_HOLD_MS,
  checkRescueMessage,
  type RescueAnswer,
  type RescueDirective,
  type RescuePoll,
  type RescueReason,
  type RescueViolation,
  type RunnerKind,
} from '@kramahq/runner-protocol';

import { systemClock, type Clock } from './clock.js';
import { Listeners } from './types.js';

/**
 * The rescue channel (feature `rescue`, PROTOCOL.md section 8.7): when a runner cannot establish or keep its WebSocket it
 * makes a small long poll to the same service, says why, and gets back one directive. It carries no frame. The runner's
 * side is in `RunnerLink` (`RunnerLinkOptions.rescue`); the control plane's is `RescueDesk` below. The HTTP of the poll is
 * the application's: a `RescuePoller` on the runner, a route on the server that hands the body to `RescueDesk.poll`.
 */

/** What the poll's HTTP request came back with. A network failure rejects. */
export interface RescueResponse {
  status: number;
  /** The parsed JSON body, when there was one. */
  body?: unknown;
}

/**
 * Sends one poll and waits for the answer (held by the control plane for up to `RESCUE_HOLD_MS`). The runner side of
 * `@kramahq/runner-ws` has one over HTTPS, authenticated like the connection request and through the same proxy.
 */
export type RescuePoller = (
  poll: RescuePoll,
  options: { signal: AbortSignal },
) => Promise<RescueResponse>;

export interface RunnerRescueOptions {
  poll: RescuePoller;
  /** Why an attempt to connect failed, from the connector's error. Default `unknown`. */
  classify?: (error: unknown) => RescueReason;
  /** Failed attempts in a row before the runner polls. Default 3. */
  afterFailures?: number;
  /**
   * A connection shorter than this counts as failed (`ws_closed`): a proxy that lets the upgrade through and cuts the
   * socket soon after. Default 30 s.
   */
  keepMs?: number;
  /** The connect address, against which a `retry_at` address is checked. Without it `retry_at` is ignored. */
  home?: string | URL;
  /** Other origins of the same service a `retry_at` may name, from this runner's own settings (never the server's). */
  allowedOrigins?: readonly string[];
  /** `update { version }`: start the runner's own update flow for that version (the control plane names a version only). */
  onUpdate?: (version: string) => void;
  /** Waits between polls that failed or came back at once: from `initialMs`, doubling, up to `maxMs`. Default 1 s, 60 s. */
  backoff?: { initialMs?: number; maxMs?: number };
}

/** Statuses that say the control plane has no rescue channel: the runner stops polling it. */
export const RESCUE_UNSUPPORTED_STATUSES: ReadonlySet<number> = new Set([404, 405, 501]);

/** What a runner's rescue is doing, for a person (`RunnerLink` event `rescue`). */
export interface RescueStatus {
  /** Whether the runner is reaching the service through the rescue channel now. */
  active: boolean;
  reason?: RescueReason;
  attempts?: number;
  /** The last directive it acted on. */
  directive?: RescueDirective;
  /** A `retry_at` it refused (not the service's origin, nor allowed here), or an answer it could not read. */
  refused?: string;
  /** The control plane has no rescue channel (or turned the feature off): the runner does not poll it. */
  unsupported?: boolean;
}

// ---- The control plane's desk --------------------------------------------------

/** Who is polling, from the credential of the request (never from its body). */
export interface RescueIdentity {
  orgId: string;
  runnerId: string;
  kind: RunnerKind;
}

/** A runner that reaches the service only through the rescue channel. */
export interface RescueEntry {
  runnerId: string;
  orgId: string;
  kind: RunnerKind;
  /** When it first polled in this stretch (ISO). */
  since: string;
  /** Its last poll (ISO). */
  lastPollAt: string;
  reason: RescueReason;
  attempts: number;
  polls: number;
  sessionId?: string;
  lastReceivedSeq?: number;
  runnerVersion?: string;
  /** Whether a poll of it is held now. */
  held: boolean;
}

export type RescueReply =
  | { status: 200; body: RescueAnswer }
  | { status: 400; body: { error: 'invalid_rescue_poll'; violations: RescueViolation[] } };

export interface RescueDeskOptions {
  clock?: Clock;
  /** Wall time for the registry, ISO. Default `new Date().toISOString()`. */
  now?: () => string;
  /** How long a poll is held when there is nothing to say. Default `RESCUE_HOLD_MS`. */
  holdMs?: number;
  /** A runner that has not polled for this long is no longer listed. Default three holds. */
  forgetAfterMs?: number;
  /**
   * An answer at once, instead of holding: `update` for a runner too old to connect, `wait` while the service drains,
   * `stop` for a runner that may not connect. `undefined`: hold.
   */
  decide?: (who: RescueIdentity, poll: RescuePoll) => RescueDirective | undefined;
}

interface RescueDeskEvents extends Record<string, unknown> {
  /** A runner entered or left the list, or polled again. */
  change: { runnerId: string; entry: RescueEntry | undefined };
}

interface Held {
  answer: (d: RescueDirective) => void;
}

/**
 * The control plane's side of the rescue channel: answers polls with one directive, holds a poll while there is nothing
 * to say (so a runner on its way back can be told "connect now" at once, `nudge`), and keeps the list of runners that
 * reach the service only this way, for a person to see.
 */
export class RescueDesk {
  private readonly clock: Clock;
  private readonly now: () => string;
  private readonly holdMs: number;
  private readonly forgetAfterMs: number;
  private readonly entries = new Map<string, RescueEntry & { at: number }>();
  private readonly held = new Map<string, Held>();
  private readonly listeners = new Listeners<RescueDeskEvents>();

  constructor(private readonly o: RescueDeskOptions = {}) {
    this.clock = o.clock ?? systemClock;
    this.now = o.now ?? (() => new Date().toISOString());
    this.holdMs = o.holdMs ?? RESCUE_HOLD_MS;
    this.forgetAfterMs = o.forgetAfterMs ?? this.holdMs * 3;
  }

  on<K extends keyof RescueDeskEvents>(
    event: K,
    fn: (value: RescueDeskEvents[K]) => void,
  ): () => void {
    return this.listeners.on(event, fn);
  }

  /**
   * One poll: checked (`checkRescueMessage`), recorded, and answered with one directive, at once or when the hold ends,
   * `nudge` is called or `signal` aborts (the request went away; the answer is then not sent). A runner has at most one
   * poll held: a newer one answers the older with `none`.
   */
  poll(who: RescueIdentity, raw: unknown, signal?: AbortSignal): Promise<RescueReply> {
    const check = checkRescueMessage('poll', raw);
    if (!check.ok)
      return Promise.resolve({
        status: 400,
        body: { error: 'invalid_rescue_poll', violations: check.violations },
      });
    const poll = check.message;
    const at = this.clock.now();
    const before = this.entries.get(who.runnerId);
    const entry = {
      runnerId: who.runnerId,
      orgId: who.orgId,
      kind: who.kind,
      since: before?.since ?? this.now(),
      lastPollAt: this.now(),
      reason: poll.reason,
      attempts: poll.attempts,
      polls: (before?.polls ?? 0) + 1,
      ...(poll.sessionId ? { sessionId: poll.sessionId } : {}),
      ...(poll.lastReceivedSeq !== undefined ? { lastReceivedSeq: poll.lastReceivedSeq } : {}),
      ...(poll.runnerVersion ? { runnerVersion: poll.runnerVersion } : {}),
      held: false,
      at,
    };
    this.entries.set(who.runnerId, entry);
    this.held.get(who.runnerId)?.answer({ do: 'none' });

    const now = this.o.decide?.(who, poll);
    if (now) {
      this.changed(who.runnerId);
      return Promise.resolve(this.reply(now));
    }
    return new Promise<RescueReply>((resolve) => {
      const finish = (directive: RescueDirective) => {
        if (this.held.get(who.runnerId) !== slot) return;
        this.held.delete(who.runnerId);
        this.clock.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const e = this.entries.get(who.runnerId);
        if (e) {
          e.held = false;
          e.at = this.clock.now();
        }
        this.changed(who.runnerId);
        resolve(this.reply(directive));
      };
      const slot: Held = { answer: finish };
      const onAbort = () => finish({ do: 'none' });
      this.held.set(who.runnerId, slot);
      entry.held = true;
      this.changed(who.runnerId);
      const timer = this.clock.setTimeout(() => finish({ do: 'none' }), this.holdMs);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Answers the runner's held poll now, by default with "connect now". Whether one was held. */
  nudge(runnerId: string, directive: RescueDirective = { do: 'retry', afterMs: 0 }): boolean {
    const h = this.held.get(runnerId);
    if (!h) return false;
    h.answer(directive);
    return true;
  }

  /** The runner is on its WebSocket again: it leaves the list, and a poll still held is answered `none`. */
  connected(runnerId: string): void {
    this.held.get(runnerId)?.answer({ do: 'none' });
    if (this.entries.delete(runnerId))
      this.listeners.emit('change', { runnerId, entry: undefined });
  }

  /** The runner reaches the service only through the rescue channel: what it last said. */
  entry(runnerId: string): RescueEntry | undefined {
    const e = this.entries.get(runnerId);
    if (!e) return undefined;
    if (!e.held && this.clock.now() - e.at > this.forgetAfterMs) {
      this.entries.delete(runnerId);
      return undefined;
    }
    const { at, ...view } = e;
    void at;
    return view;
  }

  /** Every runner in rescue now. */
  list(filter: { orgId?: string } = {}): RescueEntry[] {
    return [...this.entries.keys()]
      .map((id) => this.entry(id))
      .filter((e): e is RescueEntry => !!e && (!filter.orgId || e.orgId === filter.orgId));
  }

  /** Answers every held poll with `none` (the server is stopping). */
  close(): void {
    for (const h of [...this.held.values()]) h.answer({ do: 'none' });
  }

  private reply(directive: RescueDirective): RescueReply {
    const body: RescueAnswer = { directive, holdMs: this.holdMs };
    // The answer passes the same gate the runner applies: a desk cannot send what the channel must not carry.
    const check = checkRescueMessage('answer', body);
    return { status: 200, body: check.ok ? check.message : { directive: { do: 'none' } } };
  }

  private changed(runnerId: string): void {
    this.listeners.emit('change', { runnerId, entry: this.entry(runnerId) });
  }
}
