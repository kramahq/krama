import { createHash } from 'node:crypto';
import {
  ControlFailure,
  LinkServer,
  ReplayRefusedError,
  RescueDesk,
  type AgentOpenSpec,
  type IncomingStream,
  type LinkServerOptions,
  type OutgoingStream,
  type ParamsIn,
  type ResultOut,
  type RunnerIdentity,
  type ServerSession,
  type SessionStatus,
  type Transport,
} from '@kramahq/runner-link';
import {
  RELAY_AGENT_FEATURE,
  RESCUE_FEATURE,
  RESCUE_HOLD_MS,
  BACKENDS_CHECK_FEATURE,
  BUNDLE_FILES_FEATURE,
  RUN_SNAPSHOT_FEATURE,
  SPAWN_INPUTS_FEATURE,
  UPDATE_POLICY_FEATURE,
  WORKSPACE_CHANGES_FEATURE,
  authorizeEndpointStream,
  type EndpointStreamOpen,
  type RelayStreamOpen,
  type LogicalEndpoint,
  type RunnerAgent as ProtocolAgent,
  type RunnerCapabilities,
  type RunnerKind,
  type ServerMethod,
  type StreamEndpoint,
  type WorkspaceChanges,
} from '@kramahq/runner-protocol';
import {
  decideLease,
  RunnerRegistry,
  type RunnerClock,
  type RunnerGracePolicy,
  type RunnerStatus,
} from '@kramahq/engine';
import { DENSE_JOIN_SCOPE, RelayError } from '@kramahq/engine';
import { SecretBroker, type OrgSecretStore } from './broker.js';
import {
  HubFederation,
  type HubReplicas,
  type PresenceEntry,
  type RemoteRunner,
} from './federation.js';
import { JoinTokenError, type JoinTokens } from './join-tokens.js';
import { AgentRelay, type RelayOptions } from './relay.js';
import { RunReplayGuard } from './replay.js';
import type { UpdateDecision } from './updates.js';
import { fallbackOf, type RunnerFallback } from './rescue.js';

/** A runner the hub knows: who it is (from its credential), what it said it can do, and whether it is connected. */
export interface RunnerInfo {
  runnerId: string;
  orgId: string;
  kind: RunnerKind;
  capabilities: RunnerCapabilities;
  connected: boolean;
  /** The current session, connected or waiting to be resumed. */
  sessionId: string;
  /** The version of the runner program, as it said in `hello`. */
  version: string;
  /** Where its version stands against the policy (M13.3i). Only a runner of a user's machine has one. */
  update?: UpdateDecision;
  /** The last thing it reported about an update. */
  lastUpdate?: RunnerUpdateReport;
  /** Older than the minimum version: connected only to update, given no work. */
  updateRequired: boolean;
  /** Restarting to update: takes no new work. */
  draining: boolean;
  /**
   * The one run this runner exists for (a hosted sandbox joined with a token scoped to it). Such a runner is never given
   * another run's agents. Absent: a runner that serves any run of its organisation.
   */
  runId?: string;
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
  /**
   * The agents its spawn named as peers: the only ones it may call. A call to one that runs on another runner is
   * relayed (`relay.agent`) only if it is listed here.
   */
  peers?: readonly string[];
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

/** Another replica's desk changed for a runner: it polls there now (`fallback`), or no longer (`null`). */
const FALLBACK_EVENT = 'runner.fallback';
/** A replica wants a runner that polls another replica: that replica answers its held poll "connect now". */
const NUDGE_EVENT = 'runner.nudge';
/** A copy of another replica's entry is kept this long without news: three holds, as the desk keeps its own. */
const REMOTE_FALLBACK_TTL_MS = 3 * RESCUE_HOLD_MS;
interface FallbackNote {
  runnerId: string;
  fallback: RunnerFallback | null;
}

/** A call an agent made to a stand-in, as the hub hands it to the endpoint's handler, with the binding it checked. */
export interface HubEndpointRequest {
  endpoint: StreamEndpoint;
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

/** A snapshot a runner was asked to put back: what it may fetch, and how the bytes are read. */
export interface SnapshotOffer {
  orgId: string;
  runId: string;
  snapshotId: string;
  parts: readonly { id: string; sizeBytes: number; sha256: string }[];
  /** The inclusive byte range of a part; `undefined` when it is not in storage. */
  read(
    part: { id: string; sha256: string },
    range: { start: number; end: number },
  ): Promise<Uint8Array | undefined>;
}

export interface RunnerHubOptions {
  /** How the link behaves (limits, heartbeat, session lifetime). Handlers and replay guards are the hub's own. */
  link?: Omit<LinkServerOptions, 'handlers' | 'replayGuards'>;
  /** The control plane's endpoints that agents reach through their stand-ins. */
  endpoints?: Partial<Record<StreamEndpoint, HubEndpointHandler>>;
  /**
   * Answers `secret.request` for hosted runners. Without it (and without `secrets`), `secret.request` is refused.
   */
  broker?: SecretBroker;
  /** Shorthand for a broker over an organisation's store, with no masking or record. */
  secrets?: OrgSecretStore;
  /**
   * Which runners are connected, away or reset, and how long the engine waits for one (the grace policy). The engine reads
   * it; the hub reports every change of a runner's connection to it. Default: a registry with the default grace period.
   */
  registry?: RunnerRegistry;
  /** The clock the default registry measures grace periods by (tests move it by hand). */
  clock?: RunnerClock;
  /** The grace policy of an organisation, for the default registry: how long its runs wait for an absent runner. */
  gracePolicy?: (orgId: string) => Partial<RunnerGracePolicy> | undefined;
  /**
   * Fixes how long a run's lease lasts without a renewal. Without it a lease lasts as long as the runner's grace period
   * (see `leaseTtlFor`); a runner the registry has not seen yet gets 10 minutes.
   */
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
  /**
   * Calls between agents on different runners (`relay.agent`): how long a call waits for a runner that is away, and
   * the tap that writes relayed calls to the run's transcript.
   */
  relay?: RelayOptions;
  /** Checks the join tokens hosted sandboxes dial in with (`acceptJoin`). Without it, `acceptJoin` refuses everything. */
  joinTokens?: JoinTokens;
  /** Version policy: which version each runner of a user's machine is steered to (M13.3i). */
  updates?: RunnerUpdates;
  /**
   * This hub is one of several replicas (M13.6b): runners held by the others are visible and reachable through it, and what
   * it holds is visible to them. Absent (the default, and every local install): the hub knows only its own runners.
   */
  replicas?: HubReplicas;
  onError?: (e: unknown, where: string) => void;
}

/** A runner that is connected but takes no new work: older than the minimum version, or restarting to update. One rule for every placement. */
/**
 * Whether a runner may be given an agent of this run: one that is not made for a run, or that is made for this one, or the
 * organisation's dense sandbox once the run was placed on it (M13.6c). A dense sandbox serves the runs placed on it and no
 * others, so a run that was never given a place there never reaches it by the default choice of runner.
 */
export function servesRun(
  hub: Pick<RunnerHub, 'placementOf'>,
  r: Pick<RunnerInfo, 'runId' | 'runnerId'>,
  runId: string,
): boolean {
  if (!r.runId || r.runId === runId) return true;
  return r.runId === DENSE_JOIN_SCOPE && hub.placementOf(runId)?.runnerId === r.runnerId;
}

export const takesNoWork = (r: Pick<RunnerInfo, 'updateRequired' | 'draining'>): boolean =>
  r.updateRequired || r.draining;

/** What a runner said with `runner.update`. */
export interface RunnerUpdateReport {
  state: 'downloading' | 'draining' | 'updated' | 'rolled_back' | 'failed';
  version?: string;
  other?: string;
  detail?: string;
  at: string;
}

/**
 * How the hub learns what version a runner should run (M13.3i). `prepare` loads what `decide` needs for an organisation (its
 * policy and the deployment's rollout); `decide` must then answer at once. `undefined`: this runner is not steered.
 */
export interface RunnerUpdates {
  prepare?: (orgId: string) => Promise<void>;
  decide: (runner: {
    orgId: string;
    runnerId: string;
    kind: RunnerKind;
    version: string;
  }) => UpdateDecision | undefined;
}

/** What the hub says of a runner's lease on a run (`lease.renew`). */
export type LeaseView = 'held' | 'lapsed' | 'released';

export interface HubEvents {
  /** A runner connected: a new session, a resumed one, or a new one after a reset. */
  session: { runnerId: string; status: SessionStatus };
  /** A runner reported an agent's state. */
  'agent.status': { runnerId: string; agent: ProtocolAgent; at: string };
  /** A person on a runner's machine approved or declined a bundle digest the runner held a spawn for. */
  'consent.updated': { runnerId: string; digest: string; state: 'approved' | 'denied'; at: string };
  /** A runner reported where its update stands. */
  'runner.update': { runnerId: string } & RunnerUpdateReport;
  /**
   * A runner reported what an agent turn changed in its workspace. The hub has checked it against its own record: the agent
   * is one it asked this runner to start, for this run, in this runner's organisation.
   */
  'workspace.changes': { runnerId: string; orgId: string; changes: WorkspaceChanges };
}

/** Thrown when a runner is needed and is not connected (nor waiting to resume). */
export class RunnerUnavailableError extends Error {
  override name = 'RunnerUnavailableError';
}

const BUNDLE_LIMIT = 4096;
/** And how many bytes they hold together. The ones used longest ago go first; a spawn puts its own again. */
const BUNDLE_BYTES_LIMIT = 256 * 1024 * 1024;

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
  /** Where other replicas placed their runs. */
  private readonly remotePlacements = new Map<string, RunPlacement>();
  /** In the order they were last put or read. */
  private readonly bundles = new Map<string, { bytes: Buffer; runners: Set<string> }>();
  private bundleBytes = 0;
  private readonly guards = new Map<string, { opened: RunReplayGuard; received: RunReplayGuard }>();
  private readonly listeners = new Map<keyof HubEvents, Set<(v: never) => void>>();
  private readonly endpoints: Partial<Record<StreamEndpoint, HubEndpointHandler>>;
  private readonly broker: SecretBroker | undefined;
  /** Runs the engine decided are over or move elsewhere: the next `lease.renew` for them says `released`. */
  private readonly released = new Set<string>();
  /** The registry of runner states the engine reads. */
  readonly registry: RunnerRegistry;
  /** The run a runner was admitted for, by runner id. */
  private readonly scopes = new Map<string, string>();
  /** Relays the calls agents make to agents on other runners. */
  private readonly relay: AgentRelay;
  /** The version last announced to a runner, by runner id and session, so a refresh does not say it twice. */
  private readonly announced = new Map<string, string>();
  /** Snapshots being put back: the runner that was asked, and how its parts are read. By runner id. */
  private readonly restores = new Map<string, SnapshotOffer>();
  /** The other replicas, when there are some. */
  private fed: HubFederation | undefined;
  /**
   * The rescue channel (feature `rescue`): runners that cannot keep a WebSocket poll here. The desk holds their polls,
   * says "connect now" when the hub wants one of them, and lists them for a person. Per replica: a runner's poll reaches
   * whichever replica the load balancer picks, and that replica's list is the one that knows it.
   */
  readonly rescue: RescueDesk;
  /**
   * What other replicas' desks said of the runners that poll them, so any replica answers "reaching Krama through the
   * fallback". `at` is when it was last heard (this replica's clock); an entry not heard of for three holds is dropped.
   */
  private readonly remoteFallbacks = new Map<string, { fallback: RunnerFallback; at: number }>();

  constructor(private readonly o: RunnerHubOptions = {}) {
    this.broker = o.broker ?? (o.secrets ? new SecretBroker({ store: o.secrets }) : undefined);
    this.endpoints = { ...(o.endpoints ?? {}) };
    this.relay = new AgentRelay(this, {
      ...(o.relay ?? {}),
      ...(o.onError ? { onError: o.onError } : {}),
    });
    this.registry =
      o.registry ??
      new RunnerRegistry({
        ...(o.clock ? { clock: o.clock } : {}),
        ...(o.gracePolicy ? { policy: o.gracePolicy } : {}),
        session: (id) => this.sessionState(id),
        lease: (runnerId, runId) => this.leaseOf(runnerId, runId),
        runEnded: (runId) => this.releaseRun(runId),
        ...(o.onError ? { onError: o.onError } : {}),
      });
    this.rescue = new RescueDesk({
      ...(o.link?.clock ? { clock: o.link.clock } : {}),
      // A runner too old to connect is told the version to update to, as `update.available` would on the link.
      decide: (who, poll) => {
        const version = poll.runnerVersion ?? this.infos.get(who.runnerId)?.version;
        if (!version) return undefined;
        const d = this.decide(who.orgId, who.runnerId, who.kind, version);
        return d?.target && (d.notice.belowMinimum || d.reason === 'minimum')
          ? { do: 'update', version: d.target }
          : undefined;
      },
    });
    this.server = new LinkServer({
      // A session is kept for as long as the engine waits for the runner, so a runner back within the grace period resumes
      // where it stopped instead of starting over.
      sessionTtlMs: Math.max(5 * 60_000, this.registry.policy('').graceMs),
      ...(o.link ?? {}),
      features: [
        ...new Set([
          SPAWN_INPUTS_FEATURE,
          RELAY_AGENT_FEATURE,
          BUNDLE_FILES_FEATURE,
          ...(o.updates ? [UPDATE_POLICY_FEATURE] : []),
          BACKENDS_CHECK_FEATURE,
          WORKSPACE_CHANGES_FEATURE,
          RUN_SNAPSHOT_FEATURE,
          RESCUE_FEATURE,
          ...(o.link?.features ?? []),
        ]),
      ],
      update: (identity, hello) =>
        this.decide(identity.orgId, identity.runnerId, identity.kind, hello.runner.version)?.notice,
      replayGuards: (runnerId) => this.guardsOf(runnerId),
      handlers: {
        request: (session, req) => this.serveRequest(session, req.method, req.params),
        event: (session, evt) => {
          this.registry.touch(session.runnerId);
          if (evt.event === 'agent.status') {
            const value = { runnerId: session.runnerId, ...evt.data };
            this.emit('agent.status', value);
            this.fed?.event('agent.status', value);
          } else if (evt.event === 'consent.updated') {
            const value = { runnerId: session.runnerId, ...evt.data };
            this.emit('consent.updated', value);
            this.fed?.event('consent.updated', value);
          } else if (evt.event === 'runner.update') {
            const info = this.infos.get(session.runnerId);
            const report = evt.data as RunnerUpdateReport;
            if (info) {
              info.lastUpdate = report;
              info.draining = report.state === 'draining';
            }
            const value = { runnerId: session.runnerId, ...report };
            this.emit('runner.update', value);
            this.fed?.event('runner.update', value);
          } else if (evt.event === 'runner.capabilities') {
            const info = this.infos.get(session.runnerId);
            if (info) info.capabilities = evt.data.capabilities;
            this.registry.setUnattended(session.runnerId, evt.data.capabilities.acceptsUnattended);
          } else if (evt.event === 'workspace.changes') this.acceptChanges(session, evt.data);
        },
        stream: (session, stream) => void this.serveStream(session, stream),
      },
    });
    this.server.on('session', ({ session, status }) => {
      // Back on its WebSocket: no longer reaching the service through the fallback.
      this.rescue.connected(session.runnerId);
      // A runner that comes back without its old session lost what was in flight on it; one that resumes did not.
      const known = this.registry.get(session.runnerId);
      this.registry.report({
        runnerId: session.runnerId,
        orgId: session.identity.orgId,
        signal: status === 'resumed' || !known ? 'link_up' : 'session_reset',
        kind: session.identity.kind,
        unattended: session.hello.capabilities.acceptsUnattended,
      });
      const version = session.hello.runner.version;
      const update = this.decide(
        session.identity.orgId,
        session.runnerId,
        session.identity.kind,
        version,
      );
      const before = this.infos.get(session.runnerId);
      this.infos.set(session.runnerId, {
        runnerId: session.runnerId,
        orgId: session.identity.orgId,
        kind: session.identity.kind,
        capabilities: session.hello.capabilities,
        connected: true,
        sessionId: session.id,
        version,
        updateRequired: update?.notice.belowMinimum === true,
        draining: false,
        ...(update ? { update } : {}),
        ...(before?.lastUpdate ? { lastUpdate: before.lastUpdate } : {}),
        ...(this.scopes.has(session.runnerId) ? { runId: this.scopes.get(session.runnerId)! } : {}),
      });
      this.emit('session', { runnerId: session.runnerId, status });
      this.announceUpdate(session.runnerId);
      const entry = this.presenceOf(session);
      if (entry) this.fed?.up(entry, status);
    });
    this.server.on('down', ({ session }) => {
      if (this.server.session(session.runnerId) !== session) return;
      if (session.identity.kind !== 'inprocess') this.fed?.linkDown(session.runnerId, session.id);
      this.registry.report({
        runnerId: session.runnerId,
        orgId: session.identity.orgId,
        signal: 'link_down',
        kind: session.identity.kind,
        unattended:
          this.infos.get(session.runnerId)?.capabilities.acceptsUnattended ??
          session.hello.capabilities.acceptsUnattended,
      });
    });
    this.server.on('ended', ({ session }) => {
      const info = this.infos.get(session.runnerId);
      if (info?.sessionId === session.id) info.connected = false;
      if (session.identity.kind !== 'inprocess') this.fed?.gone(session.runnerId, session.id);
    });
    if (o.replicas) this.fed = new HubFederation(o.replicas, this.federationHost(), o.onError);
    // The desk is per replica (a poll reaches whichever one the load balancer picks): the others are told what it holds.
    this.rescue.on('change', ({ runnerId, entry }) =>
      this.fed?.event(FALLBACK_EVENT, {
        runnerId,
        fallback: entry ? fallbackOf(entry) : null,
      } satisfies FallbackNote),
    );
  }

  // ---- other replicas ----------------------------------------------------------------

  /** What this hub says of a runner session it holds. The server's own in-process runner is each replica's own and is never said. */
  private presenceOf(session: ServerSession): PresenceEntry | undefined {
    if (session.identity.kind === 'inprocess') return undefined;
    const runId = this.scopes.get(session.runnerId);
    const info = this.infos.get(session.runnerId);
    return {
      runnerId: session.runnerId,
      orgId: session.identity.orgId,
      kind: session.identity.kind,
      capabilities: session.hello.capabilities,
      sessionId: session.id,
      version: info?.version ?? session.hello.runner.version,
      updateRequired: info?.updateRequired ?? false,
      draining: info?.draining ?? false,
      ...(info?.update ? { update: info.update } : {}),
      ...(info?.lastUpdate ? { lastUpdate: info.lastUpdate } : {}),
      connected: session.connected,
      features: [...session.link.features],
      unattended: session.hello.capabilities.acceptsUnattended ?? false,
      ...(runId ? { runId } : {}),
    };
  }

  private federationHost(): import('./federation.js').FederationHost {
    return {
      localPresence: () =>
        [...this.infos.keys()]
          .map((id) => this.session(id))
          .filter((s): s is ServerSession => !!s)
          .map((s) => this.presenceOf(s))
          .filter((e): e is PresenceEntry => !!e),
      hasLocalSession: (runnerId) => this.session(runnerId) !== undefined,
      dropLocal: (runnerId) =>
        this.session(runnerId)?.close('replaced', 'the runner connected to another replica'),
      localRequest: (runnerId, method, params, options) =>
        this.sessionOf(runnerId).request(method as never, params as never, options),
      openLocalStream: (runnerId, spec) => this.sessionOf(runnerId).openStream(spec),
      serveForwarded: (who, stream) =>
        this.serveLocal({ runnerId: who.runnerId, orgId: who.orgId }, stream),
      answerLease: (runnerId, orgId, runId) => {
        const a = this.answerLease(runnerId, orgId, runId);
        return a.state === 'held' ? { state: 'held', ttlMs: a.ttlMs } : { state: 'released' };
      },
      remoteUp: (e, status) => {
        const known = this.registry.get(e.info.runnerId);
        if (e.info.connected)
          this.registry.report({
            runnerId: e.info.runnerId,
            orgId: e.info.orgId,
            signal:
              status === 'resumed' || status === 'known' || !known ? 'link_up' : 'session_reset',
            kind: e.info.kind,
            unattended: e.unattended,
          });
        if (e.info.connected)
          this.emit('session', {
            runnerId: e.info.runnerId,
            status: status === 'known' ? 'new' : status,
          });
      },
      remoteDown: (e) =>
        this.registry.report({
          runnerId: e.info.runnerId,
          orgId: e.info.orgId,
          signal: 'link_down',
          kind: e.info.kind,
          unattended: e.unattended,
        }),
      remoteGone: () => undefined,
      remoteEvent: (name, value) => {
        if (name === FALLBACK_EVENT) return this.noteRemoteFallback(value as FallbackNote);
        if (name === NUDGE_EVENT) {
          this.rescue.nudge((value as { runnerId: string }).runnerId);
          return;
        }
        const runnerId = (value as { runnerId?: string }).runnerId;
        if (runnerId) this.registry.touch(runnerId);
        // What a runner held elsewhere says of its update: kept with its record, so `takesNoWork` agrees on every replica.
        if (name === 'runner.update' && runnerId) {
          const held = this.fed?.remoteRunner(runnerId);
          const report = { ...(value as { runnerId?: string } & RunnerUpdateReport) };
          delete report.runnerId;
          if (held) {
            held.info.lastUpdate = report;
            held.info.draining = report.state === 'draining';
          }
        }
        this.emit(name as keyof HubEvents, value as never);
      },
      remoteRevoke: (runnerId, message) => void this.revokeLocal(runnerId, message),
      remotePlace: (runId, placement) => this.place(runId, placement, true),
      serveChanges: (who, changes) => this.acceptChangesFrom(who, changes),
      remoteRefresh: (orgId) =>
        void this.refreshUpdates(orgId, true).catch((e: unknown) => this.o.onError?.(e, 'updates')),
    };
  }

  /** The runner is held by another replica: it is not ours to serve, and its drops and returns are theirs to report. */
  private remote(runnerId: string): RemoteRunner | undefined {
    return this.session(runnerId) ? undefined : this.fed?.remoteRunner(runnerId);
  }

  // ---- runners -------------------------------------------------------------

  /** Takes a connection from a runner whose identity the transport established (its credential). */
  accept(transport: Transport, identity: RunnerIdentity): void {
    const prepare = this.o.updates?.prepare;
    if (!prepare || identity.kind !== 'client') return this.acceptPrepared(transport, identity);
    // What the version policy needs for this organisation is loaded before the runner's hello is read.
    const held: string[] = [];
    const stopHolding = transport.onMessage((text) => held.push(text));
    const go = () => {
      stopHolding();
      this.acceptPrepared(replaying(transport, held), identity);
    };
    prepare(identity.orgId).then(go, (e: unknown) => {
      this.o.onError?.(e, 'updates');
      go();
    });
  }

  private acceptPrepared(transport: Transport, identity: RunnerIdentity): void {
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

  // ---- versions ------------------------------------------------------------

  /** The decision for a runner of a user's machine; the server's own runner and hosted sandboxes are not steered. */
  private decide(
    orgId: string,
    runnerId: string,
    kind: RunnerKind,
    version: string,
  ): UpdateDecision | undefined {
    if (!this.o.updates || kind !== 'client') return undefined;
    try {
      return this.o.updates.decide({ orgId, runnerId, kind, version });
    } catch (e) {
      this.o.onError?.(e, 'updates');
      return undefined;
    }
  }

  /** Tells a connected runner which version it is wanted on, once per version and session. Never throws. */
  private announceUpdate(runnerId: string): void {
    const info = this.infos.get(runnerId);
    const d = info?.update;
    if (!info || !d?.target || !d.reason || !this.supports(runnerId, UPDATE_POLICY_FEATURE)) return;
    const key = `${info.sessionId}:${d.target}`;
    if (this.announced.get(runnerId) === key) return;
    this.announced.set(runnerId, key);
    this.request(runnerId, 'update.available', {
      version: d.target as never,
      channel: d.notice.channel,
      reason: d.reason,
    }).catch((e: unknown) => {
      this.announced.delete(runnerId);
      this.o.onError?.(e, 'update.available');
    });
  }

  /**
   * Decides again for every connected runner (of one organisation, or all): a policy or a rollout changed. A runner whose
   * target is new is told; one that became too old is restricted at once.
   */
  async refreshUpdates(orgId?: string, fromPeer = false): Promise<void> {
    const updates = this.o.updates;
    if (!updates) return;
    // The other replicas decide again for the runners they hold: the policy and the rollout are the deployment's.
    if (!fromPeer) this.fed?.refresh(orgId);
    const orgs = new Set(
      [...this.infos.values()].filter((i) => !orgId || i.orgId === orgId).map((i) => i.orgId),
    );
    for (const id of orgs) await updates.prepare?.(id);
    for (const info of this.infos.values()) {
      if (!orgs.has(info.orgId)) continue;
      const update = this.decide(info.orgId, info.runnerId, info.kind, info.version);
      if (update) info.update = update;
      else delete info.update;
      info.updateRequired = update?.notice.belowMinimum === true;
      if (this.session(info.runnerId)?.connected) this.announceUpdate(info.runnerId);
    }
    // Who takes no work now is part of what the others know of these runners.
    this.fed?.announce();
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

  /**
   * Ends a runner's link because its identity was revoked: the connection is closed with `revoked` (the runner may not
   * reconnect or resume), its session ends, and what this hub holds for it is dropped. Safe when it is not connected.
   * Returns whether there was a session to end.
   */
  revoke(runnerId: string, message = 'revoked'): boolean {
    // Every replica ends the link it may hold: the runner may be connected to any of them.
    this.fed?.revoke(runnerId, message);
    return this.revokeLocal(runnerId, message);
  }

  /** Ends this replica's link to the runner, if it holds one. */
  private revokeLocal(runnerId: string, message: string): boolean {
    // A runner that polls the rescue channel is told to stop as well.
    this.rescue.nudge(runnerId, { do: 'stop', reason: 'revoked', message: message.slice(0, 2000) });
    const s = this.session(runnerId);
    this.infos.delete(runnerId);
    if (!s) return false;
    s.close('revoked', message);
    return true;
  }

  /**
   * Takes a connection from a hosted sandbox that presents a join token. The token names the organisation, run and
   * runner; the runner is admitted as `hosted`, for that run only. A token that does not check closes the transport and
   * throws `JoinTokenError`.
   */
  acceptJoin(transport: Transport, token: string): RunnerIdentity & { runId: string } {
    try {
      if (!this.o.joinTokens) throw new JoinTokenError('malformed');
      // Tokens are checked by every replica but used up by one: a runner already held somewhere is not let in again.
      const scope = this.o.joinTokens.peek(token);
      if (this.runner(scope.runnerId)?.connected) throw new JoinTokenError('used');
      this.o.joinTokens.redeem(token);
      const identity: RunnerIdentity = {
        orgId: scope.orgId,
        runnerId: scope.runnerId,
        kind: 'hosted',
      };
      this.scopes.set(scope.runnerId, scope.runId);
      this.accept(transport, identity);
      return { ...identity, runId: scope.runId };
    } catch (e) {
      transport.close('join refused');
      throw e;
    }
  }

  /** Who a join token is for, without using it up (`undefined` when it does not check). */
  peekJoin(token: string): { orgId: string; runId: string; runnerId: string } | undefined {
    try {
      return this.o.joinTokens?.peek(token);
    } catch {
      return undefined;
    }
  }

  /** Resolves when the runner is connected. A runner already connected resolves at once. */
  whenConnected(
    runnerId: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<void> {
    if (this.runner(runnerId)?.connected) return Promise.resolve();
    // A runner on the rescue channel is told to connect now rather than at the end of its backoff, by whichever replica
    // holds its poll.
    if (!this.rescue.nudge(runnerId) && this.remoteFallbacks.has(runnerId))
      this.fed?.event(NUDGE_EVENT, { runnerId });
    return new Promise<void>((resolve, reject) => {
      const done = (fn: () => void) => {
        clearTimeout(timer);
        off();
        options.signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const off = this.on('session', (e) => {
        if (e.runnerId === runnerId) done(resolve);
      });
      const timer = setTimeout(
        () => done(() => reject(new RunnerUnavailableError(`Runner ${runnerId} did not connect`))),
        options.timeoutMs,
      );
      const onAbort = () => done(() => reject(new RunnerUnavailableError('Waiting was canceled')));
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Forgets what a released sandbox was admitted for, and its place in the registry of runner states. */
  forgetRunner(runnerId: string): void {
    this.scopes.delete(runnerId);
    // A released sandbox does not come back: its session ends (it may not resume) and the engine has no grace period to
    // wait out for it.
    this.revoke(runnerId, 'released');
    this.registry.forget(runnerId);
  }

  /** The runners the hub knows, connected or not. */
  runners(filter: { orgId?: string; connected?: boolean } = {}): RunnerInfo[] {
    // A runner held by another replica is listed as that replica reports it, unless this one holds it too.
    const local = [...this.infos.values()]
      .map((i) => ({ ...i, connected: this.session(i.runnerId)?.connected ?? false }))
      .filter((i) => i.connected || !this.fed?.remoteRunner(i.runnerId));
    const have = new Set(local.map((i) => i.runnerId));
    const remote = (this.fed?.remoteRunners() ?? [])
      .filter((r) => !have.has(r.info.runnerId))
      .map((r) => ({ ...r.info }));
    return [...local, ...remote].filter(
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
    const s = this.session(runnerId);
    if (s) return s.link.features.includes(feature);
    return this.fed?.remoteRunner(runnerId)?.features.includes(feature) ?? false;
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

  /** Sends a control request to a runner (through the replica that holds its socket, when it is not this one) and waits for the result. */
  async request<M extends ServerMethod>(
    runnerId: string,
    method: M,
    params: ParamsIn<M>,
    options: { deadlineMs?: number } = {},
  ): Promise<ResultOut<M>> {
    const s = this.session(runnerId);
    if (s) return s.request(method, params, options);
    if (this.remote(runnerId)) {
      try {
        return (await this.fed!.request(runnerId, method, params, options)) as ResultOut<M>;
      } catch (e) {
        if (e instanceof RelayError)
          throw new RunnerUnavailableError(`Runner ${runnerId} is not reachable: ${e.message}`);
        throw e;
      }
    }
    throw new RunnerUnavailableError(`Runner ${runnerId} is not connected`);
  }

  /**
   * Opens an A2A stream to an agent of a runner: on this hub's own link, or, for a runner another replica holds, over the
   * replicas' relay, as the same stream. A `replay: never` request is claimed here either way, so it is opened at most once.
   */
  openAgentStream(runnerId: string, spec: AgentOpenSpec): OutgoingStream {
    const s = this.session(runnerId);
    if (s) return s.openStream(spec);
    if (!this.remote(runnerId))
      throw new RunnerUnavailableError(`Runner ${runnerId} is not connected`);
    if (spec.replay === 'never' && !this.guardsOf(runnerId).opened.claim(spec.requestId))
      throw new ReplayRefusedError(spec.requestId);
    try {
      return this.fed!.openAgentStream(runnerId, spec);
    } catch (e) {
      if (spec.replay === 'never') this.guardsOf(runnerId).opened.release(spec.requestId);
      throw e;
    }
  }

  setEndpoint(endpoint: StreamEndpoint, handler: HubEndpointHandler | undefined): void {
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
  place(runId: string, placement: RunPlacement, fromPeer = false): void {
    if (fromPeer) {
      // Where another replica placed a run: good for browsing its workspaces, never for answering a runner's lease.
      this.remotePlacements.delete(runId);
      this.remotePlacements.set(runId, placement);
      if (this.remotePlacements.size > PLACEMENT_LIMIT)
        this.remotePlacements.delete(this.remotePlacements.keys().next().value!);
      return;
    }
    this.fed?.place(runId, placement);
    // A run placed (again) belongs to its runner: an earlier release was for the placement before.
    if (this.placements.get(runId)?.runnerId !== placement.runnerId) this.released.delete(runId);
    this.placements.delete(runId);
    this.placements.set(runId, placement);
    if (this.placements.size > PLACEMENT_LIMIT)
      this.placements.delete(this.placements.keys().next().value!);
  }

  placementOf(runId: string): RunPlacement | undefined {
    return this.placements.get(runId) ?? this.remotePlacements.get(runId);
  }

  /**
   * Every runner the hub knows holds part of a run: the one it was last placed on first, then each that runs one of its
   * agents. Placement is per agent (ADR-0035), so a run may be on several (an orchestrator hosted, a coder on a laptop).
   */
  placementsOf(runId: string): RunPlacement[] {
    const out = new Map<string, RunPlacement>();
    const first = this.placementOf(runId);
    if (first) out.set(first.runnerId, first);
    for (const b of this.bindings.values())
      if (b.runId === runId && !out.has(b.runnerId))
        out.set(b.runnerId, { runnerId: b.runnerId, orgId: b.orgId });
    return [...out.values()];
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
    let b = this.bundle(digest);
    if (!b) {
      this.bundles.set(digest, (b = { bytes: Buffer.from(bytes), runners: new Set() }));
      this.bundleBytes += b.bytes.length;
      for (const [old, { bytes: held }] of this.bundles) {
        if (this.bundles.size <= BUNDLE_LIMIT && this.bundleBytes <= BUNDLE_BYTES_LIMIT) break;
        if (old === digest) break;
        this.bundles.delete(old);
        this.bundleBytes -= held.length;
      }
    }
    b.runners.add(runnerId);
    return digest;
  }

  /** A bundle that is held, now the one used last. */
  private bundle(digest: string): { bytes: Buffer; runners: Set<string> } | undefined {
    const b = this.bundles.get(digest);
    if (b) {
      this.bundles.delete(digest);
      this.bundles.set(digest, b);
    }
    return b;
  }

  /**
   * Passes on a runner's report of a turn's changes, if the agent it names is one this hub started there for that run. The
   * record of the agent is the replica's that drives the run: a report that arrives on another replica goes there.
   */
  private acceptChanges(session: ServerSession, changes: WorkspaceChanges): void {
    const who = { runnerId: session.runnerId, orgId: session.identity.orgId };
    if (this.fed && !this.bindings.has(changes.agentInstanceId)) {
      this.fed.forwardChanges(who, changes).then(
        (sent) => {
          if (!sent) this.acceptChangesFrom(who, changes);
        },
        (e: unknown) => this.o.onError?.(e, 'hub:workspace.changes'),
      );
      return;
    }
    this.acceptChangesFrom(who, changes);
  }

  private acceptChangesFrom(
    session: { runnerId: string; orgId: string },
    changes: WorkspaceChanges,
  ): void {
    const b = this.bindings.get(changes.agentInstanceId);
    if (
      !b ||
      b.runnerId !== session.runnerId ||
      b.orgId !== session.orgId ||
      b.runId !== changes.runId
    ) {
      this.o.onError?.(
        new Error(
          `workspace changes for an agent this runner was not asked to start: ${changes.agentInstanceId}`,
        ),
        'hub:workspace.changes',
      );
      return;
    }
    this.emit('workspace.changes', {
      runnerId: session.runnerId,
      orgId: session.orgId,
      changes,
    });
  }

  // ---- snapshots ------------------------------------------------------------

  /**
   * Lets one runner fetch the parts of one snapshot (`snapshot.fetch`) while it puts a run back. Returns the function
   * that ends it. A runner has one offer at a time: a new one replaces the one before.
   */
  offerSnapshot(runnerId: string, offer: SnapshotOffer): () => void {
    this.restores.set(runnerId, offer);
    return () => {
      if (this.restores.get(runnerId) === offer) this.restores.delete(runnerId);
    };
  }

  // ---- what runners ask ------------------------------------------------------

  private async serveRequest(
    session: ServerSession,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    // A runner older than the minimum is connected only to update: it is given nothing to work with.
    if (
      (method === 'bundle.fetch' || method === 'secret.request') &&
      this.infos.get(session.runnerId)?.updateRequired
    )
      throw new ControlFailure({
        code: 'forbidden',
        message: 'This runner is older than the minimum version. It must update first.',
        retryable: false,
      });
    switch (method) {
      case 'bundle.fetch': {
        const p = params as { digest: string; offset: number; maxBytes: number };
        const b = this.bundle(p.digest);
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
      case 'snapshot.fetch': {
        const p = params as {
          runId: string;
          snapshotId: string;
          part: string;
          offset: number;
          maxBytes: number;
        };
        // Answered only to the runner that was asked to put this snapshot of this run back, of the same organisation.
        const offer = this.restores.get(session.runnerId);
        const part = offer?.parts.find((x) => x.id === p.part);
        if (
          !offer ||
          !part ||
          offer.runId !== p.runId ||
          offer.snapshotId !== p.snapshotId ||
          offer.orgId !== session.identity.orgId
        )
          throw new ControlFailure({
            code: 'not_found',
            message: 'No such snapshot part for this runner',
            retryable: false,
          });
        const end = Math.min(part.sizeBytes, p.offset + p.maxBytes) - 1;
        const data =
          end >= p.offset ? await offer.read(part, { start: p.offset, end }) : new Uint8Array();
        if (!data)
          throw new ControlFailure({
            code: 'not_found',
            message: 'The snapshot part is no longer in storage',
            retryable: false,
          });
        return {
          sizeBytes: part.sizeBytes,
          offset: p.offset,
          data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'),
          eof: p.offset + data.byteLength >= part.sizeBytes,
        };
      }
      case 'lease.renew': {
        const p = params as { runIds: string[] };
        const orgId = session.identity.orgId;
        const leases = await Promise.all(
          p.runIds.map(async (runId) => {
            // A run another replica drives is answered there, from its record of where it placed the run.
            const a = this.placementFor(session.runnerId, runId)
              ? this.answerLease(session.runnerId, orgId, runId)
              : ((await this.fed?.leaseOf(session.runnerId, orgId, runId)) ??
                this.answerLease(session.runnerId, orgId, runId));
            return a.state === 'held'
              ? { runId, state: 'held' as const, ttlMs: a.ttlMs }
              : { runId, state: 'released' as const };
          }),
        );
        return { leases };
      }
      default:
        throw new ControlFailure({ code: 'method_not_found', message: method, retryable: false });
    }
  }

  get leaseTtlMs(): number {
    return this.o.leaseTtlMs ?? 10 * 60_000;
  }

  /**
   * How long a runner's lease on a run lasts without a renewal: as long as the grace period the engine waits for that runner,
   * so the runner stops accepting new calls for the run just when the engine gives up waiting. A runner the registry does not
   * know yet gets the default.
   */
  leaseTtlFor(runnerId: string): number {
    return this.o.leaseTtlMs ?? this.registry.get(runnerId)?.graceMs ?? this.leaseTtlMs;
  }

  /**
   * Where the hub's records say a run is, as one runner asks: on that runner while it holds agents of the run, else
   * wherever the run was last placed. Placement is per agent (ADR-0035), so a run may be on several runners at once
   * (an orchestrator hosted, its coding agents on a laptop), and each of them holds it.
   */
  private placementFor(runnerId: string, runId: string): RunPlacement | undefined {
    for (const b of this.bindings.values())
      if (b.runId === runId && b.runnerId === runnerId)
        return { runnerId: b.runnerId, orgId: b.orgId };
    return this.placements.get(runId);
  }

  /**
   * The answer to a runner asking whether it still holds a run. Ownership is the hub's own record of where the run's
   * agents were placed; the run is `released` only when it was placed elsewhere or the engine said it is over or moves
   * (`releaseRun`), never because the runner was quiet.
   */
  answerLease(runnerId: string, orgId: string, runId: string): ReturnType<typeof decideLease> {
    return decideLease({
      runId,
      runnerId,
      orgId,
      placement: this.placementFor(runnerId, runId),
      released: this.released.has(runId),
      graceMs: this.leaseTtlFor(runnerId),
    });
  }

  /**
   * The engine decided this run is over, or that its remaining work moves to another runner: the runner that asks next is told
   * to release it and stops its agents.
   */
  releaseRun(runId: string): void {
    this.released.add(runId);
    if (this.released.size > PLACEMENT_LIMIT)
      this.released.delete(this.released.values().next().value!);
  }

  /**
   * The runs this hub knows a runner holds agents of (or was last placed on), with its lease on each, for an
   * administrator. Only what this replica knows: a run another replica placed is not listed.
   */
  runsOf(runnerId: string): { runId: string; lease: LeaseView }[] {
    const ids = new Set<string>();
    for (const b of this.bindings.values()) if (b.runnerId === runnerId) ids.add(b.runId);
    for (const [runId, p] of this.placements) if (p.runnerId === runnerId) ids.add(runId);
    const out: { runId: string; lease: LeaseView }[] = [];
    for (const runId of [...ids].sort()) {
      const lease = this.leaseOf(runnerId, runId);
      if (lease) out.push({ runId, lease });
    }
    return out;
  }

  /** What an admin sees of a runner's lease on a run. */
  leaseOf(runnerId: string, runId: string): LeaseView | undefined {
    const p = this.placementFor(runnerId, runId);
    if (!p) return undefined;
    if (p.runnerId !== runnerId || this.released.has(runId)) return 'released';
    const s = this.registry.get(runnerId);
    return s?.state === 'disconnected' && this.registry.now() - s.since >= s.graceMs
      ? 'lapsed'
      : 'held';
  }

  private sessionState(runnerId: string): RunnerStatus['session'] {
    const s = this.server.session(runnerId);
    if (!s || s.ended) {
      const r = this.fed?.remoteRunner(runnerId);
      return r ? (r.info.connected ? 'active' : 'resumable') : 'ended';
    }
    return s.connected ? 'active' : 'resumable';
  }

  /**
   * An agent's call through a stand-in, checked against the hub's own record: to an endpoint of the control plane, which
   * is handed to its handler, or to an agent on another runner, which is relayed.
   */
  private async serveStream(
    session: ServerSession,
    stream: IncomingStream & { open: EndpointStreamOpen | RelayStreamOpen },
  ): Promise<void> {
    const open = stream.open;
    // An agent this hub never started: its run may be driven by another replica, which holds the record of it.
    if (this.fed && !this.bindings.has(open.binding.agentInstanceId)) {
      const who = {
        runnerId: session.runnerId,
        orgId: session.identity.orgId,
        kind: session.identity.kind,
      };
      try {
        if (await this.fed.forwardEndpointStream(who, stream)) return;
      } catch (e) {
        this.o.onError?.(e, 'forward-stream');
      }
    }
    return this.serveLocal({ runnerId: session.runnerId, orgId: session.identity.orgId }, stream);
  }

  /** What an agent's call is: to an endpoint of the control plane, or to an agent on another runner (relayed). */
  private async serveLocal(
    session: { runnerId: string; orgId: string },
    stream: IncomingStream & { open: EndpointStreamOpen | RelayStreamOpen },
  ): Promise<void> {
    if (stream.open.target.kind === 'agent')
      return this.relay
        .serve(session, stream as IncomingStream & { open: RelayStreamOpen })
        .catch((e: unknown) => {
          this.o.onError?.(e, 'relay');
          stream.abort('internal', { message: 'the control plane could not relay the call' });
        });
    return this.serveEndpoint(session, stream as IncomingStream & { open: EndpointStreamOpen });
  }

  /** Serves an agent's call from the hub's own record of the agents it started: the caller is the runner named. */
  private async serveEndpoint(
    session: { runnerId: string; orgId: string },
    stream: IncomingStream & { open: EndpointStreamOpen },
  ): Promise<void> {
    const open = stream.open;
    const b = this.bindings.get(open.binding.agentInstanceId);
    const mine =
      b && !b.stopped && b.runnerId === session.runnerId && b.orgId === session.orgId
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

  /**
   * A runner that reaches the service only through the rescue channel, as a person should see it (the web app's
   * "reaching Krama through the fallback"). `undefined` while it is connected, or not polling.
   */
  fallback(runnerId: string): RunnerFallback | undefined {
    // Connected here or on another replica: not on the fallback, whatever a desk still remembers.
    if (this.session(runnerId)?.connected || this.fed?.remoteRunner(runnerId)?.info.connected)
      return undefined;
    const e = this.rescue.entry(runnerId);
    if (e) return fallbackOf(e);
    // Polling another replica: listed as that replica said.
    const r = this.remoteFallbacks.get(runnerId);
    if (!r) return undefined;
    if (this.clock() - r.at > REMOTE_FALLBACK_TTL_MS) {
      this.remoteFallbacks.delete(runnerId);
      return undefined;
    }
    return r.fallback;
  }

  private noteRemoteFallback(n: FallbackNote): void {
    if (!n || typeof n.runnerId !== 'string') return;
    if (n.fallback)
      this.remoteFallbacks.set(n.runnerId, { fallback: n.fallback, at: this.clock() });
    else this.remoteFallbacks.delete(n.runnerId);
    if (this.remoteFallbacks.size > PLACEMENT_LIMIT)
      this.remoteFallbacks.delete(this.remoteFallbacks.keys().next().value!);
  }

  /** Milliseconds, on the clock the link runs on (tests move it by hand). */
  private clock(): number {
    return this.o.link?.clock?.now() ?? Date.now();
  }

  /** Closes every runner connection (they may come back) and ends their sessions. */
  close(): void {
    this.rescue.close();
    this.fed?.close();
    this.server.close();
  }
}
