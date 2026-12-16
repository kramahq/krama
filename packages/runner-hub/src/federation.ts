import {
  BodyReader,
  ControlRequestError,
  LinkError,
  OutcomeUnknownError,
  ReplayRefusedError,
  StreamAbortedError,
  type AbortOptions,
  type AgentOpenSpec,
  type HttpResponse,
  type IncomingStream,
  type OutgoingStream,
  type SessionStatus,
} from '@kramahq/runner-link';
import type {
  ControlError,
  EndpointStreamOpen,
  RelayStreamOpen,
  ReplayPolicy,
  RunnerCapabilities,
  RunnerKind,
  StreamAbortCode,
  WorkspaceChanges,
} from '@kramahq/runner-protocol';
import {
  RelayError,
  type Membership,
  type Relay,
  type RelayPipe,
  type ReplicaBus,
} from '@kramahq/engine';
import type { RunnerInfo, RunPlacement } from './hub.js';
import type { UpdateDecision } from './updates.js';

/**
 * What a hub needs to be one of several (M13.6b). The bus and the relay are the replicas' own; `ownerOf` says which live
 * replica drives a run (it holds the run's lease), so a call an agent makes for that run is served where its binding is.
 */
export interface HubReplicas {
  bus: ReplicaBus;
  relay: Relay;
  membership: Membership;
  /** The live replica other than this one that drives the run, if any. */
  ownerOf(orgId: string, runId: string): Promise<string | undefined>;
  /** How often this replica says which runners it holds, to heal what was missed. Default 15 s; 0 turns it off. */
  announceEveryMs?: number;
}

/** A runner connected to another replica, as this one knows it. */
export interface RemoteRunner {
  replicaId: string;
  info: RunnerInfo;
  features: string[];
  unattended: boolean;
}

/** What a replica says of a runner session it holds. */
export interface PresenceEntry {
  runnerId: string;
  orgId: string;
  kind: RunnerKind;
  capabilities: RunnerCapabilities;
  sessionId: string;
  connected: boolean;
  features: string[];
  unattended: boolean;
  runId?: string;
  /** What the runner said it is and where it stands on the version policy, so `takesNoWork` is the same on every replica. */
  version: string;
  updateRequired: boolean;
  draining: boolean;
  update?: UpdateDecision;
  lastUpdate?: RunnerInfo['lastUpdate'];
}

/** What the hub lets its federation reach: only what a request from another replica may use. */
export interface FederationHost {
  localPresence(): PresenceEntry[];
  hasLocalSession(runnerId: string): boolean;
  /** The runner is held by another replica now: end the session this one still has. */
  dropLocal(runnerId: string): void;
  localRequest(
    runnerId: string,
    method: string,
    params: unknown,
    options: { deadlineMs?: number },
  ): Promise<unknown>;
  openLocalStream(runnerId: string, spec: AgentOpenSpec): OutgoingStream;
  serveForwarded(
    who: { runnerId: string; orgId: string; kind: RunnerKind },
    stream: IncomingStream & { open: EndpointStreamOpen | RelayStreamOpen },
  ): Promise<void>;
  answerLease(
    runnerId: string,
    orgId: string,
    runId: string,
  ): { state: 'held'; ttlMs: number } | { state: 'released' };
  /** Applies what another replica reported. None of these tells the others again. */
  remoteUp(e: RemoteRunner, status: SessionStatus | 'known'): void;
  remoteDown(e: RemoteRunner): void;
  remoteGone(e: RemoteRunner): void;
  remoteEvent(name: string, value: unknown): void;
  remoteRevoke(runnerId: string, message: string): void;
  remotePlace(runId: string, placement: RunPlacement): void;
  /** What a runner held by another replica reported of an agent this replica started: checked against this replica's records. */
  serveChanges(who: { runnerId: string; orgId: string }, changes: WorkspaceChanges): void;
  /** A policy or the rollout changed on another replica: decide again for the runners held here. */
  remoteRefresh(orgId: string | undefined): void;
}

type Frame =
  | { t: 'up'; entry: PresenceEntry; status: SessionStatus }
  | { t: 'link-down'; runnerId: string; sessionId: string }
  | { t: 'gone'; runnerId: string; sessionId: string }
  | { t: 'all'; runners: PresenceEntry[] }
  | { t: 'event'; name: string; value: unknown }
  | { t: 'revoke'; runnerId: string; message: string }
  | { t: 'place'; runId: string; placement: RunPlacement }
  | { t: 'refresh'; orgId?: string };

const TOPIC = 'hub';

/** What a relay failure says when it is the relay's own and not a code the other replica passed on. */
const LOCAL_RELAY_CODES = new Set([
  'timeout',
  'gone',
  'closed',
  'unreachable',
  'no_handler',
  'aborted',
  'stream_failed',
  'canceled',
]);

/** A failure of a link, in a form that crosses to another replica and comes back as the same error. */
interface WireError {
  name: 'StreamAbortedError' | 'OutcomeUnknownError' | 'ReplayRefusedError' | 'LinkError' | 'Error';
  message: string;
  code?: string;
  dispatched?: boolean;
  reason?: string;
  uncertain?: boolean;
  requestId?: string;
}

const toWire = (e: unknown): WireError => {
  if (e instanceof StreamAbortedError)
    return {
      name: 'StreamAbortedError',
      message: e.message,
      code: e.code,
      ...(e.dispatched !== undefined ? { dispatched: e.dispatched } : {}),
    };
  if (e instanceof OutcomeUnknownError)
    return {
      name: 'OutcomeUnknownError',
      message: e.message,
      reason: e.reason,
      uncertain: e.uncertain,
    };
  if (e instanceof ReplayRefusedError)
    return { name: 'ReplayRefusedError', message: e.message, requestId: e.requestId };
  if (e instanceof LinkError) return { name: 'LinkError', message: e.message };
  return { name: 'Error', message: e instanceof Error ? e.message : String(e) };
};

const fromWire = (w: WireError): Error => {
  switch (w.name) {
    case 'StreamAbortedError':
      return new StreamAbortedError(
        (w.code ?? 'internal') as StreamAbortCode,
        w.dispatched,
        true,
        w.message,
      );
    case 'OutcomeUnknownError':
      return new OutcomeUnknownError(
        w.message,
        (w.reason ?? 'closed') as 'reset' | 'closed' | 'deadline',
        w.uncertain ?? true,
      );
    case 'ReplayRefusedError':
      return new ReplayRefusedError(w.requestId ?? '');
    case 'LinkError':
      return new LinkError(w.message);
    default:
      return new Error(w.message);
  }
};

const bytes = (data: string | Uint8Array): Uint8Array =>
  typeof data === 'string' ? new TextEncoder().encode(data) : data;

/** A relay failure on a stream, as the link would have reported it. */
const asLinkFailure = (e: unknown): Error =>
  e instanceof RelayError
    ? new OutcomeUnknownError(
        `Replica relay failed: ${e.message}`,
        e.code === 'timeout' ? 'deadline' : 'closed',
        true,
      )
    : e instanceof Error
      ? e
      : new Error(String(e));

/**
 * A stream to an agent whose runner another replica holds: the same `OutgoingStream` the hub gives for a local one, carried
 * over a relay pipe. The response head, and then the body, arrive from the replica that holds the socket.
 */
class RemoteOutgoingStream implements OutgoingStream {
  readonly id = 0;
  readonly response: Promise<HttpResponse>;
  readonly done: Promise<void>;
  private readonly body = new BodyReader(() => undefined);

  constructor(
    private readonly pipe: RelayPipe,
    readonly requestId: string,
    readonly replay: ReplayPolicy,
  ) {
    this.response = pipe.head.then(
      (head) => {
        const h = head as { status?: number; headers?: [string, string][]; error?: WireError };
        if (h.error) throw fromWire(h.error);
        void this.pump();
        return { status: h.status ?? 502, headers: h.headers ?? [], body: this.body };
      },
      (e) => {
        throw asLinkFailure(e);
      },
    );
    this.response.catch(() => undefined);
    this.done = pipe.done.catch((e) => {
      throw asLinkFailure(e);
    });
    this.done.catch(() => undefined);
  }

  private async pump(): Promise<void> {
    try {
      for await (const chunk of this.pipe.incoming) this.body.push(chunk);
      this.body.end();
    } catch (e) {
      this.body.fail(asLinkFailure(e));
    }
  }

  write(data: string | Uint8Array): Promise<void> {
    return this.pipe.write(bytes(data)).catch((e) => {
      throw asLinkFailure(e);
    });
  }
  end(): Promise<void> {
    return this.pipe.end().catch((e) => {
      throw asLinkFailure(e);
    });
  }
  abort(code: StreamAbortCode): void {
    this.pipe.abort(code, `aborted: ${code}`);
  }
}

/**
 * The part of a hub that knows other replicas exist (M13.6b): which runners they hold, how a request or an A2A stream
 * reaches a runner held elsewhere, how an agent's call reaches the replica that drives its run, and how events, revocation
 * and placements reach every replica. Nothing here is used by a hub without `replicas`.
 */
export class HubFederation {
  private readonly remote = new Map<string, RemoteRunner>();
  private readonly off: (() => void)[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly r: HubReplicas,
    private readonly host: FederationHost,
    private readonly onError: (e: unknown, where: string) => void = () => undefined,
  ) {
    this.off.push(
      r.bus.subscribe(TOPIC, (m, from) => this.receive(m as Frame, from)),
      r.membership.onChange((c) => {
        if (c.type === 'join') this.announce(c.replicaId);
        else this.forgetReplica(c.replicaId);
      }),
      // Notifications were missed: say what we hold, and ask the others to say what they hold.
      r.bus.onResync(() => this.announce()),
    );
    r.relay.handle('hub.request', (p) => this.serveRequest(p as RequestParams));
    r.relay.handle('hub.lease', (p) => {
      const q = p as { runnerId: string; orgId: string; runId: string };
      return host.answerLease(q.runnerId, q.orgId, q.runId);
    });
    r.relay.handle('hub.changes', (p) => {
      const q = p as { who: { runnerId: string; orgId: string }; changes: WorkspaceChanges };
      host.serveChanges(q.who, q.changes);
      return null;
    });
    r.relay.handlePipe('hub.stream.agent', (p, pipe) =>
      this.serveAgentStream(p as AgentStreamParams, pipe),
    );
    r.relay.handlePipe('hub.stream.endpoint', (p, pipe) =>
      this.serveEndpointStream(p as EndpointStreamParams, pipe),
    );
    const every = r.announceEveryMs ?? 15_000;
    if (every > 0) {
      this.timer = setInterval(() => this.announce(), every);
      this.timer.unref();
    }
    // Others that were here before this replica learn of its runners when it says hello; it learns of theirs from them.
    for (const id of r.membership.liveIds()) if (id !== r.bus.replicaId) this.announce(id);
  }

  get replicaId(): string {
    return this.r.bus.replicaId;
  }

  close(): void {
    clearInterval(this.timer);
    for (const off of this.off.splice(0)) off();
  }

  // ---- what this replica knows of the others' runners ------------------------------

  remoteRunner(runnerId: string): RemoteRunner | undefined {
    return this.remote.get(runnerId);
  }

  remoteRunners(): RemoteRunner[] {
    return [...this.remote.values()];
  }

  // ---- telling the others ----------------------------------------------------------

  private send(frame: Frame, to?: string): void {
    this.r.bus.publish(TOPIC, frame, to).catch((e: unknown) => this.onError(e, 'hub-bus'));
  }

  /** Says what this replica holds: to one replica, or to all. */
  announce(to?: string): void {
    this.send({ t: 'all', runners: this.host.localPresence() }, to);
  }

  up(entry: PresenceEntry, status: SessionStatus): void {
    this.send({ t: 'up', entry, status });
  }
  linkDown(runnerId: string, sessionId: string): void {
    this.send({ t: 'link-down', runnerId, sessionId });
  }
  gone(runnerId: string, sessionId: string): void {
    this.send({ t: 'gone', runnerId, sessionId });
  }
  event(name: string, value: unknown): void {
    this.send({ t: 'event', name, value });
  }
  revoke(runnerId: string, message: string): void {
    this.remote.delete(runnerId);
    this.send({ t: 'revoke', runnerId, message });
  }
  place(runId: string, placement: RunPlacement): void {
    this.send({ t: 'place', runId, placement });
  }
  refresh(orgId: string | undefined): void {
    this.send({ t: 'refresh', ...(orgId ? { orgId } : {}) });
  }

  // ---- hearing the others ----------------------------------------------------------

  private receive(f: Frame, from: string): void {
    try {
      switch (f.t) {
        case 'up':
          return this.take(from, f.entry, f.status);
        case 'all': {
          const held = new Set(f.runners.map((e) => e.runnerId));
          for (const e of f.runners) this.take(from, e, 'known');
          for (const [id, r] of [...this.remote])
            if (r.replicaId === from && !held.has(id)) this.drop(r);
          return;
        }
        case 'link-down': {
          const r = this.remote.get(f.runnerId);
          if (r && r.replicaId === from && r.info.sessionId === f.sessionId) {
            r.info = { ...r.info, connected: false };
            this.host.remoteDown(r);
          }
          return;
        }
        case 'gone': {
          const r = this.remote.get(f.runnerId);
          if (r && r.replicaId === from && r.info.sessionId === f.sessionId) this.drop(r);
          return;
        }
        case 'event':
          return this.host.remoteEvent(f.name, f.value);
        case 'revoke':
          this.remote.delete(f.runnerId);
          return this.host.remoteRevoke(f.runnerId, f.message);
        case 'place':
          return this.host.remotePlace(f.runId, f.placement);
        case 'refresh':
          return this.host.remoteRefresh(f.orgId);
      }
    } catch (e) {
      this.onError(e, 'hub-bus');
    }
  }

  private take(from: string, e: PresenceEntry, status: SessionStatus | 'known'): void {
    // The runner connected here too and is now (or still) held by `from`: the newer connection wins, the old one goes.
    if (this.host.hasLocalSession(e.runnerId) && status !== 'known')
      this.host.dropLocal(e.runnerId);
    else if (this.host.hasLocalSession(e.runnerId)) return; // an old claim of the runner's session we hold: ours stands
    const before = this.remote.get(e.runnerId);
    const info: RunnerInfo = {
      runnerId: e.runnerId,
      orgId: e.orgId,
      kind: e.kind,
      capabilities: e.capabilities,
      connected: e.connected,
      sessionId: e.sessionId,
      version: e.version,
      updateRequired: e.updateRequired,
      draining: e.draining,
      ...(e.update ? { update: e.update } : {}),
      ...(e.lastUpdate ? { lastUpdate: e.lastUpdate } : {}),
      ...(e.runId ? { runId: e.runId } : {}),
    };
    const entry: RemoteRunner = {
      replicaId: from,
      info,
      features: e.features,
      unattended: e.unattended,
    };
    this.remote.set(e.runnerId, entry);
    const changed = !before || before.replicaId !== from || before.info.sessionId !== e.sessionId;
    if (changed) this.host.remoteUp(entry, status);
    else if (before.info.connected !== e.connected) {
      if (e.connected) this.host.remoteUp(entry, 'resumed');
      else this.host.remoteDown(entry);
    }
  }

  private drop(r: RemoteRunner): void {
    this.remote.delete(r.info.runnerId);
    if (r.info.connected) this.host.remoteDown(r);
    this.host.remoteGone(r);
  }

  private forgetReplica(replicaId: string): void {
    this.r.relay.peerGone(replicaId);
    for (const r of [...this.remote.values()]) if (r.replicaId === replicaId) this.drop(r);
  }

  // ---- control requests to a runner held elsewhere ---------------------------------------

  async request(
    runnerId: string,
    method: string,
    params: unknown,
    options: { deadlineMs?: number },
  ): Promise<unknown> {
    const r = this.remote.get(runnerId);
    if (!r) throw new RelayError('unreachable', `Runner ${runnerId} is not held by any replica`);
    const deadline = (options.deadlineMs ?? 30_000) + 5_000;
    const ret = (await this.r.relay.call(
      r.replicaId,
      'hub.request',
      {
        runnerId,
        method,
        params,
        ...(options.deadlineMs ? { deadlineMs: options.deadlineMs } : {}),
      },
      { deadlineMs: deadline },
    )) as RequestAnswer;
    if (ret.ok) return ret.result;
    if (ret.control) throw new ControlRequestError(ret.control.method, ret.control.error);
    if (ret.unavailable) throw new RelayError('unreachable', ret.unavailable);
    throw fromWire(ret.error ?? { name: 'Error', message: 'The request failed' });
  }

  private async serveRequest(p: RequestParams): Promise<RequestAnswer> {
    try {
      return {
        ok: true,
        result: await this.host.localRequest(p.runnerId, p.method, p.params, {
          ...(p.deadlineMs ? { deadlineMs: p.deadlineMs } : {}),
        }),
      };
    } catch (e) {
      if (e instanceof ControlRequestError)
        return { ok: false, control: { method: e.method, error: e.error } };
      if (e instanceof Error && e.name === 'RunnerUnavailableError')
        return { ok: false, unavailable: e.message };
      return { ok: false, error: toWire(e) };
    }
  }

  /**
   * A runner held here reported the changes of an agent turn for a run another replica drives. They go to that replica,
   * which holds the record of the agent. Returns whether they were handed on.
   */
  async forwardChanges(
    who: { runnerId: string; orgId: string },
    changes: WorkspaceChanges,
  ): Promise<boolean> {
    const owner = await this.r.ownerOf(who.orgId, changes.runId);
    if (!owner) return false;
    await this.r.relay.call(owner, 'hub.changes', { who, changes }, { deadlineMs: 15_000 });
    return true;
  }

  /** What the replica that drives a run says of a runner's lease on it. `undefined`: nobody drives the run. */
  async leaseOf(
    runnerId: string,
    orgId: string,
    runId: string,
  ): Promise<{ state: 'held'; ttlMs: number } | { state: 'released' } | undefined> {
    const owner = await this.r.ownerOf(orgId, runId);
    if (!owner) return undefined;
    try {
      return (await this.r.relay.call(
        owner,
        'hub.lease',
        { runnerId, orgId, runId },
        { deadlineMs: 10_000 },
      )) as { state: 'held'; ttlMs: number } | { state: 'released' };
    } catch (e) {
      this.onError(e, 'hub-lease');
      return undefined;
    }
  }

  // ---- A2A streams to a runner held elsewhere --------------------------------------------

  openAgentStream(runnerId: string, spec: AgentOpenSpec): OutgoingStream {
    const r = this.remote.get(runnerId);
    if (!r) throw new RelayError('unreachable', `Runner ${runnerId} is not held by any replica`);
    const pipe = this.r.relay.openPipe(r.replicaId, 'hub.stream.agent', {
      runnerId,
      spec: { ...spec, headers: [...(spec.headers ?? [])] },
    });
    return new RemoteOutgoingStream(pipe, spec.requestId, spec.replay);
  }

  private serveAgentStream(p: AgentStreamParams, pipe: RelayPipe): void {
    let stream: OutgoingStream;
    try {
      stream = this.host.openLocalStream(p.runnerId, p.spec);
    } catch (e) {
      void pipe.sendHead({ error: toWire(e) }).then(() => pipe.end());
      return;
    }
    if (!p.spec.noBody)
      void (async () => {
        try {
          for await (const chunk of pipe.incoming) await stream.write(chunk);
          await stream.end();
        } catch {
          stream.abort('canceled');
        }
      })();
    stream.response.then(
      async (res) => {
        try {
          await pipe.sendHead({ status: res.status, headers: res.headers });
          for await (const chunk of res.body) await pipe.write(chunk);
          await pipe.end();
        } catch {
          stream.abort('canceled');
          pipe.abort('stream_failed');
        }
      },
      (e: unknown) => void pipe.sendHead({ error: toWire(e) }).then(() => pipe.end()),
    );
    // The caller went away (or its replica did): the stream to the agent goes with it.
    pipe.done.catch(() => stream.abort('canceled'));
    stream.done.catch(() => undefined);
  }

  // ---- an agent's call, from a runner held here, for a run driven elsewhere ---------------

  /**
   * An agent called for a run this replica holds no record of. If another replica drives the run, the call is served
   * there, against its record of which agent it started on which runner. Returns whether it was handed on.
   */
  async forwardEndpointStream(
    who: { runnerId: string; orgId: string; kind: RunnerKind },
    stream: IncomingStream & { open: EndpointStreamOpen | RelayStreamOpen },
  ): Promise<boolean> {
    const owner = await this.r.ownerOf(who.orgId, stream.open.binding.runId);
    if (!owner) return false;
    const pipe = this.r.relay.openPipe(owner, 'hub.stream.endpoint', { who, open: stream.open });
    if (!stream.open.noBody)
      void (async () => {
        try {
          for await (const chunk of stream.body) await pipe.write(chunk);
          await pipe.end();
        } catch {
          pipe.abort('canceled');
        }
      })();
    stream.done.catch(() => pipe.abort('canceled'));
    let headed = false;
    try {
      const head = (await pipe.head) as {
        status?: number;
        headers?: [string, string][];
        error?: { code: StreamAbortCode; dispatched?: boolean; message?: string };
      };
      if (head.error) {
        stream.abort(head.error.code, {
          ...(head.error.dispatched === false ? { dispatched: false } : {}),
          ...(head.error.message ? { message: head.error.message } : {}),
        });
        return true;
      }
      await stream.respond(head.status ?? 502, head.headers ?? []);
      headed = true;
      for await (const chunk of pipe.incoming) await stream.write(chunk);
      await stream.end();
    } catch (e) {
      // A code the replica that drives the run gave (the callee's link was reset mid-answer: `stream_lost`) goes on as it is.
      // Anything else is that replica going away or the pipe breaking: said plainly, and never as "not delivered": the other replica may
      // have passed the call on before it went.
      const own = e instanceof RelayError && !LOCAL_RELAY_CODES.has(e.code);
      stream.abort(own ? (e.code as StreamAbortCode) : headed ? 'stream_lost' : 'internal', {
        message: own ? e.message : 'the replica that drives this run did not answer',
      });
    }
    return true;
  }

  private serveEndpointStream(p: EndpointStreamParams, pipe: RelayPipe): void {
    const body = new BodyReader(() => undefined);
    void (async () => {
      try {
        for await (const chunk of pipe.incoming) body.push(chunk);
        body.end();
      } catch (e) {
        body.fail(asLinkFailure(e));
      }
    })();
    if (p.open.noBody) body.end();
    const virtual = {
      id: 0,
      open: p.open,
      body,
      done: pipe.done,
      respond: (status: number, headers: Iterable<[string, string]> = []) =>
        pipe.sendHead({ status, headers: [...headers] }),
      write: (data: string | Uint8Array) => pipe.write(bytes(data)),
      end: () => pipe.end(),
      abort: (code: StreamAbortCode, o: AbortOptions = {}) => {
        void pipe
          .sendHead({
            error: {
              code,
              ...(o.dispatched === false ? { dispatched: false } : {}),
              ...(o.message ? { message: o.message } : {}),
            },
          })
          .finally(() => pipe.abort(code, o.message));
      },
    } as unknown as IncomingStream & { open: EndpointStreamOpen | RelayStreamOpen };
    this.host.serveForwarded(p.who, virtual).catch((e: unknown) => {
      this.onError(e, 'hub-forwarded');
      pipe.abort('internal');
    });
  }
}

interface RequestParams {
  runnerId: string;
  method: string;
  params: unknown;
  deadlineMs?: number;
}
type RequestAnswer =
  | { ok: true; result: unknown }
  | {
      ok: false;
      control?: { method: string; error: ControlError };
      unavailable?: string;
      error?: WireError;
    };
interface AgentStreamParams {
  runnerId: string;
  spec: AgentOpenSpec;
}
interface EndpointStreamParams {
  who: { runnerId: string; orgId: string; kind: RunnerKind };
  open: EndpointStreamOpen | RelayStreamOpen;
}
