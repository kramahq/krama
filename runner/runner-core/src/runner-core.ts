import { randomUUID } from 'node:crypto';
import {
  ProcessAgentRuntime,
  type RuntimeAgent,
  type RuntimeAgentFilter,
  type RuntimeEvent,
  type RuntimeOptions,
  type RuntimeSpawnSpec,
} from '@kramahq/agent-runtime';
import { join } from 'node:path';
import { classifyA2A } from '@kramahq/runner-link';
import {
  authorizeAgentStream,
  primitives,
  type LogicalEndpoint,
  type SpawnInput,
  type StreamDecision,
} from '@kramahq/runner-protocol';
import { RunnerError } from './errors.js';
import { stageInputs } from './inputs.js';
import { PolicyGate, type LocalPolicy } from './policy.js';
import { publishAsIs, type Publish } from './publish.js';
import { Spool, type SpoolOptions, type SpoolStats } from './spool.js';
import { checkStandIns, resolveStandIns } from './stand-in-refs.js';
import {
  ChangeCapture,
  ChangeUploader,
  TurnTracker,
  type ChangeCaptureOptions,
  type ChangeLimits,
  type ObservedState,
  type TurnHandle,
  type TurnStart,
} from './changes/index.js';
import { workspaceIdOf } from './workspaces.js';
import { StandIn, type StandInRequest } from './stand-in.js';
import { PeerStandIn, type PeerRequest } from './peer-stand-in.js';
import {
  UpstreamUnavailableError,
  json,
  type Binding,
  type EndpointRequest,
  type EndpointResponse,
  type Upstream,
} from './upstream.js';

export interface RunnerCoreOptions {
  /** How the agent runtime is set up. The runner core gives it its own event sink. */
  runtime: Omit<RuntimeOptions, 'events'>;
  upstream: Upstream;
  /** The function every outgoing frame passes through. Default: sends frames as they are. */
  publish?: Publish;
  /** What this machine allows. Default: everything. */
  policy?: LocalPolicy | (() => LocalPolicy);
  /** How long an agent's event call waits for delivery while the control plane is reachable. Default 5 s. */
  eventWaitMs?: number;
  /** Bounds of the event spool. */
  spool?: SpoolOptions;
  /**
   * What the runner uploads of the changes an agent turn makes in its workspace (ADR-0013). On by default; the size limit
   * and the machine's own policy are set here (see `ChangeUploadPolicy`). `{ enabled: false }` turns it off.
   */
  changes?: ChangeCaptureOptions;
  /** How long a call to the MCP or artifacts endpoint waits for an unreachable control plane. Default 60 s. */
  upstreamWaitMs?: number;
  /** Largest request body a stand-in takes. Default 4 MiB. */
  maxRequestBytes?: number;
  /** First and longest wait before a spooled event is sent again after a failure. Default 500 ms and 30 s. */
  retry?: { initialMs: number; maxMs: number };
  onError?: (e: unknown, where: string) => void;
}

/** One agent to start for a run. */
export interface RunnerSpawn {
  runId: string;
  /** What the agent runtime starts. Addresses the caller cannot know are written as stand-in references. */
  spec: RuntimeSpawnSpec;
  /** The control-plane endpoints this agent may call. The runner serves a stand-in for each, and for nothing else. */
  endpoints?: readonly LogicalEndpoint[];
  /** Agents of the same run that this agent may call (by instance id). */
  peers?: readonly string[];
  /**
   * The peers that run on another runner. Each gets a loopback stand-in here that forwards the agent's calls to the
   * control plane, which relays them; the others are on this runner and are reached directly. Needs an upstream that
   * can relay (`Upstream.call`).
   */
  relayPeers?: readonly string[];
  /**
   * Files the run was given (ADR-0034), to fetch through the control plane's `artifacts` endpoint and place under
   * `inputs/` in the run's shared workspace before the agent starts. Needs a shared workspace and the `artifacts` grant.
   */
  inputs?: readonly SpawnInput[];
}

/** An agent this runner started, and for which run. */
export interface RunnerAgent extends RuntimeAgent {
  runId: string;
  /** The loopback origin of its stand-in, when it was granted endpoints. */
  standIn?: string;
}

export interface RunnerCoreStats {
  spool: SpoolStats;
  /** Spooled events the control plane took. */
  delivered: number;
  /** Spooled events the control plane refused (4xx): they are not sent again. */
  rejected: number;
}

interface Placed {
  runId: string;
  endpoints: readonly LogicalEndpoint[];
  standIn?: StandIn;
  /** The stand-ins of its peers on other runners. */
  peerStandIns?: PeerStandIn[];
}

const closeStandIns = (p: Placed | undefined): Promise<unknown> =>
  Promise.allSettled([p?.standIn?.close(), ...(p?.peerStandIns ?? []).map((s) => s.close())]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The runner core (ADR-0035): runs agents for runs through the agent runtime and stands between them and the control
 * plane. Each agent that may call the control plane gets a loopback stand-in that its configuration names; what it sends
 * there is forwarded upstream with the runner's own statement of who is calling. Events wait in a bounded spool while
 * the control plane is unreachable, and MCP and artifact calls wait for it up to a limit. Everything that leaves passes
 * through one `publish` function. The same core serves every placement: the network link is one `Upstream`, the server
 * in the same process another.
 */
export class RunnerCore {
  readonly runtime: ProcessAgentRuntime;
  private readonly upstream: Upstream;
  private readonly publish: Publish;
  private readonly gate: PolicyGate;
  private readonly spool: Spool<EndpointRequest>;
  private readonly placed = new Map<string, Placed>();
  private readonly stopAvailability: () => void;
  private pumping = false;
  private readonly capture: ChangeCapture | undefined;
  private readonly uploader: ChangeUploader | undefined;
  private readonly turns: TurnTracker | undefined;
  /** Agents waiting for their event to reach the control plane, by request. */
  private readonly landed = new Map<EndpointRequest, () => void>();
  private retryTimer: NodeJS.Timeout | undefined;
  private retryMs = 0;
  private delivered = 0;
  private rejected = 0;
  private closed = false;

  constructor(private readonly o: RunnerCoreOptions) {
    this.upstream = o.upstream;
    this.publish = o.publish ?? publishAsIs;
    this.gate = new PolicyGate(o.policy);
    this.spool = new Spool((r) => r.body.length + r.path.length + 256, o.spool);
    this.runtime = new ProcessAgentRuntime({
      ...o.runtime,
      events: { append: (e) => this.onRuntimeEvent(e) },
    });
    this.stopAvailability = this.upstream.onAvailability((up) => {
      if (up) void this.pump();
    });
    if (o.changes?.enabled !== false) {
      this.capture = new ChangeCapture(o.changes);
      const limits = this.capture.limits;
      this.uploader = new ChangeUploader({
        upstream: this.upstream,
        publish: this.publish,
        maxBytes: limits.spoolBytes,
        maxEntries: limits.spoolEntries,
        ...(o.retry ? { retry: o.retry } : {}),
        ...(o.onError ? { onError: o.onError } : {}),
      });
      this.turns = new TurnTracker({
        capture: this.capture,
        uploader: this.uploader,
        wanted: () => this.upstream.changesSupported !== false,
        ...(o.changes?.beginWaitMs ? { beginWaitMs: o.changes.beginWaitMs } : {}),
        ...(o.onError ? { onError: o.onError } : {}),
      });
    }
  }

  /** What this runner uploads of workspace changes, or `undefined` when it uploads none. For the upload notice. */
  get changeLimits(): ChangeLimits | undefined {
    return this.capture?.limits;
  }

  /** Turns whose changes are being worked out or sent (tests wait on it). */
  async flushChanges(): Promise<void> {
    await this.turns?.flush();
  }

  /**
   * A message is going to an agent: its workspace is looked at before it starts, so that the changes of its turn can be
   * told afterwards. The handle reads the agent's answer; `undefined` when changes are not recorded for this agent.
   */
  async beginTurn(
    runId: string,
    agentInstanceId: string,
    start: TurnStart,
  ): Promise<TurnHandle | undefined> {
    const turns = this.turns;
    const path = this.runtime.get(agentInstanceId)?.workspace?.path;
    const placed = this.placed.get(agentInstanceId);
    if (!turns || !path || placed?.runId !== runId) return undefined;
    const workspaceId = workspaceIdOf(this.runtime.workspaceRoot, path);
    if (!workspaceId) return undefined;
    return turns.begin({ runId, agentInstanceId, dir: path, workspaceId }, start);
  }

  /** A task state in an answer that is not to a message (asking for the task again). */
  observeTask(agentInstanceId: string, s: ObservedState): void {
    this.turns?.observeAny(agentInstanceId, s);
  }

  /** Reaps agents a crashed previous runner left behind and starts supervision. */
  start(): Promise<{ reaped: string[] }> {
    return this.runtime.start();
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.stopAvailability();
    const turnsDone = this.turns?.drain();
    if (turnsDone) await turnsDone;
    this.uploader?.close();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    await this.runtime.shutdown();
    await Promise.allSettled([...this.placed.values()].map((p) => closeStandIns(p)));
    this.placed.clear();
  }

  // ---- agents --------------------------------------------------------------

  /**
   * Starts an agent for a run. The local policy is checked first; stand-in references in the spec must name only the
   * endpoints and peers the request grants, and are replaced with this runner's loopback addresses.
   */
  async spawn(req: RunnerSpawn): Promise<RunnerAgent> {
    const def = req.spec.definition;
    this.gate.checkBackend(def.backend.wrapper);
    this.gate.checkPath(this.runtime.workspaceRoot, 'agent workspaces');
    if (req.spec.baseConfig && 'dir' in req.spec.baseConfig)
      this.gate.checkPath(req.spec.baseConfig.dir, 'an agent directory');

    const endpoints = [...new Set(req.endpoints ?? [])];
    const peers = [...new Set(req.peers ?? [])];
    checkStandIns(req.spec, { endpoints, agents: peers });
    const relayed = peers.filter((p) => req.relayPeers?.includes(p));
    if (relayed.length && !this.upstream.call)
      throw new RunnerError(
        'unavailable',
        `Agent ${relayed[0]} runs on another runner, and this runner cannot relay calls to it.`,
      );
    const agentAddresses: Record<string, string> = {};
    for (const peer of peers) {
      if (relayed.includes(peer)) continue;
      const where = this.placed.get(peer);
      const ref = this.runtime.ref(peer);
      if (where?.runId === req.runId && ref) agentAddresses[peer] = ref.url;
    }

    const id = req.spec.instanceId ?? this.o.runtime.ids.next('agt');
    if (this.placed.has(id) && this.runtime.ref(id))
      throw new RunnerError('conflict', `Agent ${id} is already running.`);
    const binding: Binding = { runId: req.runId, agentInstanceId: id };
    if (req.inputs?.length) {
      if (req.spec.workspace.mode !== 'shared')
        throw new RunnerError('invalid_params', 'Inputs go in a shared workspace.');
      await this.stageInputs(binding, {
        workspaceKey: req.spec.workspace.key,
        inputs: req.inputs,
        endpoints,
      });
    }
    const standIn = endpoints.length
      ? new StandIn({
          endpoints,
          handle: (r, signal) => this.forward(binding, r, signal),
          ...(this.o.maxRequestBytes ? { maxBodyBytes: this.o.maxRequestBytes } : {}),
          onError: (e) => this.o.onError?.(e, 'stand-in'),
        })
      : undefined;
    // A peer on another runner has a loopback address here all the same: a stand-in that sends the call to be relayed.
    const peerStandIns = relayed.map(
      (callee) =>
        new PeerStandIn({
          callee,
          handle: (r, signal) => this.forwardToPeer(binding, callee, r, signal),
          ...(this.o.maxRequestBytes ? { maxBodyBytes: this.o.maxRequestBytes } : {}),
          onError: (e) => this.o.onError?.(e, 'peer stand-in'),
        }),
    );
    const prior = this.placed.get(id);
    try {
      const origin = standIn ? await standIn.listen() : undefined;
      for (const s of peerStandIns) agentAddresses[s.callee] = await s.listen();
      const spec = resolveStandIns(req.spec, {
        endpoints: Object.fromEntries(endpoints.map((e) => [e, origin!])),
        agents: agentAddresses,
      });
      // Placed before the runtime starts it, so its first status event already knows its run.
      this.placed.set(id, {
        runId: req.runId,
        endpoints,
        ...(standIn ? { standIn } : {}),
        ...(peerStandIns.length ? { peerStandIns } : {}),
      });
      const agent = await this.runtime.spawn({ ...spec, instanceId: id });
      await closeStandIns(prior);
      return { ...agent, runId: req.runId, ...(origin ? { standIn: origin } : {}) };
    } catch (e) {
      await closeStandIns({
        runId: req.runId,
        endpoints,
        ...(standIn ? { standIn } : {}),
        peerStandIns,
      });
      if (prior) this.placed.set(id, prior);
      else this.placed.delete(id);
      throw e;
    }
  }

  /**
   * Fetches the files a run was given through the control plane's `artifacts` endpoint, as the agent `binding` names, into
   * `inputs/` of the run's shared workspace (`workspaceKey` is the spawn's). Repeating it only fetches what is missing.
   */
  async stageInputs(
    binding: Binding,
    o: {
      workspaceKey: string;
      inputs: readonly SpawnInput[];
      /** What the spawn grants; `artifacts` is needed. */
      endpoints: readonly LogicalEndpoint[];
    },
  ): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(o.workspaceKey) || o.workspaceKey.includes('..'))
      throw new RunnerError('invalid_params', 'The workspace key is not valid.');
    if (!o.endpoints.includes('artifacts'))
      throw new RunnerError(
        'forbidden',
        'The spawn has inputs but does not grant the artifacts endpoint.',
      );
    await stageInputs({
      dir: join(this.runtime.workspaceRoot, 'runs', o.workspaceKey, 'shared'),
      files: o.inputs,
      fetch: async (artifactId, signal) => {
        const res = await this.forward(
          binding,
          {
            endpoint: 'artifacts',
            method: 'GET',
            path: `${primitives.API_BASE_PATH}/artifacts/${artifactId}/content`,
            headers: [],
            body: new Uint8Array(),
          },
          signal ?? new AbortController().signal,
        );
        if (res.status === 200 && res.body) return res.body;
        if (res.body) for await (const _ of res.body) void _;
        throw new RunnerError(
          res.status === 404 ? 'not_found' : res.status === 503 ? 'unavailable' : 'internal',
          `The control plane answered ${res.status} for an attached file.`,
        );
      },
    });
  }

  /** Stops one agent and its stand-in. Not an error when it is already stopped. */
  async stop(id: string): Promise<void> {
    const ended = this.turns?.agentStopped(id);
    if (ended) await ended;
    await this.runtime.stop(id);
    await closeStandIns(this.placed.get(id));
    this.placed.delete(id);
  }

  /** The loopback origins of an agent's stand-ins for its peers on other runners, by peer. */
  peerStandIns(id: string): Record<string, string> {
    return Object.fromEntries(
      (this.placed.get(id)?.peerStandIns ?? []).map((s) => [s.callee, s.origin]),
    );
  }

  /** Stops and starts an agent from what it was spawned with. Its stand-in stays where it was. */
  async restart(id: string): Promise<RunnerAgent> {
    const p = this.placed.get(id);
    if (!p) throw new RunnerError('not_found', `Agent not found: ${id}`);
    const ended = this.turns?.agentStopped(id);
    if (ended) await ended;
    const agent = await this.runtime.restart(id);
    return {
      ...agent,
      runId: p.runId,
      ...(p.standIn ? { standIn: p.standIn.origin } : {}),
    };
  }

  /** Stops every agent of a run. Returns their ids. */
  async releaseRun(runId: string): Promise<string[]> {
    const ids = [...this.placed].filter(([, p]) => p.runId === runId).map(([id]) => id);
    await Promise.all(ids.map((id) => this.stop(id)));
    return ids;
  }

  list(filter: RuntimeAgentFilter = {}): RunnerAgent[] {
    return this.runtime.list(filter).flatMap((a) => {
      const p = this.placed.get(a.id);
      return p
        ? [{ ...a, runId: p.runId, ...(p.standIn ? { standIn: p.standIn.origin } : {}) }]
        : [];
    });
  }

  /**
   * Where an A2A request from the control plane for one agent goes: its loopback address, if this runner started it for
   * that run and it is running.
   */
  agentTarget(
    runId: `run_${string}`,
    agentInstanceId: `agt_${string}`,
  ): StreamDecision & { url?: string } {
    const started = new Map<string, { runId: string; status: string }>();
    const p = this.placed.get(agentInstanceId);
    const a = this.runtime.get(agentInstanceId);
    if (p && a) started.set(agentInstanceId, { runId: p.runId, status: a.status });
    const decision = authorizeAgentStream(
      { target: { kind: 'agent', agentInstanceId }, runId },
      started,
    );
    return decision.allowed ? { ...decision, url: a!.url } : decision;
  }

  stats(): RunnerCoreStats {
    return { spool: this.spool.stats(), delivered: this.delivered, rejected: this.rejected };
  }

  // ---- stand-ins -----------------------------------------------------------

  /** What a stand-in received, on its way to the control plane. */
  private async forward(
    binding: Binding,
    r: StandInRequest,
    signal: AbortSignal,
  ): Promise<EndpointResponse> {
    const frame = this.publish({
      kind: 'endpoint.request',
      request: {
        ...r,
        requestId: randomUUID(),
        binding,
        // Events carry their own ids and artifact content is a read: both may be asked again under the same request id.
        replay: r.endpoint === 'events' || r.endpoint === 'artifacts' ? 'idempotent' : 'never',
      },
    });
    if (frame.kind !== 'endpoint.request') throw new Error('publish changed the kind of a frame');
    const request = frame.request;

    // Events are kept and sent in order, so an agent never waits for the control plane to report what it did.
    if (request.endpoint === 'events') {
      if (!this.spool.push(request))
        return json(503, { error: 'the runner cannot hold more events now' }, [
          ['retry-after', '5'],
        ]);
      // While the control plane is reachable, the agent's call returns once its event has arrived (as it did before
      // runners), so a run never totals its usage ahead of the agent's last report. When it is not, or delivery is
      // slow, the event stays spooled and is sent later, in order.
      const arrived = this.upstream.available
        ? new Promise<void>((resolve) => this.landed.set(request, resolve))
        : undefined;
      void this.pump();
      if (arrived) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          arrived,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.o.eventWaitMs ?? 5_000);
          }),
        ]);
        clearTimeout(timer);
        this.landed.delete(request);
      }
      return json(202, { status: 'accepted' });
    }

    // A call that does something waits for the control plane (up to a limit) rather than failing at once, and is sent
    // only once: a failure after it may have left is the agent's to handle.
    const deadline = Date.now() + (this.o.upstreamWaitMs ?? 60_000);
    for (;;) {
      if (!this.upstream.available && !(await this.waitForUpstream(deadline, signal)))
        return json(503, { error: 'the control plane is not reachable' }, [['retry-after', '5']]);
      try {
        return await this.upstream.request(request, signal);
      } catch (e) {
        if (!(e instanceof UpstreamUnavailableError) || signal.aborted) throw e;
        if (Date.now() >= deadline)
          return json(503, { error: 'the control plane is not reachable' }, [['retry-after', '5']]);
        // Nothing was sent: wait for the connection and try again.
        if (this.upstream.available) await sleep(100);
      }
    }
  }

  /**
   * What the stand-in of a peer on another runner received, on its way to the control plane to be relayed. The request
   * is classified here as the control plane classifies its own calls to agents: a send is named by its A2A message id
   * and leaves at most once; a read may be asked again. Like any call that does something, it waits for the control
   * plane up to a limit while nothing of it was sent.
   */
  private async forwardToPeer(
    binding: Binding,
    callee: string,
    r: PeerRequest,
    signal: AbortSignal,
  ): Promise<EndpointResponse> {
    const text = r.body.length ? Buffer.from(r.body).toString('utf8') : undefined;
    const { replay, requestId } = classifyA2A(callee, r.method, r.path, text);
    const frame = this.publish({
      kind: 'agent.call',
      request: { ...r, requestId, binding, agentInstanceId: callee, replay },
    });
    if (frame.kind !== 'agent.call') throw new Error('publish changed the kind of a frame');
    const request = frame.request;
    const call = this.upstream.call?.bind(this.upstream);
    if (!call) throw new UpstreamUnavailableError('this runner cannot relay calls');
    const deadline = Date.now() + (this.o.upstreamWaitMs ?? 60_000);
    for (;;) {
      if (!this.upstream.available && !(await this.waitForUpstream(deadline, signal)))
        throw new UpstreamUnavailableError();
      try {
        return await call(request, signal);
      } catch (e) {
        if (!(e instanceof UpstreamUnavailableError) || signal.aborted) throw e;
        if (Date.now() >= deadline) throw e;
        // Nothing was sent: wait for the connection and try again.
        if (this.upstream.available) await sleep(100);
      }
    }
  }

  private waitForUpstream(deadline: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.upstream.available) return resolve(true);
      const done = (ok: boolean) => {
        clearTimeout(timer);
        stop();
        signal.removeEventListener('abort', onAbort);
        resolve(ok);
      };
      const onAbort = () => done(false);
      const stop = this.upstream.onAvailability((up) => up && done(true));
      const timer = setTimeout(() => done(false), Math.max(0, deadline - Date.now()));
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Sends spooled events, oldest first, while the control plane takes them. */
  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      while (this.spool.length && this.upstream.available && !this.closed) {
        const request = this.spool.peek()!;
        let res: EndpointResponse;
        try {
          res = await this.upstream.request(request);
          if (res.body) for await (const _ of res.body) void _;
        } catch (e) {
          // Not sent: wait for the connection. Perhaps sent: the event sink drops a repeat, so send it again later.
          if (!(e instanceof UpstreamUnavailableError)) this.scheduleRetry(e);
          return;
        }
        if (res.status >= 500) {
          // The control plane had a problem with it: keep it, in its place, and try again later.
          this.scheduleRetry(new Error(`event sink answered ${res.status}`));
          return;
        }
        this.spool.shift();
        this.landed.get(request)?.();
        this.retryMs = 0;
        if (res.status < 300) this.delivered++;
        else this.rejected++;
      }
    } finally {
      this.pumping = false;
    }
  }

  private scheduleRetry(e: unknown): void {
    this.o.onError?.(e, 'event spool');
    if (this.retryTimer || this.closed) return;
    const r = this.o.retry ?? { initialMs: 500, maxMs: 30_000 };
    this.retryMs = Math.min(r.maxMs, this.retryMs ? this.retryMs * 2 : r.initialMs);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.pump();
    }, this.retryMs);
    this.retryTimer.unref();
  }

  // ---- status --------------------------------------------------------------

  private async onRuntimeEvent(e: RuntimeEvent): Promise<void> {
    const p = this.placed.get(e.subject.id);
    if (!p) return;
    const frame = this.publish({
      kind: 'agent.status',
      event: {
        agentInstanceId: e.data.agentId,
        runId: p.runId,
        backend: e.data.backend,
        role: e.data.role,
        status: e.data.status,
        type: e.type,
        ...(typeof e.data.reason === 'string' ? { detail: e.data.reason } : {}),
        at: this.o.runtime.clock.now().toISOString(),
      },
    });
    if (frame.kind !== 'agent.status' || !this.upstream.available) return;
    try {
      await this.upstream.event(frame.event);
    } catch (err) {
      // Best effort: after a drop the control plane reads the list of agents.
      if (!(err instanceof UpstreamUnavailableError)) this.o.onError?.(err, 'agent status');
    }
  }
}
