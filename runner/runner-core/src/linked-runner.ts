import { createHash } from 'node:crypto';
import { Agent, fetch as undiciFetch } from 'undici';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeDefinition, RuntimeSpawnSpec, SecretSource } from '@kramahq/agent-runtime';
import {
  ControlFailure,
  FeatureOffError,
  LinkClosedError,
  OutcomeUnknownError,
  ReplayRefusedError,
  RunnerLink,
  StreamAbortedError,
  type Clock,
  type Connector,
  type IncomingStream,
  type RunnerLinkOptions,
  type RunnerRescueOptions,
} from '@kramahq/runner-link';
import {
  AGENT_FILES_DIR,
  agentFiles,
  BACKENDS_CHECK_FEATURE,
  BUNDLE_FILES_FEATURE,
  agentBlockRefusal,
  namedAgentFiles,
  OVERLAY_ALLOW_ALL,
  RELAY_AGENT_FEATURE,
  RUN_SNAPSHOT_FEATURE,
  SPAWN_INPUTS_FEATURE,
  UPDATE_POLICY_FEATURE,
  WORKSPACE_CHANGES_FEATURE,
  narrowOverlayAllow,
  overlayConfigViolations,
  type AgentFile,
  type AgentStreamOpen,
  type ControlErrorCode,
  type ReleaseChannel,
  type RunnerAgent as ProtocolAgent,
  type SnapshotPart,
  type SpawnParams,
  type UpdateNotice,
  type UploadNotice,
  type WorkspaceChangesInput,
  uploadNotice,
  uploadNoticeText,
} from '@kramahq/runner-protocol';
import {
  StateScanner,
  classifyTurnStart,
  type ObservedState,
  type TurnHandle,
} from './changes/index.js';
import { RunnerError } from './errors.js';
import { ConsentGate, type BundleFacts } from './consent-gate.js';
import type { ConsentStore } from './consent.js';
import { toLocalPolicy, type PolicyFile, type PolicyStore } from './local-policy.js';
import type { LocalPolicy } from './policy.js';
import { publishAsIs } from './publish.js';
import { LeaseKeeper } from './leases.js';
import { KeepAwake } from './keep-awake.js';
import { WorkspaceFiles, workspaceIdOf } from './workspaces.js';
import { RunSnapshots } from './snapshots.js';
import { RunnerCore, type RunnerAgent, type RunnerCoreOptions } from './runner-core.js';
import { BrokeredSecrets, SecretMask, maskingPublish } from './secrets.js';
import {
  AgentCallError,
  UpstreamUnavailableError,
  type AgentCallRequest,
  type AgentStatusEvent,
  type EndpointRequest,
  type EndpointResponse,
  type Upstream,
} from './upstream.js';

/**
 * What a runner is started from, as the control plane serves it with `bundle.fetch`. A bundle is JSON; its digest is the
 * sha256 of these exact bytes. A local bundle (the in-process runner) may name the agent's own directory on this machine.
 */
export interface AgentBundle {
  definition: RuntimeDefinition;
  /** `files`: the instruction and skill files `json` names (`bundle.files`). They are part of the digest. */
  baseConfig?: { json: Record<string, unknown>; files?: AgentFile[] } | { dir: string };
}

/** The configuration an agent of a bundle is started with: its own, or what its definition says for every wrapper. */
const configOf = (b: AgentBundle): Record<string, unknown> =>
  (b.baseConfig && 'json' in b.baseConfig ? b.baseConfig.json : b.definition.backend.common) ?? {};

export const bundleDigestOf = (bytes: Uint8Array): `sha256:${string}` =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/**
 * The runner core's upstream over the runner link: a stand-in's request becomes an HTTP stream to the named endpoint,
 * with the runner's statement of who is calling, and an agent's status becomes an `agent.status` event.
 */
export class LinkUpstream implements Upstream {
  private link: RunnerLink | undefined;
  private readonly listeners = new Set<(available: boolean) => void>();
  private up = false;

  constructor(private readonly describe: (event: AgentStatusEvent) => ProtocolAgent | undefined) {}

  /** @internal */
  attach(link: RunnerLink): void {
    this.link = link;
    link.on('state', (s) => this.set(s === 'connected'));
  }

  private set(up: boolean): void {
    if (up === this.up) return;
    this.up = up;
    for (const l of [...this.listeners]) l(up);
  }

  get available(): boolean {
    return this.up;
  }

  /** Whether the control plane turned the feature on in this session; `undefined` until there is one. */
  get changesSupported(): boolean | undefined {
    const session = this.link?.session;
    return session ? session.features.includes(WORKSPACE_CHANGES_FEATURE) : undefined;
  }

  async workspaceChanges(event: WorkspaceChangesInput): Promise<void> {
    if (!this.link || !this.up) throw new UpstreamUnavailableError();
    await this.link.emit('workspace.changes', event);
  }

  onAvailability(listener: (available: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async request(req: EndpointRequest, signal?: AbortSignal): Promise<EndpointResponse> {
    const link = this.link;
    if (!link || !this.up) throw new UpstreamUnavailableError();
    let stream;
    try {
      stream = link.openStream({
        target: { kind: 'endpoint', endpoint: req.endpoint },
        binding: req.binding as never,
        method: req.method,
        path: req.path,
        headers: req.headers,
        requestId: req.requestId,
        replay: req.replay,
        noBody: req.body.length === 0,
      });
    } catch (e) {
      if (e instanceof LinkClosedError) throw new UpstreamUnavailableError(e.message);
      throw e;
    }
    const onAbort = () => stream.abort('canceled');
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (req.body.length) {
        await stream.write(req.body);
        await stream.end();
      }
      const res = await stream.response;
      return { status: res.status, headers: res.headers, body: res.body };
    } catch (e) {
      // Never written to any connection: certainly not sent, so the core may send it again.
      if (e instanceof OutcomeUnknownError && !e.uncertain)
        throw new UpstreamUnavailableError(e.message);
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * An agent's call to an agent on another runner: one stream to the control plane whose target is the called agent
   * and whose binding is the calling one (`relay.agent`). What the link says of a failure becomes what the calling
   * agent is told: not delivered, uncertain, or already sent.
   */
  async call(req: AgentCallRequest, signal?: AbortSignal): Promise<EndpointResponse> {
    const link = this.link;
    if (!link || !this.up) throw new UpstreamUnavailableError();
    const never = req.replay === 'never';
    let stream;
    try {
      stream = link.openStream({
        target: { kind: 'agent', agentInstanceId: req.agentInstanceId as never },
        binding: req.binding as never,
        method: req.method,
        path: req.path,
        headers: req.headers,
        requestId: req.requestId,
        replay: req.replay,
        noBody: req.body.length === 0,
      });
    } catch (e) {
      if (e instanceof LinkClosedError) throw new UpstreamUnavailableError(e.message);
      if (e instanceof ReplayRefusedError)
        throw new AgentCallError(
          'duplicate',
          'duplicate_request',
          'This message was already sent to the other agent once.',
        );
      if (e instanceof FeatureOffError)
        throw new AgentCallError(
          'not_delivered',
          'not_allowed',
          'Krama does not relay calls between runners on this connection.',
        );
      throw e;
    }
    let canceled = false;
    const onAbort = () => {
      canceled = true;
      stream.abort('canceled');
    };
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    void stream.done.then(
      () => signal?.removeEventListener('abort', onAbort),
      () => signal?.removeEventListener('abort', onAbort),
    );
    const failure = (e: unknown): unknown => {
      if (canceled) return e;
      // Never written to any connection: certainly not sent, so the core may send it again.
      if (e instanceof OutcomeUnknownError)
        return e.uncertain
          ? new AgentCallError(
              never ? 'uncertain' : 'failed',
              'stream_lost',
              'The connection to Krama was reset while the other agent was being called.',
            )
          : new UpstreamUnavailableError(e.message);
      if (e instanceof StreamAbortedError)
        return new AgentCallError(
          e.dispatched === false ? 'not_delivered' : never ? 'uncertain' : 'failed',
          e.code,
          e.byPeer && e.message && !e.message.startsWith('stream aborted')
            ? e.message
            : `The call to the other agent was aborted (${e.code}).`,
        );
      return e;
    };
    try {
      if (req.body.length) {
        await stream.write(req.body);
        await stream.end();
      }
      const res = await stream.response;
      return { status: res.status, headers: res.headers, body: res.body };
    } catch (e) {
      throw failure(e);
    }
  }

  async event(event: AgentStatusEvent): Promise<void> {
    const agent = this.describe(event);
    if (!agent || !this.link || !this.up) throw new UpstreamUnavailableError();
    await this.link.emit('agent.status', { agent, at: event.at });
  }
}

/**
 * What the program around a runner does about updates (M13.3i). Given, the runner offers the feature `update.policy`: the
 * control plane's policy reaches `notice`, and `update.available` is answered by `available`. The runner core only carries
 * the messages and stops taking new runs while it drains; fetching and checking the update is the program's business.
 */
export interface UpdateHooks {
  notice?: (notice: UpdateNotice | undefined) => void;
  available: (req: {
    version: string;
    channel: ReleaseChannel;
    reason: string;
  }) => Promise<{ state: 'accepted' | 'current' | 'declined'; detail?: string }>;
}

type BackendCapability = RunnerLinkOptions['capabilities']['backends'][number];

/**
 * What the program around a runner knows about the machine's backends. `ids` absent: all of them. `install` is passed on
 * only by a runner that is not on a person's machine. `models`: ask the providers for their models again.
 */
export interface BackendHooks {
  check: (
    ids: string[] | undefined,
    o: { install: boolean; models: boolean },
  ) => Promise<BackendCapability[]>;
}

export interface LinkedRunnerOptions extends Omit<RunnerCoreOptions, 'upstream'> {
  connect: Connector;
  runner: RunnerLinkOptions['runner'];
  capabilities: RunnerLinkOptions['capabilities'];
  clock?: Clock;
  /**
   * The overlay keys this machine lets a control plane set, as dotted paths (`*`: everything not denied). The deny-list
   * of dangerous keys is applied whatever this says; this list can only narrow what the control plane may set.
   */
  overlayAllow?: readonly string[];
  /**
   * What this machine decides for itself: its policy file and its consent store. Give both for a runner on a person's
   * machine (kind `client`): backends, folders, MCP servers, the overlay allow-list and unattended runs then come from
   * the policy, and a bundle runs only once its digest is approved here or its source is trusted. The control plane has
   * no way to read or change either. Without them (the in-process runner of a local install) nothing is asked.
   */
  local?: { policy: PolicyStore; consent: ConsentStore; machine?: string };
  /** Waits between attempts to connect. */
  backoff?: RunnerLinkOptions['backoff'];
  /**
   * Keeps the machine awake while an agent runs, as the policy says. With `local` one is made from the policy (the
   * operating system's own inhibitor, released when the runner ends); a test or an embedding can give its own or `false`.
   */
  keepAwake?: KeepAwake | false;
  /** Self-update (M13.3i). */
  updates?: UpdateHooks;
  /** Looks at the backends of this machine. Given, the runner offers `backends.check` and answers it with this. */
  backends?: BackendHooks;
  /**
   * The rescue channel (feature `rescue`): how to poll the control plane when the WebSocket cannot be established or
   * kept. An `update` directive goes to `updates.available` unless `onUpdate` is given.
   */
  rescue?: RunnerRescueOptions;
  /** A run's lease was renewed, lapsed or released by the control plane. */
  onLease?: (e: { runId: string; state: 'renewed' | 'lapsed' | 'released' }) => void;
  /**
   * The home directory of the account the wrappers run as, where a backend's session folders are looked for when a run
   * is saved (`run.snapshot`). Default: this process's.
   */
  home?: string;
}

interface Placed {
  /** The run it was started for and the backend it runs, kept after it stops (a snapshot asks for them). */
  runId: string;
  backend: string;
  digest: string;
  /** The references its spawn named, asked of the broker again when it restarts (hosted runners). */
  secretRefs: string[];
  restarts: number;
  /** The port it last listened on, asked for again when the same instance is started afresh. */
  port?: number;
}

const BUNDLE_MAX = 64 * 1024 * 1024;

/**
 * A runner: the runner core on one end of the runner link (ADR-0035). It answers the control plane's requests (spawn,
 * stop, restart, list, release), forwards its A2A streams to the agents it started for the run they name, and sends the
 * agents' calls to the control plane through their stand-ins. The in-process runner of a local install is one of these
 * over the in-memory transport; a runner on a user's machine is the same over a WebSocket.
 */
export class LinkedRunner {
  readonly core: RunnerCore;
  readonly link: RunnerLink;
  private readonly upstream: LinkUpstream;
  private readonly placed = new Map<string, Placed>();
  private readonly overlayAllow: string[];
  private readonly brokered = new BrokeredSecrets();
  private readonly hosted: boolean;
  /** A runner on a person's machine: only that machine's own policy lets an agent run unsandboxed. */
  private readonly personal: boolean;
  /** Every secret value this runner has held. They are masked in whatever leaves it. */
  readonly mask = new SecretMask();
  private readonly leases: LeaseKeeper;
  private readonly files: WorkspaceFiles;
  private readonly snapshots: RunSnapshots;
  private readonly local: LinkedRunnerOptions['local'];
  private readonly consentGate: ConsentGate | undefined;
  private capabilities: RunnerLinkOptions['capabilities'];
  /** Digests this runner held a spawn for and has not yet told the control plane the answer to. */
  private readonly held = new Set<string>();
  private readonly stops: (() => void)[] = [];
  private readonly awake: KeepAwake | undefined;
  private awakeTimer: ReturnType<typeof setInterval> | undefined;
  private readonly updates: UpdateHooks | undefined;
  private readonly backendHooks: BackendHooks | undefined;
  private draining = false;
  private localPolicyOf: PolicyFile | undefined;
  private localPolicy: LocalPolicy = {};

  private readonly onError: LinkedRunnerOptions['onError'];

  constructor(o: LinkedRunnerOptions) {
    this.onError = o.onError;
    this.local = o.local;
    this.updates = o.updates;
    this.backendHooks = o.backends;
    if (o.local)
      this.consentGate = new ConsentGate({
        policy: o.local.policy,
        consent: o.local.consent,
        ...(o.local.machine ? { machine: o.local.machine } : {}),
      });
    const awake =
      o.keepAwake === false
        ? undefined
        : (o.keepAwake ??
          (o.local
            ? new KeepAwake({
                mode: o.local.policy.policy.keepAwake,
                onlyOnMains: o.local.policy.policy.keepAwakeOnlyOnMains,
                onChange: () => this.announceCapabilities(),
              })
            : undefined));
    this.awake = awake;
    this.capabilities = o.local
      ? {
          ...o.capabilities,
          acceptsUnattended: o.local.policy.policy.acceptUnattended,
          ...(awake ? { keepAwake: awake.status() } : {}),
        }
      : o.capabilities;
    this.overlayAllow = narrowOverlayAllow(o.overlayAllow ?? OVERLAY_ALLOW_ALL);
    this.hosted = o.runner.kind === 'hosted';
    this.personal = o.runner.kind === 'client';
    this.upstream = new LinkUpstream((e) => this.describeEvent(e));
    // A hosted runner gets values from the control plane's broker, for one spawn at a time; any other runner resolves
    // the references itself, where it runs, and is never sent a value.
    const local = o.runtime.secrets;
    const secrets: SecretSource = {
      resolve: async (ref) => {
        const v = this.hosted ? this.brokered.get(ref) : await local.resolve(ref);
        this.mask.add(v);
        return v;
      },
    };
    this.core = new RunnerCore({
      ...o,
      ...(o.local ? { policy: () => this.currentLocalPolicy() } : {}),
      // What this machine allows to be uploaded comes from its own policy file (`uploads.maxFileBytes`), read each time.
      ...(o.local
        ? {
            changes: {
              ...(o.changes ?? {}),
              policy: {
                ...(o.changes?.policy ?? {}),
                maxFileBytes: () => {
                  const own = o.changes?.policy?.maxFileBytes;
                  const set = typeof own === 'function' ? own() : own;
                  return Math.min(o.local!.policy.policy.uploads.maxFileBytes, set ?? Infinity);
                },
              },
            },
          }
        : {}),
      runtime: { ...o.runtime, secrets },
      publish: maskingPublish(this.mask, o.publish ?? publishAsIs),
      upstream: this.upstream,
    });
    this.files = new WorkspaceFiles({
      root: this.core.runtime.workspaceRoot,
      agentsOf: (runId) =>
        this.core
          .list({})
          .filter((a) => a.runId === runId)
          .map((a) => ({ id: a.id, workspacePath: a.workspace?.path })),
    });
    this.snapshots = new RunSnapshots({
      stagingDir: join(o.runtime.dataDir, 'snapshots'),
      workspaceRoot: this.core.runtime.workspaceRoot,
      agentsDir: join(o.runtime.dataDir, 'agents'),
      home: o.home ?? homedir(),
      sessionPaths: (backend) => o.runtime.catalog.get(backend)?.sessionState?.paths,
    });
    this.leases = new LeaseKeeper({
      ...(o.clock ? { clock: o.clock } : {}),
      renew: async (runIds, deadlineMs) =>
        (await this.link.request('lease.renew', { runIds: runIds as never }, { deadlineMs }))
          .leases,
      release: async (runId) => {
        for (const id of await this.core.releaseRun(runId)) this.placed.delete(id);
      },
      hasAgents: (runId) => this.core.list().some((a) => a.runId === runId),
      ...(o.onLease ? { onChange: o.onLease } : {}),
      ...(o.onError ? { onError: o.onError } : {}),
    });
    this.link = new RunnerLink({
      connect: o.connect,
      runner: o.runner,
      capabilities: this.capabilities,
      // Saving a run hands its files to the control plane: only a sandbox the service runs offers it, never a
      // person's own machine.
      features: [
        SPAWN_INPUTS_FEATURE,
        RELAY_AGENT_FEATURE,
        BUNDLE_FILES_FEATURE,
        ...(o.updates ? [UPDATE_POLICY_FEATURE] : []),
        ...(o.backends ? [BACKENDS_CHECK_FEATURE] : []),
        ...(this.core.changeLimits ? [WORKSPACE_CHANGES_FEATURE] : []),
        ...(this.hosted ? [RUN_SNAPSHOT_FEATURE] : []),
      ],
      ...(o.clock ? { clock: o.clock } : {}),
      ...(o.backoff ? { backoff: o.backoff } : {}),
      ...(o.rescue ? { rescue: this.rescueOptions(o.rescue, o.updates) } : {}),
      handlers: {
        request: (req) =>
          this.serve(req.method, req.params as never).finally(() => this.syncAwake()),
        stream: (s) => void this.forwardToAgent(s),
      },
    });
    this.upstream.attach(this.link);
    this.link.on('session', (s) => {
      if (s.update) this.updateChannel = s.update.channel;
    });
    if (o.updates?.notice) {
      const notice = o.updates.notice;
      this.link.on('session', (s) => notice(s.update));
    }
    // After a drop, or a long sleep, the control plane is asked at once whether the runs are still this runner's.
    this.link.on('state', (st) => {
      if (st === 'connected') {
        void this.leases.renewNow();
        void this.announceConsent();
      }
    });
    if (o.local) this.watchLocal(o.local);
  }

  /** The policy file as `LocalPolicy`, the same object while the file is the same (its folders are resolved once). */
  private currentLocalPolicy(): LocalPolicy {
    const p = this.local!.policy.policy;
    if (p !== this.localPolicyOf) {
      this.localPolicyOf = p;
      this.localPolicy = toLocalPolicy(p);
    }
    return this.local!.policy.state().error ? { allowedBackends: [] } : this.localPolicy;
  }

  /**
   * An approval or refusal made on this machine (by `krama runner approve`, in another process) is told to the control
   * plane so it can start the spawn that was held; a change to the policy that decides unattended runs is told too.
   */
  private watchLocal(local: NonNullable<LinkedRunnerOptions['local']>): void {
    this.stops.push(
      local.consent.onChange(({ digest }) => {
        if (this.held.has(digest)) void this.announceConsent();
      }),
      local.policy.onChange(() => {
        const p = local.policy.policy;
        this.awake?.setPolicy(p.keepAwake, p.keepAwakeOnlyOnMains);
        this.announceCapabilities();
      }),
    );
  }

  /** Tells the control plane what this machine accepts and how it is kept awake, when either changed. */
  private announceCapabilities(): void {
    const local = this.local;
    if (!local) return;
    const accepts = local.policy.policy.acceptUnattended;
    const keepAwake = this.awake?.status();
    const was = this.capabilities;
    if (
      accepts === was.acceptsUnattended &&
      JSON.stringify(keepAwake) === JSON.stringify(was.keepAwake)
    )
      return;
    this.capabilities = { ...was, acceptsUnattended: accepts, keepAwake: keepAwake! };
    if (!keepAwake) delete this.capabilities.keepAwake;
    void this.link
      .emit('runner.capabilities', {
        capabilities: this.capabilities as never,
        at: new Date().toISOString(),
      })
      .catch(() => undefined);
  }

  /** Whether any agent is running now: the machine is needed awake exactly then. */
  private syncAwake(): void {
    if (!this.awake) return;
    void this.awake
      .update(this.core.list().some((a) => a.status !== 'stopped'))
      .catch(() => undefined);
  }

  /** Tells the control plane what was decided about the digests it was told to wait for. */
  private async announceConsent(): Promise<void> {
    const c = this.local?.consent;
    if (!c) return;
    for (const digest of [...this.held]) {
      const state = c.isApproved(digest) ? 'approved' : c.isDenied(digest) ? 'denied' : undefined;
      if (!state) continue;
      try {
        await this.link.emit('consent.updated', {
          digest: digest as `sha256:${string}`,
          state,
          at: new Date().toISOString(),
        });
        this.held.delete(digest);
      } catch {
        return; // not connected: it is sent again when the link is back
      }
    }
  }

  /**
   * Stops taking new runs (a spawn is refused, `unavailable`, and the control plane places the work elsewhere or waits), then
   * waits for the agents that are working to finish, up to `windowMs`. Resolves with how many were still working.
   */
  async drain(windowMs: number, pollMs = 500): Promise<number> {
    this.draining = true;
    const working = () =>
      this.core.list().filter((a) => a.status === 'busy' || a.status === 'starting').length;
    const until = Date.now() + windowMs;
    while (working() > 0 && Date.now() < until)
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, until - Date.now()))));
    return working();
  }

  /** Tells the control plane where an update stands. Lost when the link is down: it is only a report. */
  async reportUpdate(
    r: {
      state: 'downloading' | 'draining' | 'updated' | 'rolled_back' | 'failed';
      version?: string;
      other?: string;
      detail?: string;
    },
    at = new Date().toISOString(),
  ): Promise<void> {
    if (!this.updates) return;
    await this.link
      .emit('runner.update', { ...(r as { state: 'failed' }), at })
      .catch(() => undefined);
  }

  /** Replaces what the runner says it can do (a wrapper was installed, a CLI was found) and tells the control plane. */
  async updateCapabilities(
    change: (c: RunnerLinkOptions['capabilities']) => RunnerLinkOptions['capabilities'],
  ): Promise<void> {
    this.capabilities = change(this.capabilities);
    await this.link
      .emit('runner.capabilities', {
        capabilities: this.capabilities as never,
        at: new Date().toISOString(),
      })
      .catch(() => undefined);
  }

  /**
   * What this runner tells a person it uploads: the notice of the attach page and the connect command, with the size limit
   * this machine applies to the content of changed files.
   */
  get uploadNotice(): UploadNotice {
    const limit = this.core.changeLimits?.maxFileBytes;
    return uploadNotice(limit === undefined ? {} : { maxFileBytes: limit });
  }

  /** `uploadNotice` as plain lines, for the connect command to print before it connects. */
  get uploadNoticeLines(): string[] {
    return uploadNoticeText(this.uploadNotice);
  }

  /** Reaps agents a previous runner left behind, then connects. Resolves with the first session. */
  async start(): Promise<{ reaped: string[] }> {
    if (this.local) {
      this.stops.push(this.local.consent.watch(), this.local.policy.watch());
    }
    const r = await this.core.start();
    await this.link.start();
    // An agent that ends by itself changes nothing the control plane asks about, so the machine is looked at now and then.
    if (this.awake) {
      this.syncAwake();
      this.awakeTimer = setInterval(() => this.syncAwake(), 10_000);
      this.awakeTimer.unref();
    }
    return r;
  }

  async shutdown(): Promise<void> {
    for (const stop of this.stops.splice(0)) stop();
    this.leases.close();
    if (this.awakeTimer) clearInterval(this.awakeTimer);
    await this.core.shutdown();
    this.awake?.close();
    this.link.close();
  }

  // ---- control requests ----------------------------------------------------

  private async serve(method: string, params: never): Promise<unknown> {
    try {
      switch (method) {
        case 'agent.spawn':
          return await this.spawn(params as SpawnParams);
        case 'agent.stop': {
          const { agentInstanceId } = params as { agentInstanceId: string };
          const running = this.core
            .list()
            .some((a) => a.id === agentInstanceId && a.status !== 'stopped');
          await this.core.stop(agentInstanceId);
          return { stopped: running };
        }
        case 'agent.restart': {
          const { agentInstanceId } = params as { agentInstanceId: string };
          const p = this.placed.get(agentInstanceId);
          const release = await this.holdSecrets(
            p?.secretRefs ?? [],
            this.core.list().find((a) => a.id === agentInstanceId)?.runId,
            agentInstanceId,
          );
          let agent;
          try {
            agent = await this.core.restart(agentInstanceId);
          } finally {
            release();
          }
          if (p) p.restarts++;
          return { agent: this.toProtocol(agent) };
        }
        case 'agent.list': {
          const { runId, agentInstanceIds } = params as {
            runId?: string;
            agentInstanceIds?: string[];
          };
          return {
            agents: this.core
              .list()
              .filter(
                (a) =>
                  (!runId || a.runId === runId) &&
                  (!agentInstanceIds || agentInstanceIds.includes(a.id)),
              )
              .map((a) => this.toProtocol(a)),
          };
        }
        case 'run.release': {
          const { runId } = params as { runId: string };
          const stopped = await this.core.releaseRun(runId);
          for (const id of stopped) this.placed.delete(id);
          for (const [id, a] of [...this.placed]) if (a.runId === runId) this.placed.delete(id);
          this.leases.forget(runId);
          await this.snapshots.forget(runId);
          return { stopped };
        }
        case 'run.snapshot': {
          const p = params as {
            runId: string;
            snapshotId: string;
            sessions: string[];
            maxBytes: number;
          };
          this.snapshotsOnly();
          // Nothing is saved under a running process: its files may change while they are read.
          if (this.core.list().some((a) => a.runId === p.runId && a.status !== 'stopped'))
            throw new RunnerError('conflict', 'Stop the agents of the run before it is saved.');
          // An agent this runner never started for the run has no session here: saying so is better than a snapshot
          // that silently lacks it.
          const sessions = p.sessions.map((id) => {
            const a = this.placed.get(id);
            if (!a || a.runId !== p.runId)
              throw new RunnerError('not_found', `This runner has no agent ${id} of the run.`);
            return { id, backend: a.backend };
          });
          return {
            snapshotId: p.snapshotId,
            parts: await this.snapshots.take(p.runId, p.snapshotId, sessions, p.maxBytes),
          };
        }
        case 'snapshot.read': {
          const p = params as {
            runId: string;
            snapshotId: string;
            part: string;
            offset: number;
            maxBytes: number;
          };
          this.snapshotsOnly();
          return await this.snapshots.read(p.runId, p.snapshotId, p.part, p.offset, p.maxBytes);
        }
        case 'run.restore': {
          const p = params as { runId: string; snapshotId: string; parts: SnapshotPart[] };
          this.snapshotsOnly();
          const ids = p.parts.map((x) => x.id);
          if (await this.snapshots.wasRestored(p.runId, p.snapshotId))
            return { restored: ids, alreadyRestored: true };
          if (this.core.list().some((a) => a.runId === p.runId && a.status !== 'stopped'))
            throw new RunnerError('conflict', 'The run has agents running here already.');
          return await this.snapshots.restore(
            p.runId,
            p.snapshotId,
            p.parts,
            async (part, offset) => {
              const r = await this.link.request('snapshot.fetch', {
                runId: p.runId as never,
                snapshotId: p.snapshotId,
                part: part.id,
                offset,
              });
              return { data: Buffer.from(r.data, 'base64'), eof: r.eof };
            },
          );
        }
        case 'workspace.list': {
          const { runId } = params as { runId: string };
          return { workspaces: await this.files.list(runId) };
        }
        case 'workspace.tree': {
          const p = params as { runId: string; workspaceId: string; path: string };
          return await this.files.tree(p.runId, p.workspaceId, p.path);
        }
        case 'workspace.read': {
          const p = params as {
            runId: string;
            workspaceId: string;
            path: string;
            offset: number;
            maxBytes: number;
          };
          return await this.files.read(p.runId, p.workspaceId, p.path, p.offset, p.maxBytes);
        }
        case 'workspace.gitStatus': {
          const p = params as { runId: string; workspaceId: string };
          return await this.files.gitStatus(p.runId, p.workspaceId);
        }
        case 'workspace.diff': {
          const p = params as { runId: string; workspaceId: string; base?: string };
          return await this.files.diff(p.runId, p.workspaceId, p.base);
        }
        case 'update.available': {
          const p = params as { version: string; channel: ReleaseChannel; reason: string };
          if (!this.updates)
            return { state: 'declined', detail: 'This runner does not update itself' };
          return await this.updates.available(p);
        }
        case 'backends.check': {
          const p = params as { backends?: string[]; install: boolean; models?: boolean };
          return { backends: await this.checkBackends(p.backends, p.install, p.models) };
        }
        default:
          throw new ControlFailure({
            code: 'method_not_found',
            message: `${method} is not served by this runner`,
            retryable: false,
          });
      }
    } catch (e) {
      throw asFailure(e);
    }
  }

  /**
   * Looks at the named backends again (all of them without names) and tells the control plane what changed. On a
   * person's machine nothing is installed because the control plane says so.
   */
  async checkBackends(
    ids?: string[],
    install = false,
    models = false,
  ): Promise<BackendCapability[]> {
    if (!this.backendHooks)
      throw new RunnerError('conflict', 'This runner cannot look at its backends again.');
    if (install && this.local)
      throw new RunnerError(
        'forbidden',
        'Krama installs what an agent needs on this machine when an agent its owner approved starts here, not from afar.',
      );
    const found = await this.backendHooks.check(ids, { install, models });
    await this.updateCapabilities((c) => ({
      ...c,
      backends: [
        ...c.backends.map((b) => found.find((f) => f.id === b.id) ?? b),
        ...found.filter((f) => !c.backends.some((b) => b.id === f.id)),
      ],
    }));
    return found;
  }

  /** A run is saved and put back only on a sandbox the service runs. */
  private snapshotsOnly(): void {
    if (!this.hosted)
      throw new RunnerError(
        'forbidden',
        "This runner does not hand a run's files to the control plane.",
      );
  }

  private async spawn(p: SpawnParams): Promise<unknown> {
    const config = p.overlay.config;
    if (
      this.draining &&
      !this.core.list().some((a) => a.id === p.agentInstanceId && a.status !== 'stopped')
    )
      throw new RunnerError(
        'unavailable',
        'This runner is restarting to update and takes no new work.',
      );
    const allow = this.local
      ? narrowOverlayAllow(this.overlayAllow, this.local.policy.policy.overlayAllow)
      : this.overlayAllow;
    const refused = overlayConfigViolations(config ?? {}, allow);
    if (refused.length)
      throw new RunnerError(
        refused.some((v) => v.rule === 'no_generic_exec') ? 'forbidden' : 'policy_denied',
        refused.map((v) => v.message).join('; '),
      );

    const existing = this.placed.get(p.agentInstanceId);
    const running = this.core
      .list()
      .find((a) => a.id === p.agentInstanceId && a.status !== 'stopped');
    if (existing && running) {
      if (existing.digest !== p.bundle.digest)
        throw new RunnerError('conflict', `Agent ${p.agentInstanceId} is running another bundle.`);
      this.leases.grant(p.runId, p.lease.ttlMs);
      return { agent: this.toProtocol(running), alreadyRunning: true };
    }

    const bundle = await this.fetchBundle(p.bundle.digest);
    if (bundle.definition.backend.wrapper !== p.backend)
      throw new RunnerError(
        'invalid_params',
        `The bundle uses ${bundle.definition.backend.wrapper}, not ${p.backend}.`,
      );
    this.checkFiles(bundle);
    this.checkLocal(p, bundle);
    const { mcp, ...overrides } = (config ?? {}) as Record<string, unknown>;
    const secrets = {
      ...(bundle.definition.backend.secrets ?? {}),
      ...Object.fromEntries(p.secrets.map((s) => [s.env, s.ref])),
    };
    const definition: RuntimeDefinition = {
      ...bundle.definition,
      backend: {
        ...bundle.definition.backend,
        ...(Object.keys(secrets).length ? { secrets } : {}),
      },
    };
    const sandbox = this.sandboxFor(p);
    const spec: RuntimeSpawnSpec = {
      definition,
      ...(sandbox ? { sandbox } : {}),
      instanceId: p.agentInstanceId,
      assignment: { runId: p.runId },
      workspace: p.workspace,
      ...(existing?.port ? { preferredPort: existing.port } : {}),
      ...(bundle.baseConfig ? { baseConfig: bundle.baseConfig } : {}),
      ...(p.overlay.systemPrompt ? { systemPrompt: p.overlay.systemPrompt } : {}),
      ...(p.overlay.allowedTools ? { allowedTools: p.overlay.allowedTools } : {}),
      ...(mcp && typeof mcp === 'object' ? { mcp: mcp as Record<string, unknown> } : {}),
      ...(Object.keys(overrides).length ? { overrides } : {}),
      ...(Object.keys(p.env).length ? { env: p.env } : {}),
    };
    // A peer on another runner is reached through the control plane, which must have turned the relay on.
    const relayPeers = p.peers.filter((x) => x.relay).map((x) => x.agentInstanceId);
    if (relayPeers.length && !this.link.supports(RELAY_AGENT_FEATURE))
      throw new RunnerError(
        'unavailable',
        `Agent ${relayPeers[0]} runs on another runner, and ${RELAY_AGENT_FEATURE} is not on for this connection.`,
      );
    const secretRefs = [...new Set(Object.values(secrets))];
    const release = await this.holdSecrets(secretRefs, p.runId, p.agentInstanceId);
    let agent;
    try {
      agent = await this.core.spawn({
        runId: p.runId,
        spec,
        endpoints: p.endpoints,
        peers: p.peers.map((x) => x.agentInstanceId),
        ...(relayPeers.length ? { relayPeers } : {}),
        inputs: p.inputs,
      });
    } finally {
      release();
    }
    this.placed.set(p.agentInstanceId, {
      runId: p.runId,
      backend: p.backend,
      digest: p.bundle.digest,
      secretRefs,
      restarts: existing?.restarts ?? 0,
      ...(agent.port ? { port: agent.port } : {}),
    });
    this.leases.grant(p.runId, p.lease.ttlMs);
    return { agent: this.toProtocol(agent), alreadyRunning: false };
  }

  /**
   * On a machine that is not the server's, an agent works by the files that came with it and by no others: its config may
   * not name a file that happens to be here. An older server names files on its own disk instead of sending them.
   */
  private checkFiles(bundle: AgentBundle): void {
    if (!this.hosted && !this.personal) return;
    const name = bundle.definition.name;
    if (bundle.baseConfig && 'dir' in bundle.baseConfig)
      throw new RunnerError(
        'invalid_params',
        `The server named a folder on this machine as the source of ${name}, so it was not started.`,
      );
    const files = bundle.baseConfig?.files ?? [];
    // Before anybody is asked: what they are shown is then what the files are.
    const usable = agentFiles.safeParse(files);
    if (!usable.success)
      throw new RunnerError(
        'invalid_params',
        `The files of ${name} cannot be used, so it was not started: ${usable.error.issues[0]!.message}`,
      );
    const refusal = agentBlockRefusal(configOf(bundle));
    if (refusal)
      throw new RunnerError(
        'invalid_params',
        `The configuration of ${name} asks for more than the files that came with it, so it was not started: ${refusal}.`,
      );
    const { instructions, skills } = namedAgentFiles(configOf(bundle));
    const came = new Set(files.map((f) => `./${AGENT_FILES_DIR}/${f.path}`));
    const missing = [
      ...(instructions ? [instructions] : []),
      ...skills.map((s) => `${s}/SKILL.md`),
    ].filter((f) => !came.has(f));
    if (missing.length)
      throw new RunnerError(
        'invalid_params',
        `The server did not send the instruction or skill files of ${name}, so it was not started. Update the server: an older version does not send them.`,
      );
  }

  /**
   * What the spawn says about the sandbox, as this machine accepts it. On a person's machine a server cannot switch
   * the sandbox off by itself: the machine's policy file has to allow it as well.
   */
  private sandboxFor(p: SpawnParams): SpawnParams['sandbox'] {
    if (!p.sandbox || p.sandbox.enabled || !this.personal) return p.sandbox;
    if (this.local?.policy.policy.allowUnsandboxed)
      return {
        enabled: false,
        reason:
          `${p.sandbox.reason} This machine allows it (allowUnsandboxed in runner.yaml).`.slice(
            0,
            500,
          ),
      };
    return {
      enabled: true,
      reason:
        'This machine keeps agents sandboxed, whatever the server asks. Its owner can allow otherwise with allowUnsandboxed: true in runner.yaml.',
    };
  }

  /**
   * This machine's own say, after the bundle's digest has been checked and before anything is started: the policy
   * file, then consent by digest. A spawn that is not approved is held: nothing starts, the digest is remembered as
   * waiting, and the control plane hears `consent_required` with what to tell the person. The digest is the only thing
   * in the spawn that selects what runs; the names, the source and `unattended` only say which local rule applies.
   */
  private checkLocal(p: SpawnParams, bundle: AgentBundle): void {
    const gate = this.consentGate;
    if (!gate) return;
    const facts: BundleFacts = {
      digest: p.bundle.digest,
      kind: p.bundle.kind,
      name: bundle.definition.name || p.bundle.source?.name || p.role,
      backend: bundle.definition.backend.wrapper,
      ...(bundle.definition.backend.model ? { model: bundle.definition.backend.model } : {}),
      secrets: [
        ...Object.keys(bundle.definition.backend.secrets ?? {}),
        ...p.secrets.map((s) => s.env),
      ],
      config: configOf(bundle),
      ...(bundle.baseConfig && 'files' in bundle.baseConfig
        ? { files: bundle.baseConfig.files }
        : {}),
      overlayConfig: p.overlay.config,
      ...(p.overlay.allowedTools ? { allowedTools: p.overlay.allowedTools } : {}),
      ...(p.bundle.source ? { source: p.bundle.source } : {}),
    };
    const v = gate.check(facts, p.unattended);
    if (v.ok) return;
    if (v.code === 'consent_required') {
      this.held.add(v.digest);
      throw new ControlFailure({
        code: 'consent_required',
        message: v.message.slice(0, 2000),
        retryable: false,
        digest: v.digest as `sha256:${string}`,
        consent: v.consent,
      });
    }
    throw new RunnerError('policy_denied', v.message);
  }

  /**
   * A hosted runner asks the control plane for the values this one agent's spawn named (`secret.request`), holds them
   * while the process starts, and forgets them. Any other runner holds nothing: it resolves references locally.
   */
  private async holdSecrets(
    refs: string[],
    runId: string | undefined,
    agentInstanceId: string,
  ): Promise<() => void> {
    if (!this.hosted || !refs.length || !runId) return () => undefined;
    const r = await this.link.request('secret.request', {
      runId: runId as never,
      agentInstanceId: agentInstanceId as never,
      refs,
    });
    for (const s of r.secrets) this.mask.add(s.secretValue);
    return this.brokered.hold(Object.fromEntries(r.secrets.map((s) => [s.ref, s.secretValue])));
  }

  /** Reads a bundle by digest, in ranges, and checks the digest of the whole before using any of it. */
  private async fetchBundle(digest: string): Promise<AgentBundle> {
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const r = await this.link.request('bundle.fetch', {
        digest: digest as `sha256:${string}`,
        offset,
      });
      const chunk = Buffer.from(r.data, 'base64');
      parts.push(chunk);
      offset += chunk.length;
      if (offset > BUNDLE_MAX) throw new RunnerError('too_large', 'The bundle is too large.');
      if (r.eof || chunk.length === 0) break;
    }
    const bytes = Buffer.concat(parts);
    if (bundleDigestOf(bytes) !== digest)
      throw new RunnerError('digest_mismatch', 'The bundle does not match its digest.');
    try {
      return JSON.parse(bytes.toString('utf8')) as AgentBundle;
    } catch {
      throw new RunnerError('bundle_unavailable', 'The bundle is not readable.');
    }
  }

  // ---- The rescue channel ----------------------------------------------------

  /** The channel of the last session's version policy: an `update` from the rescue channel is for that channel. */
  private updateChannel: ReleaseChannel = 'stable';

  private rescueOptions(r: RunnerRescueOptions, updates?: UpdateHooks): RunnerRescueOptions {
    if (r.onUpdate || !updates) return r;
    return {
      ...r,
      // The same flow as `update.available` on the link: the runner checks the signed release itself.
      onUpdate: (version) =>
        void updates
          .available({ version, channel: this.updateChannel, reason: 'minimum' })
          .catch((e: unknown) => this.onError?.(e, 'update from the rescue channel')),
    };
  }

  // ---- A2A streams ---------------------------------------------------------

  /**
   * An A2A request from the control plane, forwarded to the agent's own loopback listener if this runner started it for
   * the run the stream names. Once a byte may have reached the agent the request is never made again here.
   */
  private async forwardToAgent(stream: IncomingStream & { open: AgentStreamOpen }): Promise<void> {
    const open = stream.open;
    // A run whose lease ran out is fenced: nothing new reaches its agents until the control plane says it is still ours.
    if (this.leases.lapsed(open.runId)) {
      stream.abort('lease_lapsed', { dispatched: false });
      return;
    }
    const target = this.core.agentTarget(open.runId, open.target.agentInstanceId);
    if (!target.allowed || !target.url) {
      stream.abort(target.allowed ? 'agent_not_running' : target.code, { dispatched: false });
      return;
    }
    const agentId = open.target.agentInstanceId;
    await forwardAgentStream(stream, target.url, {
      // A message to the agent starts a turn: its workspace is looked at before the agent can change it.
      beginTurn: (body) => {
        const start = classifyTurnStart(open.method, open.path, body);
        return start
          ? this.core.beginTurn(open.runId, agentId, start).catch((e: unknown) => {
              this.onError?.(e, 'workspace changes');
              return undefined;
            })
          : Promise.resolve(undefined);
      },
      observeTask: (st) => this.core.observeTask(agentId, st),
    });
  }

  // ---- shapes --------------------------------------------------------------

  private toProtocol(a: RunnerAgent): ProtocolAgent {
    const p = this.placed.get(a.id);
    const root = this.core.runtime.workspaceRoot;
    const ws = a.workspace?.path ? workspaceIdOf(root, a.workspace.path) : undefined;
    return {
      agentInstanceId: a.id as ProtocolAgent['agentInstanceId'],
      runId: a.runId as ProtocolAgent['runId'],
      digest: (p?.digest ?? `sha256:${'0'.repeat(64)}`) as ProtocolAgent['digest'],
      backend: a.backend,
      role: a.role,
      status: a.status,
      startedAt: a.startedAt,
      ...(a.lastHealthAt ? { lastHealthAt: a.lastHealthAt } : {}),
      restarts: p?.restarts ?? 0,
      ...(ws ? { workspaceId: ws } : {}),
      ...(a.sandbox ? { sandbox: { ...a.sandbox, reason: a.sandbox.reason.slice(0, 500) } } : {}),
    };
  }

  private describeEvent(e: AgentStatusEvent): ProtocolAgent | undefined {
    const p = this.placed.get(e.agentInstanceId);
    if (p && e.type === 'agent.restarted') p.restarts++;
    const a = this.core.list().find((x) => x.id === e.agentInstanceId);
    if (!a) return undefined;
    return {
      ...this.toProtocol(a),
      status: e.status,
      ...(e.detail ? { detail: e.detail.slice(0, 2000) } : {}),
    };
  }
}

/**
 * The timers of the runner's loopback client to its agents (issue #142). undici's defaults (300 s `bodyTimeout` and
 * `headersTimeout`, which Node's global `fetch` also uses) would cut an A2A stream that stays quiet for five minutes while
 * its task works. The body timer is off; the head timer is undici's default, made explicit. A hung agent is found above
 * this: by the control plane's gateway (its inactivity timer and the step's deadline cancel the task) and by the agent's
 * health, which this runner reports as `agent.status`. The gateway's own client to agents it reaches directly uses the
 * same values (`AGENT_CLIENT_TIMERS` in `@kramahq/gateway`).
 */
export const LOOPBACK_CLIENT_TIMERS = { bodyTimeout: 0, headersTimeout: 300_000 } as const;

let loopback: Agent | undefined;
/** One connection pool for every agent of this process; agents listen on loopback only. */
const loopbackAgent = (): Agent => (loopback ??= new Agent({ ...LOOPBACK_CLIENT_TIMERS }));

/**
 * Forwards one A2A stream from the control plane to an agent's own loopback listener at `url`, and the agent's answer
 * back, piece by piece. Once a byte may have reached the agent the request is never made again here; a refused
 * connection means nothing reached it, and says so (`dispatched: false`).
 */
export async function forwardAgentStream(
  stream: IncomingStream & { open: AgentStreamOpen },
  url: string,
  watch: {
    /** Called with the request body before it is sent: a message that starts an agent turn begins a handle here. */
    beginTurn?: (body: Uint8Array | undefined) => Promise<TurnHandle | undefined>;
    /** A task state in an answer that does not belong to a turn begun here. */
    observeTask?: (s: ObservedState) => void;
  } = {},
): Promise<void> {
  const open = stream.open;
  const ctl = new AbortController();
  void stream.done.catch(() => ctl.abort());
  let res: Response;
  let turn: TurnHandle | undefined;
  try {
    const body = open.noBody ? undefined : await stream.body.bytes();
    turn = await watch.beginTurn?.(body);
    res = (await undiciFetch(`${url}${open.path}`, {
      method: open.method,
      headers: open.headers.map(([k, v]): [string, string] => [k, v]),
      ...(body && body.length ? { body } : {}),
      redirect: 'manual',
      signal: ctl.signal,
      dispatcher: loopbackAgent(),
    })) as unknown as Response;
  } catch (e) {
    turn?.responseEnded(false);
    // A refused connection means nothing reached the agent.
    const refused = /ECONNREFUSED/.test(String((e as { cause?: unknown }).cause ?? e));
    stream.abort('upstream_unreachable', {
      ...(refused ? { dispatched: false } : {}),
      message: 'the agent could not be reached',
    });
    return;
  }
  try {
    const headers: [string, string][] = [];
    res.headers.forEach((v, k) => headers.push([k, v]));
    await stream.respond(res.status, headers);
    // The answer is read as it passes (never changed): a task that finished or waits for input ends the turn.
    const scanner =
      (turn || watch.observeTask) &&
      /json|event-stream/i.test(res.headers.get('content-type') ?? '')
        ? new StateScanner(res.headers.get('content-type'), (st) =>
            turn ? turn.observe(st) : watch.observeTask?.(st),
          )
        : undefined;
    if (res.body)
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        scanner?.push(chunk);
        await stream.write(chunk);
      }
    scanner?.end();
    await stream.end();
    turn?.responseEnded(false);
  } catch {
    turn?.responseEnded(true);
    ctl.abort();
    stream.abort('upstream_reset', { message: 'the agent closed the response' });
  }
}

const CODES = new Set<string>([
  'invalid_params',
  'not_found',
  'conflict',
  'forbidden',
  'policy_denied',
  'consent_required',
  'backend_unavailable',
  'backend_signed_out',
  'capacity_exhausted',
  'bundle_unavailable',
  'digest_mismatch',
  'too_large',
  'unavailable',
]);

/** A failure as the control plane hears it: the runner's own code, or the runtime's start error as a message. */
function asFailure(e: unknown): unknown {
  if (e instanceof ControlFailure) return e;
  const message = (e instanceof Error ? e.message : String(e)).slice(0, 2000) || 'failed';
  if (e instanceof RunnerError)
    return new ControlFailure({ code: e.code, message, retryable: false });
  const code = (e as { code?: unknown }).code;
  if (code === 'backend_unknown')
    return new ControlFailure({ code: 'backend_unavailable', message, retryable: false });
  if (code === 'signed_out')
    return new ControlFailure({ code: 'backend_signed_out', message, retryable: false });
  return new ControlFailure({
    code: (typeof code === 'string' && CODES.has(code) ? code : 'internal') as ControlErrorCode,
    message,
    retryable: false,
  });
}
