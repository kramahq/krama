import type { Agent, BackendAuth, RunConsent } from '@kramahq/contract';
import {
  UPDATE_RUNNER_ADVICE,
  assertCredentialPlacement,
  type AgentFilter,
  type AgentRef,
  type AgentRuntime,
  type SpawnSpec,
} from '@kramahq/engine';
import { ControlRequestError } from '@kramahq/runner-link';
import {
  BUNDLE_FILES_FEATURE,
  RELAY_AGENT_FEATURE,
  SPAWN_INPUTS_FEATURE,
  type ConsentRequest,
  type RunnerAgent as ProtocolAgent,
  type SpawnInput,
} from '@kramahq/runner-protocol';
import { agentAddress, hubTransport, type HubTransport } from './a2a.js';
import { AgentFilesError, carryAgentFiles, type CarriedConfig } from './agent-files.js';
import {
  RunnerUnavailableError,
  servesRun,
  takesNoWork,
  type RunnerHub,
  type RunnerInfo,
} from './hub.js';
import { toSpawnParams } from './spawn-mapping.js';

/** What happened to an agent, in the shape the event log records (`agent.spawned`, `agent.idle`, …). */
export interface RemoteAgentEvent {
  type: string;
  /** The organisation of the agent, whose event log records it. */
  orgId: string;
  subject: { type: 'agent'; id: string };
  data: { agentId: string; status: Agent['status']; role: string; backend: string } & Record<
    string,
    unknown
  >;
}

export interface RemoteAgentRuntimeOptions {
  hub: RunnerHub;
  ids: { next<P extends string>(prefix: P): `${P}_${string}` };
  /** The organisation an agent is started for when its spec names none (a local install has only the built-in one). */
  orgId: string;
  /**
   * Which runner starts this agent: the runner the run's placement recorded for it (ADR-0035). It may look at the run, so
   * it may be asynchronous, and it may throw to refuse with a reason a person can read. Default: `defaultRunner`.
   */
  place?: (
    spec: SpawnSpec,
    runners: RunnerInfo[],
    runId: string,
  ) => string | undefined | Promise<string | undefined>;
  /**
   * The instance id for an agent whose spec names none. A run that was hibernated answers with the id of the agent
   * this one takes the place of, so its own files are its own again. `undefined`: a new id.
   */
  instanceFor?: (spec: SpawnSpec, runId: string, orgId: string) => Promise<string | undefined>;
  /**
   * Called before a runner is chosen, with the spec and the run. A server that places a run on a hosted sandbox starts
   * the sandbox here (the provisioner) and returns when it is connected. A rejection fails the spawn.
   */
  beforePlace?: (spec: SpawnSpec, runId: string) => Promise<void>;
  /**
   * How a backend authenticates, by backend id. The credential rule of placement needs it: an agent whose mode is a
   * subscription login is not started on a hosted runner. Without it a backend counts as one that declares nothing.
   */
  backendAuth?: (backend: string) => BackendAuth | undefined;
  /**
   * Whether more than one person uses this server for the organisation. Then the credential rule also refuses a
   * subscription login on the in-process runner. Absent: one person, as on a local install.
   */
  sharedServer?: (orgId: string) => Promise<boolean>;
  /**
   * Whether the organisation has a secret by this name. With it, an agent on the in-process runner that binds nothing
   * for a variable its backend authenticates with gets the saved key of that name, so a key added in the app just works.
   */
  hasSecret?: (orgId: string, name: string) => Promise<boolean>;
  /** The base URLs of the control plane's endpoints as specs name them, so they become stand-in references. */
  endpoints: () => {
    mcp?: string | undefined;
    events?: string | undefined;
    /** Where an agent fetches the content of an artifact it was given by reference (a one-use link). */
    artifacts?: string | undefined;
  };
  /** The overlay keys this organisation lets a spawn set (default `*`). */
  overlayAllow?: () => readonly string[] | undefined;
  /**
   * Where an agent's workspace is on this machine, when its runner is in this process. `workspaceId` is the protocol's
   * id for it: `shared`, or the agent's directory name.
   */
  workspacePath?: (runner: RunnerInfo, runId: string, workspaceId: string) => string | undefined;
  /**
   * The files a run was given, which a runner places in the run's shared workspace before it starts an agent there
   * (ADR-0034). Without it, or with none, nothing is placed.
   */
  inputs?: (runId: string) => Promise<readonly SpawnInput[]>;
  /**
   * How long a stopped agent stays in the hub's records and in this runtime's mirror (so it can be read, listed and
   * restarted) before it is forgotten. Default 10 minutes; 0 sweeps at the next pass.
   */
  stoppedGraceMs?: number;
  /** How often stopped agents are swept. Default one minute; 0 turns the timer off (call `sweep`). */
  sweepEveryMs?: number;
  /** Milliseconds, for the grace period. Default the wall clock. */
  now?: () => number;
  /** Whether a backend resumes sessions by context id, for `Agent.session`. */
  resumable?: (backend: string) => boolean | undefined;
  /** Told what happened to each agent. A failure to record is ignored. */
  events?: (event: RemoteAgentEvent) => unknown;
  /** How long a spawn may take on the runner. Default 120 s. */
  spawnTimeoutMs?: number;
  /**
   * Whether the run was started by nobody at the machine (a schedule, a webhook). The runner then starts its agents
   * only for digests approved beforehand, and never waits for a person. Default: attended.
   */
  unattended?: (runId: string, orgId: string) => boolean | Promise<boolean>;
  /**
   * Whether an agent of the run is to be sandboxed on the runner it was placed on: what the run's pack setting comes to
   * there. Asked at every spawn. Without it nothing is said, and runners sandbox their agents.
   */
  sandbox?: (at: {
    runId: string;
    orgId: string;
    runner: RunnerInfo;
  }) => SandboxDecision | undefined | Promise<SandboxDecision | undefined>;
  /** Told how an agent was actually started (what its runner reported), so the run can record it. */
  onSandboxed?: (e: {
    runId: string;
    orgId: string;
    agentId: string;
    agentKey: string | undefined;
    sandbox: SandboxDecision;
  }) => unknown;
  /**
   * A runner holds a spawn until a person approves its bundle on the machine. Told when it starts waiting, and how it
   * ended, so a run can say "Waiting for your approval on <machine>: run `krama runner approve 7KQ-2PD`".
   */
  onConsent?: (e: ConsentWait) => unknown;
  /** How long a spawn waits for that approval before it fails with the same words. Default 10 minutes; 0: does not wait. */
  consentWaitMs?: number;
  /** How long other control requests may take. Default 30 s. */
  requestTimeoutMs?: number;
  onError?: (e: unknown, where: string) => void;
}

/** Whether an agent is confined to its run workspace, with a sentence that says why. */
export interface SandboxDecision {
  enabled: boolean;
  reason: string;
}

/** A spawn held for approval on the runner's machine, as a run shows it. */
export interface ConsentWait {
  state: 'waiting' | 'approved' | 'declined' | 'timed_out';
  /** The organisation the run belongs to. */
  orgId: string;
  runId: string;
  runnerId: string;
  agentInstanceId: string;
  digest: string;
  /** What the runner says is waiting: its code, the bundle's name and source, and what it asks for. */
  consent: ConsentRequest;
  /** The plain sentence for the person who owns the run. */
  message: string;
}

/**
 * The runner an agent goes to when nothing decided: the run's own sandbox, else a connected runner that serves any run (in
 * a local install, the in-process runner), else any connected one.
 */
export function defaultRunner(runners: readonly RunnerInfo[], runId: string): string | undefined {
  return (
    runners.find((r) => r.connected && r.runId === runId) ??
    runners.find((r) => r.connected && !r.runId) ??
    runners.find((r) => r.connected) ??
    runners[0]
  )?.runnerId;
}

/** A runner refused or failed a control request. */
export class RemoteAgentError extends Error {
  override name = 'RemoteAgentError';
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What installing a wrapper and running its setup may take on a runner (each has five minutes there). */
const FIRST_USE_MS = 10 * 60_000;

const STATUS_EVENT: Record<Agent['status'], string> = {
  starting: 'agent.spawned',
  idle: 'agent.idle',
  busy: 'agent.busy',
  unhealthy: 'agent.unhealthy',
  stopped: 'agent.stopped',
};

interface Mirror {
  agent: Agent;
  /** The organisation the agent works for. */
  orgId: string;
  runnerId: string;
  restarts: number;
  /** The run it was started for (the assignment is dropped when it stops). */
  runId?: string;
  /** When it was seen stopped (`now()`), for the sweep. */
  stoppedAt?: number;
}

/**
 * The engine's `AgentRuntime` on runners (ADR-0035): it starts, stops, restarts and lists agents by the runner
 * protocol's control requests, through the hub. The engine reads agents synchronously, so the runtime keeps a mirror of
 * each agent, updated by the runner's answers and its `agent.status` events, and reconciled with `agent.list` when a
 * runner comes back with a new session. An agent's address is its hub address (`agentAddress`): the gateway reaches it
 * through the hub's transport, never by host and port.
 */
export class RemoteAgentRuntime implements AgentRuntime {
  private readonly agents = new Map<string, Mirror>();
  private readonly off: (() => void)[] = [];
  private sweeper: NodeJS.Timeout | undefined;
  readonly transport: HubTransport;

  constructor(private readonly o: RemoteAgentRuntimeOptions) {
    this.transport = hubTransport(o.hub);
    this.off.push(o.hub.on('agent.status', (e) => this.onStatus(e.runnerId, e.agent)));
    this.off.push(
      o.hub.on('session', ({ runnerId, status }) => {
        if (status !== 'resumed') void this.reconcile(runnerId);
      }),
    );
    const every = o.sweepEveryMs ?? 60_000;
    if (every > 0) {
      this.sweeper = setInterval(() => this.sweep(), every);
      this.sweeper.unref();
    }
  }

  /**
   * Forgets the agents that have been stopped for longer than the grace period: the mirror's copy, and the hub's record
   * of them (their streams were already refused). A run with no record left has its replay records dropped too, but the
   * hub still remembers where the run was, so its workspaces can be read. Returns the ids forgotten.
   */
  sweep(): string[] {
    const now = (this.o.now ?? Date.now)();
    const grace = this.o.stoppedGraceMs ?? 10 * 60_000;
    const gone: string[] = [];
    const runs = new Set<string>();
    for (const [id, m] of [...this.agents]) {
      if (m.agent.status !== 'stopped' || m.stoppedAt === undefined) continue;
      if (now - m.stoppedAt < grace) continue;
      this.agents.delete(id);
      this.o.hub.unbind(id);
      gone.push(id);
      const runId = m.agent.assignment?.runId ?? m.runId;
      if (runId) runs.add(runId);
    }
    for (const runId of runs)
      if (this.o.hub.bindingsOfRun(runId).length === 0) this.o.hub.forgetReplay(runId);
    return gone;
  }

  /** The gateway's transport for an agent that runs on a runner; `undefined` for any other. */
  transportFor(agent: AgentRef): HubTransport | undefined {
    return this.agents.has(agent.id) ? this.transport : undefined;
  }

  async spawn(spec: SpawnSpec): Promise<Agent> {
    const runId = spec.assignment?.runId;
    if (!runId) throw new RemoteAgentError('invalid_params', 'An agent is started for a run');
    const orgId = spec.orgId ?? this.o.orgId;
    // First the gate (a hibernated run is put back before anything of it is started), then the id.
    if (this.o.beforePlace) await this.o.beforePlace(spec, runId);
    const id =
      spec.instanceId ?? (await this.o.instanceFor?.(spec, runId, orgId)) ?? this.o.ids.next('agt');
    // A sandbox admitted for one run serves that run only: it is never offered to another.
    // A runner too old to work, or restarting to update, is given no new work.
    const runners = this.o.hub
      .runners({ orgId })
      .filter((r) => servesRun(this.o.hub, r, runId) && !takesNoWork(r));
    const runnerId = this.o.place
      ? await this.o.place(spec, runners, runId)
      : defaultRunner(runners, runId);
    if (!runnerId)
      throw new RunnerUnavailableError(
        `No runner of ${orgId} is connected to start ${spec.definition.role}`,
      );
    const hub = this.o.hub;
    // The engine's credential rule, before anything is sent or recorded: no subscription login on a hosted runner.
    const placed = hub.runners({ orgId }).find((r) => r.runnerId === runnerId);
    if (placed && !servesRun(hub, placed, runId))
      throw new RemoteAgentError(
        'invalid_params',
        `Runner ${runnerId} was created for another run and does not take agents of ${runId}`,
      );
    if (placed)
      assertCredentialPlacement({
        agent: { name: spec.definition.name },
        backend: {
          id: spec.definition.backend.wrapper,
          auth: this.o.backendAuth?.(spec.definition.backend.wrapper),
        },
        mode: spec.definition.backend.authMode,
        runner: placed.kind,
        sharedServer: placed.kind === 'inprocess' && (await this.o.sharedServer?.(orgId)) === true,
      });
    const inputs = spec.workspace.mode === 'shared' ? await this.o.inputs?.(runId) : undefined;
    if (inputs?.length && !hub.supports(runnerId, SPAWN_INPUTS_FEATURE))
      throw new RemoteAgentError(
        'unavailable',
        `Runner ${runnerId} cannot receive attached files (it lacks ${SPAWN_INPUTS_FEATURE}); update it.`,
      );
    const carried =
      placed?.kind === 'inprocess' ? undefined : await this.carry(spec, runnerId, placed?.kind);
    const sandbox = placed ? await this.o.sandbox?.({ runId, orgId, runner: placed }) : undefined;
    const bound =
      placed?.kind === 'inprocess' && this.o.hasSecret
        ? await withSavedKeys(spec, this.o.backendAuth?.(spec.definition.backend.wrapper), (name) =>
            this.o.hasSecret!(orgId, name),
          )
        : spec;
    const mapped = toSpawnParams(bound, {
      ...(sandbox ? { sandbox } : {}),
      orgId,
      runId,
      agentInstanceId: id,
      endpoints: this.o.endpoints(),
      leaseTtlMs: hub.leaseTtlFor(runnerId),
      ...(inputs?.length ? { inputs } : {}),
      ...(carried ? { carried } : {}),
      agentOfHost: (host) => hub.agentOfHost(host)?.agentInstanceId,
      // A peer the hub started on another runner is reached through the hub, which relays the call.
      relayed: (peer) => {
        const b = hub.binding(peer);
        return b !== undefined && b.runnerId !== runnerId;
      },
      ...(this.o.overlayAllow?.() ? { overlayAllow: this.o.overlayAllow()! } : {}),
      ...((await this.o.unattended?.(runId, orgId)) ? { unattended: true } : {}),
    });
    const peers = mapped.params.peers ?? [];
    const across = peers.filter((p) => p.relay);
    if (across.length && !hub.supports(runnerId, RELAY_AGENT_FEATURE))
      throw new RemoteAgentError(
        'unavailable',
        `${spec.definition.name} calls ${across.map((p) => p.name).join(', ')} on another runner, and runner ${runnerId} cannot do that (it lacks ${RELAY_AGENT_FEATURE}). Update it, place them on one runner, or use Krama relay delegation.`,
      );
    for (const p of across) {
      const there = hub.binding(p.agentInstanceId)!;
      if (there.runId !== runId || there.orgId !== orgId)
        throw new RemoteAgentError(
          'invalid_params',
          `${spec.definition.name} names ${p.name}, which is not an agent of this run`,
        );
    }
    const digest = hub.putBundle(mapped.bundle, runnerId);
    const prior = hub.binding(id);
    // On record before the spawn leaves: the agent may call the control plane while it starts.
    hub.bind({
      agentInstanceId: id,
      runnerId,
      orgId,
      runId,
      endpoints: mapped.params.endpoints ?? [],
      peers: peers.map((p) => p.agentInstanceId),
      digest,
      secretRefs: mapped.secretRefs,
      credentials: mapped.credentials,
    });
    let result;
    try {
      const params = { ...mapped.params, bundle: { ...mapped.params.bundle, digest } };
      // The first agent of a backend waits for its wrapper to be downloaded there, which the start itself never does.
      const b = placed?.capabilities.backends.find((x) => x.id === spec.definition.backend.wrapper);
      const firstUse = b && !b.installed && b.onDemand ? FIRST_USE_MS : 0;
      const send = () => {
        // Again after a wait for approval, which may be long enough for the hub to have let the bundle go.
        hub.putBundle(mapped.bundle, runnerId);
        return hub.request(runnerId, 'agent.spawn', params, {
          deadlineMs: (this.o.spawnTimeoutMs ?? 120_000) + firstUse,
        });
      };
      try {
        result = await send();
      } catch (e) {
        // The machine holds the spawn until its owner approves the bundle there. Wait for the answer, then ask again.
        if (!(e instanceof ControlRequestError) || e.error.code !== 'consent_required') throw e;
        await this.awaitConsent(e, { orgId, runId, runnerId, agentInstanceId: id });
        result = await send();
      }
    } catch (e) {
      if (prior) hub.bind(prior);
      else hub.unbind(id);
      throw this.failure(e, `starting ${spec.definition.role}`);
    }
    const agent: Agent = {
      id: id as Agent['id'],
      definitionId: spec.definition.id,
      role: spec.definition.role,
      ...(spec.definition.variant ? { variant: spec.definition.variant } : {}),
      backend: result.agent.backend,
      ...(spec.definition.backend.model ? { model: spec.definition.backend.model } : {}),
      status: result.agent.status,
      runnerId,
      url: agentAddress(id),
      startedAt: result.agent.startedAt,
      ...(result.agent.lastHealthAt ? { lastHealthAt: result.agent.lastHealthAt } : {}),
      ...(spec.assignment
        ? { assignment: spec.assignment as NonNullable<Agent['assignment']> }
        : {}),
      ...this.workspace(runnerId, runId, spec.workspace.mode, result.agent.workspaceId),
      ...this.session(result.agent.backend),
      links: {},
    };
    this.agents.set(id, { agent, orgId, runnerId, restarts: result.agent.restarts, runId });
    if (sandbox || result.agent.sandbox) {
      // What the runner says it did; a runner too old to say anything always sandboxes.
      const did = result.agent.sandbox ?? {
        enabled: true,
        reason: 'This runner is an older version, which always sandboxes its agents.',
      };
      this.emit('agent.spawned', this.agents.get(id)!, agent.status, undefined, { sandbox: did });
      try {
        await this.o.onSandboxed?.({
          runId,
          orgId,
          agentId: id,
          agentKey: spec.placementKey,
          sandbox: did,
        });
      } catch (e) {
        this.o.onError?.(e, 'sandbox');
      }
    }
    // The card is read through the link, as the gateway reads it, so `Agent.card` says what the agent says.
    const card = await this.readCard(agent).catch(() => undefined);
    if (card) agent.card = card;
    return structuredClone(agent);
  }

  /**
   * The agent's config with the instruction and skill files it names. A runner in this process reads them where they are;
   * any other has its own disk. An agent is never started without them: one that cannot get them does not start.
   */
  private async carry(
    spec: SpawnSpec,
    runnerId: string,
    kind: RunnerInfo['kind'] | undefined,
  ): Promise<CarriedConfig | undefined> {
    if (!spec.baseConfig || !('json' in spec.baseConfig)) return undefined;
    let carried: CarriedConfig | undefined;
    try {
      carried = await carryAgentFiles(spec.baseConfig.json, spec.baseConfig.root);
    } catch (e) {
      // What the system says of a file names where this server keeps it: that is for the server's own log.
      if (!(e instanceof AgentFilesError)) this.o.onError?.(e, 'agent files');
      throw new RemoteAgentError(
        'invalid_params',
        `${spec.definition.name} cannot start on another machine. ${
          e instanceof AgentFilesError
            ? e.message
            : 'This server could not read its instruction and skill files.'
        }`,
      );
    }
    if (carried && !this.o.hub.supports(runnerId, BUNDLE_FILES_FEATURE))
      throw new RemoteAgentError(
        'unavailable',
        kind === 'hosted'
          ? `${spec.definition.name} has instruction or skill files, and the sandbox image of this server is too old to receive them. An administrator has to update the runner image (KRAMA_RUNNER_IMAGE).`
          : `${spec.definition.name} has instruction or skill files, and the runner on that machine is too old to receive them. ${UPDATE_RUNNER_ADVICE}`,
      );
    return carried;
  }

  async stop(id: string): Promise<void> {
    const m = this.agents.get(id);
    const binding = this.o.hub.binding(id);
    if (!m || !binding || m.agent.status === 'stopped') return;
    // Refused from now on, whatever the runner still has in flight for it.
    this.o.hub.setStopped(id, true);
    try {
      await this.o.hub.request(
        binding.runnerId,
        'agent.stop',
        { agentInstanceId: id as never },
        this.deadline(),
      );
    } catch (e) {
      if (!(e instanceof RunnerUnavailableError)) throw this.failure(e, `stopping ${m.agent.role}`);
    }
    this.markStopped(m);
  }

  async restart(id: string): Promise<Agent> {
    const m = this.agents.get(id);
    const binding = this.o.hub.binding(id);
    if (!m || !binding) throw new RemoteAgentError('not_found', `Agent not found: ${id}`);
    let result;
    try {
      result = await this.o.hub.request(
        binding.runnerId,
        'agent.restart',
        { agentInstanceId: id as never },
        {
          deadlineMs: this.o.spawnTimeoutMs ?? 120_000,
        },
      );
    } catch (e) {
      throw this.failure(e, `restarting ${m.agent.role}`);
    }
    this.o.hub.setStopped(id, false);
    delete m.stoppedAt;
    m.restarts = result.agent.restarts;
    m.agent.status = result.agent.status;
    m.agent.startedAt = result.agent.startedAt;
    if (!m.agent.assignment) m.agent.assignment = { runId: binding.runId as never };
    return structuredClone(m.agent);
  }

  /**
   * The agents started for a run that are not stopped, whether or not one is assigned work now, with the organisation
   * each works for.
   */
  agentsOfRun(runId: string): (Agent & { orgId: string })[] {
    return [...this.agents.values()]
      .filter((m) => m.runId === runId && m.agent.status !== 'stopped')
      .map((m) => ({ ...structuredClone(m.agent), orgId: m.orgId }));
  }

  /** The organisation an agent works for, as recorded when it was started. */
  orgOf(id: string): string | undefined {
    return this.agents.get(id)?.orgId;
  }

  get(id: string): Agent | undefined {
    const m = this.agents.get(id);
    return m ? structuredClone(m.agent) : undefined;
  }

  list(f: AgentFilter = {}): Agent[] {
    return [...this.agents.values()]
      .filter((m) => !f.orgId || m.orgId === f.orgId)
      .map((m) => m.agent)
      .filter(
        (a) =>
          (!f.status || f.status.includes(a.status)) &&
          (!f.role || a.role === f.role) &&
          (!f.runId || a.assignment?.runId === f.runId),
      )
      .map((a) => structuredClone(a));
  }

  assign(id: string, assignment: Agent['assignment'] | undefined): void {
    const m = this.agents.get(id);
    if (!m || m.agent.status === 'stopped' || m.agent.status === 'starting') return;
    if (assignment) m.agent.assignment = assignment;
    else delete m.agent.assignment;
    this.setStatus(m, assignment ? 'busy' : 'idle');
  }

  ref(id: string): AgentRef | undefined {
    const a = this.agents.get(id)?.agent;
    return a && a.status !== 'stopped'
      ? { id: a.id, url: a.url, role: a.role, backend: a.backend }
      : undefined;
  }

  /** Stops every agent this runtime started (best effort), then stops listening to the hub. */
  async shutdown(): Promise<void> {
    await Promise.allSettled(
      [...this.agents.values()]
        .filter((m) => m.agent.status !== 'stopped')
        .map((m) => this.stop(m.agent.id)),
    );
    for (const off of this.off.splice(0)) off();
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /** A run is over: the hub forgets its bindings and replay records once its agents are stopped. */
  releaseRun(runId: string): void {
    this.o.hub.forgetRun(runId);
  }

  // ---- what runners report -------------------------------------------------

  private onStatus(runnerId: string, a: ProtocolAgent): void {
    const m = this.agents.get(a.agentInstanceId);
    if (!m || m.runnerId !== runnerId) return;
    if (a.lastHealthAt) m.agent.lastHealthAt = a.lastHealthAt;
    if (a.restarts > m.restarts) {
      m.restarts = a.restarts;
      m.agent.startedAt = a.startedAt;
      this.emit('agent.restarted', m, a.status);
    }
    // Busy and idle are the control plane's own (`assign`); the runner speaks for starting, health and exits.
    const next: Agent['status'] =
      a.status === 'idle' || a.status === 'busy'
        ? m.agent.status === 'busy' || m.agent.status === 'idle'
          ? m.agent.status
          : m.agent.assignment && m.agent.status !== 'starting'
            ? 'busy'
            : 'idle'
        : a.status;
    if (next === 'stopped') this.markStopped(m, a.detail);
    else if (next !== m.agent.status) this.setStatus(m, next, a.detail);
  }

  /** After a runner's new session (it or the server restarted, or the session was reset): what is really running. */
  private async reconcile(runnerId: string): Promise<void> {
    const mine = [...this.agents.values()].filter(
      (m) => m.runnerId === runnerId && m.agent.status !== 'stopped',
    );
    if (!mine.length) return;
    try {
      const { agents } = await this.o.hub.request(runnerId, 'agent.list', {}, this.deadline());
      const there = new Map(agents.map((a) => [a.agentInstanceId as string, a]));
      for (const m of mine) {
        const a = there.get(m.agent.id);
        if (!a) this.markStopped(m, 'not running on its runner any more');
        else this.onStatus(runnerId, a);
      }
    } catch (e) {
      this.o.onError?.(e, 'reconcile agents');
    }
  }

  // ---- helpers -------------------------------------------------------------

  private markStopped(m: Mirror, detail?: string): void {
    if (m.agent.status === 'stopped') return;
    delete m.agent.assignment;
    m.stoppedAt = (this.o.now ?? Date.now)();
    this.setStatus(m, 'stopped', detail);
  }

  private setStatus(m: Mirror, status: Agent['status'], detail?: string): void {
    m.agent.status = status;
    this.emit(STATUS_EVENT[status], m, status, detail);
  }

  private emit(
    type: string,
    m: Mirror,
    status: Agent['status'],
    detail?: string,
    extra: Record<string, unknown> = {},
  ): void {
    if (!this.o.events) return;
    try {
      const r = this.o.events({
        type,
        orgId: m.orgId,
        subject: { type: 'agent', id: m.agent.id },
        data: {
          agentId: m.agent.id,
          status,
          role: m.agent.role,
          backend: m.agent.backend,
          ...(detail ? { reason: detail } : {}),
          ...extra,
        },
      });
      if (r && typeof (r as Promise<unknown>).then === 'function')
        (r as Promise<unknown>).then(undefined, () => undefined);
    } catch {
      /* recording is best effort */
    }
  }

  private async readCard(agent: Agent): Promise<Record<string, unknown> | undefined> {
    const res = await this.transport(new URL(`${agent.url}/.well-known/agent-card.json`), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return undefined;
    const card = (await res.json()) as unknown;
    return card && typeof card === 'object' && !Array.isArray(card)
      ? (card as Record<string, unknown>)
      : undefined;
  }

  private workspace(
    runnerId: string,
    runId: string,
    mode: 'isolated' | 'shared',
    workspaceId: string | undefined,
  ): Pick<Agent, 'workspace'> {
    const runner = this.o.hub.runner(runnerId);
    const path =
      runner && workspaceId ? this.o.workspacePath?.(runner, runId, workspaceId) : undefined;
    return path ? { workspace: { mode, path } } : {};
  }

  private session(backend: string): Pick<Agent, 'session'> {
    const r = this.o.resumable?.(backend);
    return r === undefined ? {} : { session: { resumable: r } };
  }

  private deadline(): { deadlineMs: number } {
    return { deadlineMs: this.o.requestTimeoutMs ?? 30_000 };
  }

  /**
   * A runner answered `consent_required`: its owner has to approve the bundle on the machine. Tells `onConsent`, then
   * waits for the runner's `consent.updated` for this digest. Returns when it was approved; otherwise throws with the
   * words the person should read (the same ones a run shows). An unattended run never waits.
   */
  private async awaitConsent(
    e: ControlRequestError,
    at: { orgId: string; runId: string; runnerId: string; agentInstanceId: string },
  ): Promise<void> {
    const digest = e.error.digest;
    const consent = e.error.consent;
    const wait = this.o.consentWaitMs ?? 10 * 60_000;
    const tell = (state: ConsentWait['state'], message: string) => {
      if (consent && digest)
        void Promise.resolve(this.o.onConsent?.({ state, ...at, digest, consent, message })).catch(
          (x: unknown) => this.o.onError?.(x, 'consent'),
        );
    };
    const message = e.error.message;
    if (!digest || wait <= 0 || consent?.unattended) {
      tell('timed_out', message);
      throw new RemoteAgentError('consent_required', message);
    }
    let release!: (state: 'approved' | 'denied' | 'timeout') => void;
    const answer = new Promise<'approved' | 'denied' | 'timeout'>((r) => (release = r));
    const off = this.o.hub.on('consent.updated', (u) => {
      if (u.runnerId === at.runnerId && u.digest === digest) release(u.state);
    });
    const timer = setTimeout(() => release('timeout'), wait);
    timer.unref();
    tell('waiting', message);
    try {
      const r = await answer;
      if (r === 'approved') return tell('approved', message);
      if (r === 'denied') {
        const m = `You declined ${consent?.name ?? 'this agent'} on ${consent?.machine ?? 'your machine'}, so it was not started.`;
        tell('declined', m);
        throw new RemoteAgentError('policy_denied', m);
      }
      tell('timed_out', message);
      throw new RemoteAgentError('consent_required', message);
    } finally {
      clearTimeout(timer);
      off();
    }
  }

  private failure(e: unknown, doing: string): Error {
    if (e instanceof ControlRequestError)
      return new RemoteAgentError(e.error.code, `${doing}: ${e.error.message}`);
    return e instanceof Error ? e : new Error(`${doing}: ${String(e)}`);
  }
}

/**
 * What a run records for a spawn held for approval (`RunService.noteConsent`): the record while it waits, `undefined`
 * once it was answered or the wait ended. Wire it as `onConsent: (e) => runs.noteConsent(...runConsentOf(e, now))`.
 */
export function runConsentOf(
  e: ConsentWait,
  since: string = new Date().toISOString(),
): [runId: string, consent: RunConsent | undefined] {
  if (e.state !== 'waiting') return [e.runId, undefined];
  const c = e.consent;
  return [
    e.runId,
    {
      runnerId: e.runnerId,
      ...(c.machine ? { machine: c.machine } : {}),
      code: c.code,
      name: c.name,
      kind: c.kind,
      digest: e.digest,
      ...(c.source ? { source: c.source } : {}),
      asks: {
        backend: c.asks.backend,
        ...(c.asks.model ? { model: c.asks.model } : {}),
        mcpServers: c.asks.mcpServers,
        tools: c.asks.tools,
        secrets: c.asks.secrets,
      },
      since,
    },
  ];
}

/** `spec` with the saved keys its backend can authenticate with bound by name, where the definition binds none itself. */
export async function withSavedKeys(
  spec: SpawnSpec,
  auth: BackendAuth | undefined,
  has: (name: string) => Promise<boolean>,
): Promise<SpawnSpec> {
  const own = spec.definition.backend.secrets ?? {};
  const mode = spec.definition.backend.authMode;
  const names = new Set(
    (auth?.modes ?? []).filter((m) => mode === undefined || m.mode === mode).flatMap((m) => m.env),
  );
  const added: Record<string, string> = {};
  for (const name of names) if (!(name in own) && (await has(name))) added[name] = name;
  if (Object.keys(added).length === 0) return spec;
  return {
    ...spec,
    definition: {
      ...spec.definition,
      backend: { ...spec.definition.backend, secrets: { ...own, ...added } },
    },
  };
}
