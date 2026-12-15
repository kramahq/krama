import { createHash } from 'node:crypto';
import {
  ControlFailure,
  LinkServer,
  type IncomingStream,
  type LinkServerOptions,
  type ParamsIn,
  type ResultOut,
  type RunnerIdentity,
  type ServerSession,
  type SessionStatus,
  type Transport,
} from '@kramahq/runner-link';
import {
  SPAWN_INPUTS_FEATURE,
  authorizeEndpointStream,
  type EndpointStreamOpen,
  type LogicalEndpoint,
  type RunnerAgent as ProtocolAgent,
  type RunnerCapabilities,
  type RunnerKind,
  type ServerMethod,
} from '@kramahq/runner-protocol';
import { SecretBroker, type OrgSecretStore } from './broker.js';
import { RunReplayGuard } from './replay.js';

/** A runner the hub knows: who it is (from its credential), what it said it can do, and whether it is connected. */
export interface RunnerInfo {
  runnerId: string;
  orgId: string;
  kind: RunnerKind;
  capabilities: RunnerCapabilities;
  connected: boolean;
  /** The current session, connected or waiting to be resumed. */
  sessionId: string;
}

/**
 * The hub's own record of an agent it asked a runner to start (owner decision 2026-12-16: agents calling back are
 * trusted through the runner's authenticated connection). A stream from a runner is served only when its binding names
 * an agent recorded here for that runner, organisation and run, and the spawn granted the endpoint.
 */
export interface AgentBinding {
  agentInstanceId: string;
  runnerId: string;
  orgId: string;
  runId: string;
  endpoints: readonly LogicalEndpoint[];
  /** The bundle it was started from. */
  digest: string;
  /** Secret references its spawn named: the only ones a hosted runner may ask values for. */
  secretRefs: readonly string[];
  /**
   * What the control plane's own handlers need to know who is calling, per endpoint (today: the run-scoped token the
   * orchestrator issued). Kept here, on the server; it never crosses the link.
   */
  credentials: Partial<Record<LogicalEndpoint, string>>;
  /** Stopped on purpose: its streams are refused until it is restarted. */
  stopped?: boolean;
}

/** Which runner a run was placed on, for as long as the hub remembers it (after its agents are forgotten too). */
export interface RunPlacement {
  runnerId: string;
  orgId: string;
}

const PLACEMENT_LIMIT = 10_000;

/** A call an agent made to a stand-in, as the hub hands it to the endpoint's handler, with the binding it checked. */
export interface HubEndpointRequest {
  endpoint: LogicalEndpoint;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  headers: [string, string][];
  body: Uint8Array;
  binding: AgentBinding;
  signal: AbortSignal;
}

export interface HubEndpointResponse {
  status: number;
  headers: [string, string][];
  body?: AsyncIterable<Uint8Array> | null;
}

export type HubEndpointHandler = (req: HubEndpointRequest) => Promise<HubEndpointResponse>;

export interface RunnerHubOptions {
  /** How the link behaves (limits, heartbeat, session lifetime). Handlers and replay guards are the hub's own. */
  link?: Omit<LinkServerOptions, 'handlers' | 'replayGuards'>;
  /** The control plane's endpoints that agents reach through their stand-ins. */
  endpoints?: Partial<Record<LogicalEndpoint, HubEndpointHandler>>;
  /**
   * Answers `secret.request` for hosted runners. Without it (and without `secrets`), `secret.request` is refused.
   */
  broker?: SecretBroker;
  /** Shorthand for a broker over an organisation's store, with no masking or record. */
  secrets?: OrgSecretStore;
  /** How long a run's lease lasts without a renewal. Default 10 minutes. */
  leaseTtlMs?: number;
  /**
   * Decides whether a runner may connect, given how many other runners of its organisation are connected (the in-process
   * runner is not counted). A reason refuses it: the connection is closed with that text before any runner message is read.
   * It may answer later; what the runner sends meanwhile is held.
   */
  admit?: (
    identity: RunnerIdentity,
    connectedOthers: number,
  ) => string | undefined | Promise<string | undefined>;
  onError?: (e: unknown, where: string) => void;
}

export interface HubEvents {
  /** A runner connected: a new session, a resumed one, or a new one after a reset. */
  session: { runnerId: string; status: SessionStatus };
  /** A runner reported an agent's state. */
  'agent.status': { runnerId: string; agent: ProtocolAgent; at: string };
}

/** Thrown when a runner is needed and is not connected (nor waiting to resume). */
export class RunnerUnavailableError extends Error {
  override name = 'RunnerUnavailableError';
}

const BUNDLE_LIMIT = 4096;

/** The same transport, handing `held` (what arrived while it was being admitted) to the first listener that asks. */
function replaying(inner: Transport, held: readonly string[]): Transport {
  let replay: readonly string[] = held;
  return {
    get open() {
      return inner.open;
    },
    send: (text) => inner.send(text),
    close: (reason) => inner.close(reason),
    onClose: (l) => inner.onClose(l),
    onMessage(listener) {
      const off = inner.onMessage(listener);
      // Only the first listener (the one waiting for the runner's hello) is told what came before it.
      const first = replay;
      replay = [];
      for (const text of first) queueMicrotask(() => listener(text));
      return off;
    },
  };
}

/**
 * The control plane's end of the runner link (ADR-0035): accepts runners, keeps the registry of who is connected and
 * what each can do, holds the bundles it serves, and answers the calls agents make through their stand-ins after
 * checking them against its own record of which runner started which agent for which run.
 */
export class RunnerHub {
  readonly server: LinkServer;
  private readonly infos = new Map<string, RunnerInfo>();
  private readonly bindings = new Map<string, AgentBinding>();
  private readonly byHost = new Map<string, string>();
  private readonly placements = new Map<string, RunPlacement>();
  private readonly bundles = new Map<string, { bytes: Buffer; runners: Set<string> }>();
  private readonly guards = new Map<string, { opened: RunReplayGuard; received: RunReplayGuard }>();
  private readonly listeners = new Map<keyof HubEvents, Set<(v: never) => void>>();
  private readonly endpoints: Partial<Record<LogicalEndpoint, HubEndpointHandler>>;
  private readonly broker: SecretBroker | undefined;

  constructor(private readonly o: RunnerHubOptions = {}) {
    this.broker = o.broker ?? (o.secrets ? new SecretBroker({ store: o.secrets }) : undefined);
    this.endpoints = { ...(o.endpoints ?? {}) };
    this.server = new LinkServer({
      ...(o.link ?? {}),
      features: [...new Set([SPAWN_INPUTS_FEATURE, ...(o.link?.features ?? [])])],
      replayGuards: (runnerId) => this.guardsOf(runnerId),
      handlers: {
        request: (session, req) => this.serveRequest(session, req.method, req.params),
        event: (session, evt) => {
          if (evt.event === 'agent.status')
            this.emit('agent.status', { runnerId: session.runnerId, ...evt.data });
          else if (evt.event === 'runner.capabilities') {
            const info = this.infos.get(session.runnerId);
            if (info) info.capabilities = evt.data.capabilities;
          }
        },
        stream: (session, stream) => void this.serveStream(session, stream),
      },
    });
    this.server.on('session', ({ session, status }) => {
      this.infos.set(session.runnerId, {
        runnerId: session.runnerId,
        orgId: session.identity.orgId,
        kind: session.identity.kind,
        capabilities: session.hello.capabilities,
        connected: true,
        sessionId: session.id,
      });
      this.emit('session', { runnerId: session.runnerId, status });
    });
    this.server.on('ended', ({ session }) => {
      const info = this.infos.get(session.runnerId);
      if (info?.sessionId === session.id) info.connected = false;
    });
  }

  // ---- runners -------------------------------------------------------------

  /** Takes a connection from a runner whose identity the transport established (its credential). */
  accept(transport: Transport, identity: RunnerIdentity): void {
    const admit = this.o.admit;
    if (!admit) return this.server.accept(transport, identity);
    let verdict: ReturnType<NonNullable<RunnerHubOptions['admit']>>;
    try {
      verdict = admit(identity, this.connectedOthers(identity));
    } catch (e) {
      this.o.onError?.(e, 'admit');
      return transport.close('unavailable');
    }
    if (typeof verdict === 'string') return transport.close(verdict);
    if (verdict === undefined) return this.server.accept(transport, identity);
    // The answer takes a moment (it reads the organisation's limits): what the runner says first is kept until it is in.
    const held: string[] = [];
    const stopHolding = transport.onMessage((text) => held.push(text));
    verdict.then(
      (reason) => {
        stopHolding();
        if (reason !== undefined) return transport.close(reason);
        this.server.accept(replaying(transport, held), identity);
      },
      (e: unknown) => {
        stopHolding();
        this.o.onError?.(e, 'admit');
        transport.close('unavailable');
      },
    );
  }

  /** How many runners of the identity's organisation are connected, not counting itself or the server's own runner. */
  private connectedOthers(identity: RunnerIdentity): number {
    return this.runners({ orgId: identity.orgId, connected: true }).filter(
      (r) => r.runnerId !== identity.runnerId && r.kind !== 'inprocess',
    ).length;
  }

  /** How many runners of an organisation are connected now (the server's own in-process runner is not one of them). */
  connectedCount(orgId: string): number {
    return this.runners({ orgId, connected: true }).filter((r) => r.kind !== 'inprocess').length;
  }

  /** The runners the hub knows, connected or not. */
  runners(filter: { orgId?: string; connected?: boolean } = {}): RunnerInfo[] {
    return [...this.infos.values()]
      .map((i) => ({ ...i, connected: this.session(i.runnerId)?.connected ?? false }))
      .filter(
        (i) =>
          (!filter.orgId || i.orgId === filter.orgId) &&
          (filter.connected === undefined || i.connected === filter.connected),
      );
  }

  runner(runnerId: string): RunnerInfo | undefined {
    return this.runners().find((r) => r.runnerId === runnerId);
  }

  /** Whether the runner's live session has turned a feature on (it offered it, and this hub knows it). */
  supports(runnerId: string, feature: string): boolean {
    return this.session(runnerId)?.link.features.includes(feature) ?? false;
  }

  private session(runnerId: string): ServerSession | undefined {
    const s = this.server.session(runnerId);
    return s && !s.ended ? s : undefined;
  }

  /** The live session of a runner, connected or waiting to be resumed. Throws when there is none. */
  sessionOf(runnerId: string): ServerSession {
    const s = this.session(runnerId);
    if (!s) throw new RunnerUnavailableError(`Runner ${runnerId} is not connected`);
    return s;
  }

  /** Sends a control request to a runner and waits for the result. */
  request<M extends ServerMethod>(
    runnerId: string,
    method: M,
    params: ParamsIn<M>,
    options: { deadlineMs?: number } = {},
  ): Promise<ResultOut<M>> {
    return this.sessionOf(runnerId).request(method, params, options);
  }

  setEndpoint(endpoint: LogicalEndpoint, handler: HubEndpointHandler | undefined): void {
    if (handler) this.endpoints[endpoint] = handler;
    else delete this.endpoints[endpoint];
  }

  on<K extends keyof HubEvents>(event: K, fn: (value: HubEvents[K]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn as (v: never) => void);
    return () => set.delete(fn as (v: never) => void);
  }

  private emit<K extends keyof HubEvents>(event: K, value: HubEvents[K]): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      try {
        (fn as (v: HubEvents[K]) => void)(value);
      } catch (e) {
        this.o.onError?.(e, `hub:${event}`);
      }
    }
  }

  // ---- bindings ------------------------------------------------------------

  /** Records that this hub asked a runner to start an agent. Done before the spawn is sent: the agent may call at once. */
  bind(binding: AgentBinding): void {
    this.bindings.set(binding.agentInstanceId, { ...binding });
    this.byHost.set(binding.agentInstanceId.toLowerCase(), binding.agentInstanceId);
    this.place(binding.runId, { runnerId: binding.runnerId, orgId: binding.orgId });
  }

  /**
   * Remembers where a run is, so its workspaces can be browsed after its agents are gone. Kept (oldest forgotten first)
   * when the agents' own records are swept.
   */
  place(runId: string, placement: RunPlacement): void {
    this.placements.delete(runId);
    this.placements.set(runId, placement);
    if (this.placements.size > PLACEMENT_LIMIT)
      this.placements.delete(this.placements.keys().next().value!);
  }

  placementOf(runId: string): RunPlacement | undefined {
    return this.placements.get(runId);
  }

  /** The agents of a run the hub has a record of. */
  bindingsOfRun(runId: string): AgentBinding[] {
    return [...this.bindings.values()].filter((b) => b.runId === runId);
  }

  binding(agentInstanceId: string): AgentBinding | undefined {
    return this.bindings.get(agentInstanceId);
  }

  /** Marks a binding stopped (its streams are refused) or live again. */
  setStopped(agentInstanceId: string, stopped: boolean): void {
    const b = this.bindings.get(agentInstanceId);
    if (b) b.stopped = stopped;
  }

  /** Forgets an agent: nothing in its name is served any more. */
  unbind(agentInstanceId: string): void {
    this.bindings.delete(agentInstanceId);
    this.byHost.delete(agentInstanceId.toLowerCase());
  }

  /** The agent instance a hub address (`agentAddress`) names, if the hub knows it. */
  agentOfHost(host: string): AgentBinding | undefined {
    const id = this.byHost.get(host.split('.')[0]!.toLowerCase());
    return id ? this.bindings.get(id) : undefined;
  }

  /** A run is over: its agents' bindings and its replay records go. */
  forgetRun(runId: string): void {
    for (const [id, b] of [...this.bindings]) if (b.runId === runId) this.unbind(id);
    this.forgetReplay(runId);
  }

  /** Forgets what the replay guards hold for a run. */
  forgetReplay(runId: string): void {
    for (const g of this.guards.values()) {
      g.opened.forgetRun(runId);
      g.received.forgetRun(runId);
    }
  }

  guardsOf(runnerId: string): { opened: RunReplayGuard; received: RunReplayGuard } {
    let g = this.guards.get(runnerId);
    if (!g)
      this.guards.set(
        runnerId,
        (g = { opened: new RunReplayGuard(), received: new RunReplayGuard() }),
      );
    return g;
  }

  // ---- bundles -------------------------------------------------------------

  /** Keeps a bundle to serve to `runnerId`, and returns its digest (the sha256 of these bytes). */
  putBundle(bytes: Uint8Array, runnerId: string): `sha256:${string}` {
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const;
    let b = this.bundles.get(digest);
    if (!b) {
      if (this.bundles.size >= BUNDLE_LIMIT) this.bundles.delete(this.bundles.keys().next().value!);
      this.bundles.set(digest, (b = { bytes: Buffer.from(bytes), runners: new Set() }));
    }
    b.runners.add(runnerId);
    return digest;
  }

  // ---- what runners ask ------------------------------------------------------

  private async serveRequest(
    session: ServerSession,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    switch (method) {
      case 'bundle.fetch': {
        const p = params as { digest: string; offset: number; maxBytes: number };
        const b = this.bundles.get(p.digest);
        if (!b || !b.runners.has(session.runnerId))
          throw new ControlFailure({
            code: 'bundle_unavailable',
            message: 'No such bundle for this runner',
            retryable: false,
          });
        const data = b.bytes.subarray(p.offset, p.offset + p.maxBytes);
        return {
          digest: p.digest,
          mediaType: 'application/json',
          sizeBytes: b.bytes.length,
          offset: p.offset,
          data: data.toString('base64'),
          eof: p.offset + data.length >= b.bytes.length,
        };
      }
      case 'secret.request': {
        const p = params as { runId: string; agentInstanceId: string; refs: string[] };
        if (!this.broker)
          throw new ControlFailure({
            code: 'secret_values_forbidden',
            message: 'This runner resolves secret references itself',
            retryable: false,
          });
        return await this.broker.answer(
          {
            runnerId: session.runnerId,
            orgId: session.identity.orgId,
            kind: session.identity.kind,
          },
          p,
          this.bindings.get(p.agentInstanceId),
        );
      }
      case 'lease.renew': {
        const p = params as { runIds: string[] };
        const held = new Set(
          [...this.bindings.values()]
            .filter((b) => b.runnerId === session.runnerId)
            .map((b) => b.runId),
        );
        return {
          leases: p.runIds.map((runId) =>
            held.has(runId)
              ? { runId, state: 'held', ttlMs: this.leaseTtlMs }
              : { runId, state: 'released' },
          ),
        };
      }
      default:
        throw new ControlFailure({ code: 'method_not_found', message: method, retryable: false });
    }
  }

  get leaseTtlMs(): number {
    return this.o.leaseTtlMs ?? 10 * 60_000;
  }

  /** An agent's call through its stand-in: checked against the hub's own record, then handed to the endpoint. */
  private async serveStream(
    session: ServerSession,
    stream: IncomingStream & { open: EndpointStreamOpen },
  ): Promise<void> {
    const open = stream.open;
    const b = this.bindings.get(open.binding.agentInstanceId);
    const mine =
      b && !b.stopped && b.runnerId === session.runnerId && b.orgId === session.identity.orgId
        ? new Map([[b.agentInstanceId, { runId: b.runId, endpoints: b.endpoints }]])
        : new Map<string, { runId: string; endpoints: readonly LogicalEndpoint[] }>();
    const decision = authorizeEndpointStream(open, mine);
    const guard = this.guardsOf(session.runnerId).received;
    if (!decision.allowed) {
      if (open.replay === 'never') guard.release(open.requestId);
      return stream.abort(decision.code, {
        dispatched: false,
        message: 'The calling agent was not started by this runner for this run',
      });
    }
    const handler = this.endpoints[open.target.endpoint];
    if (!handler) {
      if (open.replay === 'never') guard.release(open.requestId);
      return stream.abort('endpoint_unknown', { dispatched: false });
    }
    if (open.replay === 'never') guard.associate(open.requestId, b!.runId);
    const ctl = new AbortController();
    stream.done.catch(() => ctl.abort());
    let dispatched = false;
    try {
      const body = open.noBody ? new Uint8Array() : await stream.body.bytes();
      dispatched = true;
      const res = await handler({
        endpoint: open.target.endpoint,
        method: open.method,
        path: open.path,
        headers: open.headers,
        body,
        binding: { ...b! },
        signal: ctl.signal,
      });
      await stream.respond(res.status, res.headers);
      if (res.body) for await (const chunk of res.body) await stream.write(chunk);
      await stream.end();
    } catch (e) {
      if (ctl.signal.aborted) return;
      this.o.onError?.(e, `endpoint:${open.target.endpoint}`);
      stream.abort('internal', {
        ...(dispatched ? {} : { dispatched: false }),
        message: 'the control plane could not serve the call',
      });
    }
  }

  /** Closes every runner connection (they may come back) and ends their sessions. */
  close(): void {
    this.server.close();
  }
}
