import type { ReplayPolicy, StreamEndpoint, WorkspaceChangesInput } from '@kramahq/runner-protocol';

/**
 * The upstream is the control plane as the runner reaches it. Over the network it is the runner link (wired in a later
 * task); in a local install it is the server in the same process. The runner core only sees this interface.
 */

/** Who is calling: the agent whose stand-in received the request, and its run. Stated by the runner, never by the agent. */
export interface Binding {
  runId: string;
  agentInstanceId: string;
}

/** One HTTP request an agent made to a stand-in, as it leaves the runner. Headers are only those that cross the link. */
export interface EndpointRequest {
  /** Unique per request. A request sent again from the spool keeps it, so the receiver can drop a duplicate. */
  requestId: string;
  endpoint: StreamEndpoint;
  binding: Binding;
  method: 'GET' | 'POST' | 'DELETE';
  /** Path on the endpoint, in origin form (`/mcp`, `/agent-events`). */
  path: string;
  /** Lower-case names, in order; a name may repeat. */
  headers: [string, string][];
  /** The whole request body (empty for none). */
  body: Uint8Array;
  /** `never`: the request does something, so it is sent once. `idempotent`: it may be sent again. */
  replay: ReplayPolicy;
}

/**
 * One A2A request an agent made to the stand-in of a peer that runs on another runner, as it leaves this one for the
 * control plane to relay (ADR-0035, "Placement is per agent").
 */
export interface AgentCallRequest {
  /** Names the request on the link. A send is named by its A2A message id, so it is opened at most once. */
  requestId: string;
  /** The agent that calls: the one whose stand-in for the peer received the request. */
  binding: Binding;
  /** The agent that is called (an instance id). Where it runs is the control plane's business. */
  agentInstanceId: string;
  method: 'GET' | 'POST';
  /** Path on the called agent's listener, in origin form. */
  path: string;
  headers: [string, string][];
  body: Uint8Array;
  replay: ReplayPolicy;
}

/**
 * A call to an agent on another runner did not go through, and this is what is known of it. `not_delivered`: nothing
 * reached the agent, so the call may be made again. `uncertain`: it may have been delivered, and it is not sent again
 * (ADR-0030): the caller reads or follows the task. `duplicate`: the same message was already sent once. `failed`: a
 * read failed; reading again is harmless.
 */
export class AgentCallError extends Error {
  override name = 'AgentCallError';
  constructor(
    readonly outcome: 'not_delivered' | 'uncertain' | 'duplicate' | 'failed',
    /** The stream abort code, or what stands for one. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The control plane's answer. Headers are only those that cross the link. */
export interface EndpointResponse {
  status: number;
  headers: [string, string][];
  /** Streamed: an MCP endpoint may answer with server-sent events. */
  body?: AsyncIterable<Uint8Array>;
}

/** Something that happened to an agent, reported to the control plane. */
export interface AgentStatusEvent {
  agentInstanceId: string;
  runId: string;
  backend: string;
  role: string;
  status: 'starting' | 'idle' | 'busy' | 'unhealthy' | 'stopped';
  /** What the runtime reported, e.g. `agent.restarted`. */
  type: string;
  /** Why, for a person (an exit code, failed health checks). */
  detail?: string;
  at: string;
}

export interface Upstream {
  /** Whether a request can be sent now. */
  readonly available: boolean;
  /** Calls `listener` whenever `available` changes. Returns a function that stops it. */
  onAvailability(listener: (available: boolean) => void): () => void;
  /**
   * Sends one request. Rejects with `UpstreamUnavailableError` when nothing of it was sent (it is then safe to send it
   * again); any other rejection means it may have arrived.
   */
  request(req: EndpointRequest, signal?: AbortSignal): Promise<EndpointResponse>;
  /** Reports an agent's status. Best effort: after a drop the control plane asks for the list of agents. */
  event(event: AgentStatusEvent): Promise<void>;
  /**
   * Sends one agent's call to an agent on another runner, for the control plane to relay. Absent: this upstream cannot
   * (a peer on another runner is then refused at spawn). Rejects with `UpstreamUnavailableError` when nothing of it was
   * sent, and with `AgentCallError` when the call was refused, lost or of unknown outcome.
   */
  call?(req: AgentCallRequest, signal?: AbortSignal): Promise<EndpointResponse>;
  /**
   * Whether the control plane takes workspace changes (the feature `workspace.changes`). `undefined`: not known yet (not
   * connected); changes wait. `false`: it does not, and they are dropped.
   */
  readonly changesSupported?: boolean | undefined;
  /** Reports what an agent turn changed, once its bodies have been sent. Rejects with `UpstreamUnavailableError` when not sent. */
  workspaceChanges?(event: WorkspaceChangesInput): Promise<void>;
}

/** The upstream cannot take a request now, and nothing of this one was sent. */
export class UpstreamUnavailableError extends Error {
  constructor(message = 'the control plane is not reachable') {
    super(message);
    this.name = 'UpstreamUnavailableError';
  }
}

/** Serves the requests of one endpoint, in the same process. */
export type EndpointHandler = (
  req: EndpointRequest,
  signal?: AbortSignal,
) => Promise<EndpointResponse>;

/**
 * An upstream in the same process: each endpoint is a function. A local install can hand its own MCP endpoint and event
 * sink to it (see `httpEndpoint`); tests use it to take the control plane away and bring it back.
 */
export class InProcessUpstream implements Upstream {
  private up = true;
  private readonly listeners = new Set<(available: boolean) => void>();
  readonly events: AgentStatusEvent[] = [];

  constructor(
    private readonly o: {
      endpoints: Partial<Record<StreamEndpoint, EndpointHandler>>;
      /** Serves calls to agents on other runners, as the control plane's relay would. Without it there is no relay. */
      agents?: (req: AgentCallRequest, signal?: AbortSignal) => Promise<EndpointResponse>;
      /** Where agent status goes. Default: kept in `events`. */
      onEvent?: (event: AgentStatusEvent) => void | Promise<void>;
      /** Where the changes of an agent turn go. Without it the upstream says it does not take them. */
      onWorkspaceChanges?: (event: WorkspaceChangesInput) => void | Promise<void>;
      /** Start unavailable. */
      unavailable?: boolean;
    },
  ) {
    if (o.unavailable) this.up = false;
    if (o.agents) {
      const agents = o.agents;
      this.call = async (req, signal) => {
        if (!this.up) throw new UpstreamUnavailableError();
        return agents(req, signal);
      };
    }
  }

  call?: (req: AgentCallRequest, signal?: AbortSignal) => Promise<EndpointResponse>;

  get available(): boolean {
    return this.up;
  }

  /** Takes the upstream away or brings it back, as a dropped and resumed connection would. */
  setAvailable(available: boolean): void {
    if (available === this.up) return;
    this.up = available;
    for (const l of [...this.listeners]) l(available);
  }

  onAvailability(listener: (available: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async request(req: EndpointRequest, signal?: AbortSignal): Promise<EndpointResponse> {
    if (!this.up) throw new UpstreamUnavailableError();
    const handler = this.o.endpoints[req.endpoint];
    if (!handler) return json(404, { error: `no ${req.endpoint} endpoint` });
    return handler(req, signal);
  }

  get changesSupported(): boolean {
    return !!this.o.onWorkspaceChanges;
  }

  async workspaceChanges(event: WorkspaceChangesInput): Promise<void> {
    if (!this.up || !this.o.onWorkspaceChanges) throw new UpstreamUnavailableError();
    await this.o.onWorkspaceChanges(event);
  }

  async event(event: AgentStatusEvent): Promise<void> {
    if (!this.up) throw new UpstreamUnavailableError();
    if (this.o.onEvent) await this.o.onEvent(event);
    else this.events.push(event);
  }
}

/**
 * Serves an endpoint by forwarding to an HTTP server, e.g. the local server's own MCP endpoint or event sink. The
 * request carries no token of the control plane; `authorize` may add one for the binding, the way the control plane
 * derives the caller's scope from the binding.
 */
export function httpEndpoint(
  baseUrl: string,
  o: { authorize?: (binding: Binding) => string | undefined; fetch?: typeof fetch } = {},
): EndpointHandler {
  const doFetch = o.fetch ?? fetch;
  return async (req, signal) => {
    const headers = new Headers();
    for (const [k, v] of req.headers) headers.append(k, v);
    const auth = o.authorize?.(req.binding);
    if (auth) headers.set('authorization', auth);
    const res = await doFetch(`${baseUrl.replace(/\/$/, '')}${req.path}`, {
      method: req.method,
      headers,
      ...(req.body.length ? { body: req.body } : {}),
      ...(signal ? { signal } : {}),
    });
    const out: [string, string][] = [];
    res.headers.forEach((v, k) => out.push([k, v]));
    return {
      status: res.status,
      headers: out,
      ...(res.body ? { body: res.body as unknown as AsyncIterable<Uint8Array> } : {}),
    };
  };
}

/** A small JSON answer. */
export function json(
  status: number,
  body: unknown,
  headers: [string, string][] = [],
): EndpointResponse {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return {
    status,
    headers: [['content-type', 'application/json'], ...headers],
    body: (async function* () {
      yield bytes;
    })(),
  };
}
