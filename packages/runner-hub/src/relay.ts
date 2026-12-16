import { randomUUID } from 'node:crypto';
import {
  FrameRefusedError,
  OutcomeUnknownError,
  ReplayRefusedError,
  StreamAbortedError,
  classifyA2A,
  relayedRequestId,
  type AgentOpenSpec,
  type IncomingStream,
  type OutgoingStream,
} from '@kramahq/runner-link';
import {
  authorizeRelayStream,
  type RelayParty,
  type RelayStreamOpen,
  type ReplayPolicy,
  type StreamAbortCode,
} from '@kramahq/runner-protocol';

/**
 * Calls between agents on different runners (ADR-0035, "Placement is per agent"; PROTOCOL.md 5.1 and 8.5). An agent
 * calls a peer through a loopback stand-in on its own runner; that runner opens a stream to the control plane whose
 * target is the peer; this relays it to the runner that holds the peer, as an ordinary agent stream, and hands the
 * answer back piece by piece. Who may call whom is decided here, from the hub's own records. The call is written to
 * the run's transcript here too, once.
 */

/** One side of a relayed call: the agent and the runner the hub's record says holds it. */
export interface RelayAgent {
  agentInstanceId: string;
  runnerId: string;
}

/** What the relay saw of a call, for the run's transcript. Everything that belongs to one relayed request shares `callId`. */
export interface RelayTapEvent {
  /** The organisation of the run, from the hub's record of the calling agent. */
  orgId: string;
  runId: string;
  caller: RelayAgent;
  callee: RelayAgent;
  /** One per relayed request (a request that is made again after it was not delivered is a new one). */
  callId: string;
  /** Position within the call, from 0. */
  index: number;
  /** `out`: the caller to the callee. `in`: the callee to the caller. */
  direction: 'out' | 'in';
  /**
   * `request`: what the caller sent. `frame`: one event of a streamed answer. `response`: an answer that is not a
   * stream. `error`: the call broke off, and whether it may have been delivered. `refused`: the hub did not relay it.
   */
  kind: 'request' | 'frame' | 'response' | 'error' | 'refused';
  /** The request as the link names it on the callee's hop, and the A2A method and message id when the body has them. */
  requestId: string;
  replay: ReplayPolicy;
  rpc?: string;
  messageId?: string;
  /** The protocol payload as plain JSON where it is JSON, else as text. */
  body: unknown;
}

/** Called for every relayed request and frame, synchronously and without waiting; a tap that throws is ignored. */
export type RelayTap = (e: RelayTapEvent) => void;

export interface RelayOptions {
  /**
   * How long a call waits for the callee's runner when its link is down, before it is refused undelivered. The caller
   * is an agent in the middle of a tool call (or reading a card, with a few seconds of patience), so this only bridges
   * a reconnect; the run's own waiting and grace rules (the registry) are what decide the run. Default 3 s; 0 refuses
   * at once.
   */
  waitMs?: number;
  /** Largest request body relayed. A2A requests are small. Default 4 MiB. */
  maxRequestBytes?: number;
  /** Sees every relayed call, for the run's transcript. */
  tap?: RelayTap;
}

/** The hub's record of an agent, as far as the relay reads it. */
export interface RelayBinding {
  agentInstanceId: string;
  runnerId: string;
  orgId: string;
  runId: string;
  /** The agents its spawn named as peers. */
  peers?: readonly string[];
  stopped?: boolean;
}

/**
 * What the relay needs of the hub, and nothing else. With one control plane it is the hub itself. With several replicas
 * the runner that holds the callee may be connected to another one: whatever knows which (the replicas' bus) implements
 * `runner`, `whenConnected` and `openAgentStream`, and the relay does not change.
 */
export interface RelayHub {
  /** The record of an agent the control plane started, whichever runner holds it. */
  binding(agentInstanceId: string): RelayBinding | undefined;
  /** A runner the control plane knows: whose it is, and whether its link is up now. */
  runner(runnerId: string): { orgId: string; connected: boolean } | undefined;
  /** Resolves when the runner's link is up; rejects after `timeoutMs` or when `signal` aborts. */
  whenConnected(
    runnerId: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<void>;
  /** Opens an A2A stream to an agent on the runner that holds it. Throws when no session of that runner exists. */
  openAgentStream(runnerId: string, spec: AgentOpenSpec): OutgoingStream;
  /** The record of `replay: never` requests per runner, so an id can be tied to its run and forgotten with it. */
  guardsOf(runnerId: string): {
    opened: { associate(requestId: string, runId: string): void };
    received: { associate(requestId: string, runId: string): void };
  };
  /** How long runs wait for each runner (the registry of runner states, M13.3d). */
  registry: {
    get(
      runnerId: string,
    ): { state: string; since: number; graceMs: number; graceEndsAt?: number } | undefined;
    now(): number;
  };
}

/** Thrown by `openAgentStream` when the runner has no session (see `RunnerUnavailableError` in the hub). */
const isUnavailable = (e: unknown): boolean =>
  e instanceof Error && e.name === 'RunnerUnavailableError';

const party = (b: RelayBinding): RelayParty => ({
  runnerId: b.runnerId,
  orgId: b.orgId,
  runId: b.runId,
  peers: b.peers ?? [],
  stopped: b.stopped,
});

const REFUSALS: Partial<Record<StreamAbortCode, string>> = {
  binding_invalid: 'The calling agent was not started by this runner for this run',
  agent_not_found: 'No such agent in this run',
  not_allowed: 'The calling agent may not call that agent: its spawn does not name it as a peer',
  agent_not_running: 'The called agent was stopped',
};

/** Why the callee cannot be reached now, in the words of the run's waiting rules (M13.3d). */
export function describeAway(hub: Pick<RelayHub, 'registry'>, callee: RelayAgent): string {
  const s = hub.registry.get(callee.runnerId);
  const who = `The runner that holds ${callee.agentInstanceId} (${callee.runnerId})`;
  if (!s || s.state !== 'disconnected') return `${who} is not connected.`;
  const left = (s.graceEndsAt ?? s.since + s.graceMs) - hub.registry.now();
  if (left <= 0)
    return `${who} has been away for longer than the run waits for it; the run is paused until it is back.`;
  const minutes = Math.max(1, Math.ceil(left / 60_000));
  return `${who} is away. The run waits for it for up to ${minutes} more minute${minutes === 1 ? '' : 's'}; try again when it is back.`;
}

const utf8 = new TextDecoder();

/** JSON where the text is JSON, else the text. */
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

const TAP_BODY_MAX = 4 * 1024 * 1024;

/** Turns the bytes of an answer into tap events as they pass: one per server-sent event, or one for a whole JSON body. */
class AnswerTap {
  private readonly sse: boolean;
  private readonly decoder = new TextDecoder();
  private text = '';
  private size = 0;
  private dropped = false;

  constructor(
    private readonly status: number,
    contentType: string,
    private readonly emit: (kind: 'frame' | 'response', body: unknown) => void,
  ) {
    this.sse = /^text\/event-stream\b/i.test(contentType);
  }

  feed(chunk: Uint8Array): void {
    this.size += chunk.length;
    if (this.dropped) return;
    this.text += this.decoder.decode(chunk, { stream: true });
    if (!this.sse) {
      if (this.text.length > TAP_BODY_MAX) {
        this.dropped = true;
        this.text = '';
      }
      return;
    }
    for (;;) {
      const end = /\r?\n\r?\n/.exec(this.text);
      if (!end) break;
      this.event(this.text.slice(0, end.index));
      this.text = this.text.slice(end.index + end[0].length);
    }
    if (this.text.length > TAP_BODY_MAX) {
      this.dropped = true;
      this.text = '';
    }
  }

  end(): void {
    this.text += this.decoder.decode();
    if (this.sse) {
      if (this.text.trim()) this.event(this.text);
      return;
    }
    this.emit('response', {
      status: this.status,
      ...(this.dropped
        ? { truncated: true, bytes: this.size }
        : this.text
          ? { body: parsed(this.text) }
          : {}),
    });
  }

  private event(block: string): void {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''));
    // Comments and heartbeats carry no data: they are not part of the conversation.
    if (data.length) this.emit('frame', parsed(data.join('\n')));
  }
}

async function readBounded(
  body: AsyncIterable<Uint8Array>,
  max: number,
): Promise<Uint8Array | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > max) return undefined;
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

/** Relays agent-to-agent calls for one hub. */
export class AgentRelay {
  constructor(
    private readonly hub: RelayHub,
    private readonly o: RelayOptions & { onError?: (e: unknown, where: string) => void } = {},
  ) {}

  /**
   * Serves one stream a runner opened to an agent. `from` is who the connection belongs to, as the transport
   * established it. Nothing is sent to any runner before the hub's own records allow the call.
   */
  async serve(
    from: { runnerId: string; orgId: string },
    stream: IncomingStream & { open: RelayStreamOpen },
  ): Promise<void> {
    const open = stream.open;
    const callerId = open.binding.agentInstanceId;
    const calleeId = open.target.agentInstanceId;
    const callerBinding = this.hub.binding(callerId);
    const calleeBinding = this.hub.binding(calleeId);
    const parties = new Map<string, RelayParty>();
    if (callerBinding) parties.set(callerId, party(callerBinding));
    if (calleeBinding) parties.set(calleeId, party(calleeBinding));
    let decision = authorizeRelayStream(open, from, parties);
    // The callee's runner must be one of the same organisation, by the hub's record of that runner's own credential.
    if (decision.allowed) {
      const holder = this.hub.runner(calleeBinding!.runnerId);
      if (holder && holder.orgId !== callerBinding!.orgId)
        decision = { allowed: false, code: 'agent_not_found', dispatched: false };
    }

    let index = 0;
    const callId = `${open.requestId}.${randomUUID().slice(0, 8)}`;
    let named: { requestId: string; replay: ReplayPolicy; rpc?: string; messageId?: string } = {
      requestId: open.requestId,
      replay: open.replay,
    };
    // Reading a card or probing health is not part of the run's conversation, as for the gateway's own calls.
    const recorded = open.method === 'POST';
    const tap = (
      direction: RelayTapEvent['direction'],
      kind: RelayTapEvent['kind'],
      body: unknown,
    ): void => {
      if (!this.o.tap || !recorded || !callerBinding) return;
      try {
        this.o.tap({
          orgId: callerBinding.orgId,
          runId: callerBinding.runId,
          caller: { agentInstanceId: callerId, runnerId: callerBinding.runnerId },
          callee: { agentInstanceId: calleeId, runnerId: calleeBinding?.runnerId ?? '' },
          callId,
          index: index++,
          direction,
          kind,
          ...named,
          body,
        });
      } catch {
        /* a tap must never break a call */
      }
    };

    if (!decision.allowed) {
      const message = REFUSALS[decision.code] ?? 'The call is not allowed';
      // A caller the hub cannot vouch for has no run to record it in; a real caller that overreached does.
      if (decision.code !== 'binding_invalid')
        tap('out', 'refused', { code: decision.code, message });
      return stream.abort(decision.code, { dispatched: false, message });
    }
    const caller = callerBinding!;
    const callee = calleeBinding!;
    const target: RelayAgent = { agentInstanceId: calleeId, runnerId: callee.runnerId };
    if (open.replay === 'never')
      this.hub.guardsOf(from.runnerId).received.associate(open.requestId, caller.runId);

    const gone = new AbortController();
    stream.done.catch(() => gone.abort());
    let out: OutgoingStream | undefined;
    let headSent = false;
    // A failure on the caller's own stream is not a failure of the call: there is nobody left to tell.
    let callerFailed = false;
    const toCaller = <T>(p: Promise<T>): Promise<T> =>
      p.catch((e: unknown) => {
        callerFailed = true;
        throw e;
      });
    try {
      // The request is read whole, as on every other hop: it is small, and what it is decides how it may be relayed.
      const max = this.o.maxRequestBytes ?? 4 * 1024 * 1024;
      const body = open.noBody ? new Uint8Array() : await toCaller(readBounded(stream.body, max));
      if (!body)
        return stream.abort('too_large', {
          dispatched: false,
          message: `A request to an agent is at most ${max} bytes`,
        });
      const text = body.length ? utf8.decode(body) : undefined;
      // The hub classifies the request itself and keeps the stricter answer: a runner cannot make a send repeatable.
      const mine = classifyA2A(calleeId, open.method, open.path, text);
      const replay: ReplayPolicy =
        open.replay === 'never' || mine.replay === 'never' ? 'never' : 'idempotent';
      named = {
        replay,
        requestId:
          replay === 'idempotent'
            ? mine.requestId
            : mine.messageId
              ? mine.requestId
              : relayedRequestId(calleeId, open.requestId),
        ...(mine.rpc ? { rpc: mine.rpc } : {}),
        ...(mine.messageId ? { messageId: mine.messageId } : {}),
      };

      // The callee's runner is away: wait a little, then refuse undelivered, in the words of the run's waiting rules.
      if (!this.hub.runner(callee.runnerId)?.connected) {
        const waitMs = this.o.waitMs ?? 3_000;
        const back =
          waitMs > 0 &&
          (await this.hub
            .whenConnected(callee.runnerId, { timeoutMs: waitMs, signal: gone.signal })
            .then(
              () => true,
              () => false,
            ));
        if (gone.signal.aborted) return;
        if (!back) {
          const message = describeAway(this.hub, target);
          tap('out', 'refused', { code: 'upstream_unreachable', message });
          return stream.abort('upstream_unreachable', { dispatched: false, message });
        }
      }

      try {
        out = this.hub.openAgentStream(callee.runnerId, {
          target: { kind: 'agent', agentInstanceId: calleeId },
          runId: callee.runId as `run_${string}`,
          method: open.method,
          path: open.path,
          headers: open.headers,
          requestId: named.requestId,
          replay,
          noBody: body.length === 0,
        });
      } catch (e) {
        if (e instanceof ReplayRefusedError) {
          // The same message was relayed before; what became of it is not known here. Never a second time.
          const message = 'This message was already sent to that agent once';
          tap('out', 'refused', { code: 'duplicate_request', message });
          return stream.abort('duplicate_request', { message });
        }
        const away = isUnavailable(e);
        const code: StreamAbortCode = away ? 'upstream_unreachable' : 'internal';
        const message = away ? describeAway(this.hub, target) : 'The call could not be relayed';
        if (!away && !(e instanceof FrameRefusedError)) this.o.onError?.(e, 'relay');
        tap('out', 'refused', { code, message });
        return stream.abort(code, { dispatched: false, message });
      }
      const leg = out;
      if (replay === 'never')
        this.hub.guardsOf(callee.runnerId).opened.associate(named.requestId, callee.runId);
      // The caller gave up, or its link was reset: the answer has nowhere to go. The called agent keeps its task.
      gone.signal.addEventListener('abort', () => leg.abort('canceled'), { once: true });
      if (gone.signal.aborted) return leg.abort('canceled');

      tap('out', 'request', text === undefined ? null : parsed(text));
      if (body.length) {
        await leg.write(body);
        await leg.end();
      }
      const res = await leg.response;
      const answer = new AnswerTap(
        res.status,
        res.headers.find(([k]) => k === 'content-type')?.[1] ?? '',
        (kind, b) => tap('in', kind, b),
      );
      await toCaller(stream.respond(res.status, res.headers));
      headSent = true;
      // One piece at a time: the next is taken from the callee's link only when this one is on the caller's, so a slow
      // caller holds back the callee's runner through the credit of both links.
      for await (const chunk of res.body) {
        answer.feed(chunk);
        await toCaller(stream.write(chunk));
      }
      answer.end();
      await toCaller(stream.end());
    } catch (e) {
      if (callerFailed || gone.signal.aborted) {
        if (out)
          tap('in', 'error', {
            code: 'canceled',
            message: 'The calling agent or its runner went away',
          });
        out?.abort('canceled');
        return;
      }
      const f = failureOf(e, headSent);
      if (f.code === 'internal') this.o.onError?.(e, 'relay');
      tap('in', 'error', {
        code: f.code,
        message: f.message,
        delivered: f.dispatched === false ? 'no' : 'unknown',
      });
      out?.abort('canceled');
      stream.abort(f.code, {
        message: f.message,
        ...(f.dispatched === false ? { dispatched: false } : {}),
      });
    }
  }
}

/**
 * What the caller's stream is told when the callee's hop failed. `dispatched: false` is passed on only when that hop
 * promised it (or nothing of the request was ever written to the callee's link); everything else may have been
 * delivered, and says nothing (PROTOCOL.md 5.1).
 */
function failureOf(
  e: unknown,
  headSent: boolean,
): { code: StreamAbortCode; message: string; dispatched?: false } {
  if (e instanceof StreamAbortedError && e.byPeer)
    return {
      code: e.code,
      message: e.message,
      ...(e.dispatched === false && !headSent ? { dispatched: false as const } : {}),
    };
  if (e instanceof OutcomeUnknownError)
    return e.uncertain || headSent
      ? {
          code: 'stream_lost',
          message: "The connection to the called agent's runner was reset during the call",
        }
      : {
          code: 'upstream_unreachable',
          message: "The called agent's runner went away before the call was sent",
          dispatched: false,
        };
  return { code: headSent ? 'upstream_reset' : 'internal', message: 'The relay failed' };
}
