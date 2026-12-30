import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { FsArtifactRoot, FsAuditBlobsRoot, FsSnapshotBlobsRoot } from '@kramahq/artifacts-fs';
import { checkStorage, objectStores, type ObjectStorage } from '@kramahq/object-store';
import {
  AgentTools,
  BackendRegistry,
  validateOptions,
  type RuntimeOptions,
} from '@kramahq/agent-runtime';
import { A2AGateway, type ProxyConfig } from '@kramahq/gateway';
import {
  Git,
  OrgSources,
  normalizeRemote,
  remoteAllowed,
  type LockFile,
  type Sources,
  type SourceEvent,
} from '@kramahq/git';
import {
  ORG_LOCAL,
  type ActorRef,
  type AgentDefinition,
  type OrgId,
  type Pack,
  type Run,
  type StudioOutlineAgent,
} from '@kramahq/contract';
import {
  EnvSecretResolver,
  NullNotifier,
  OrgTranscripts,
  maskedEvents,
  Redactor,
  SystemClock,
  type TranscriptRecorder,
  UlidIdGenerator,
  DEFAULT_MAX_ATTACHMENTS,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  COUNTER,
  DomainError,
  LeaderElection,
  PoolController,
  checkCredentialPlacement,
  createGatewayTap,
  createTenantEngine,
  isTerminalRun,
  HIBERNATE_JOB,
  RunDrivenElsewhereError,
  type Job,
  jobsAcrossOrgs,
  perOrg,
  type Clock,
  type RolloutStore,
  type Engine,
  type JoinTokenMinter,
  type Policy,
  type PackRepository,
  type Ports,
  type RunnerConnections,
  type RunnerGracePolicy,
  type RunnerProvisioner,
  type SandboxPools,
  type SecretResolver,
  type TenantEngine,
  type TenantPorts,
  NO_DOCUMENT,
  type DocumentStorage,
  type IdempotencyRecords,
  type OperationRecords,
  type ReplicaBus,
} from '@kramahq/engine';
import { PackSandboxService } from './packs/sandbox.js';
import { SandboxService } from './sandboxes.js';
import { SandboxMetrics } from './metrics.js';
import { sandboxLiveness } from './agents/liveness.js';
import {
  AgentEventCollector,
  type OrgContext,
  EventTokens,
  OrchestratorMcp,
  OrchestratorRunner,
  TokenRegistry,
  placementSubjects,
  resolveGraphBackends,
  attachedFiles,
  type AgentDirectory,
  type AttachmentDelivery,
  type SubAgentsOptions,
} from '@kramahq/orchestrator-mcp';
import { endpointStandIn } from '@kramahq/runner-protocol';
import { createTicker, nextFireAt, validateTrigger, type Ticker } from '@kramahq/scheduler';
import {
  PgOrgSecretStore,
  PgToolCatalogueStore,
  SecretBox,
  openPglite,
  openPostgres,
  type IdentityKeyCheck,
  type OpenedStore,
} from '@kramahq/store';
import { API_BASE_PATH } from '@kramahq/contract';
import { TicketStore } from './api/tickets.js';
import { createReplicas, type ReplicaOptions, type Replicas } from './replicas.js';
import { localPrincipal, type Principal } from './api/auth.js';
import { PackManager, type HeldPackPreview, type PackRegistry } from './packs/manager.js';
import { StudioService, studioRepository, type StudioNote } from './studio/service.js';
import { DOCUMENTS, PREVIEWS, SharedDocuments, SharedPreviews } from './documents.js';
import { LeaseLocks, localLocks, type OrgLocks } from './org-locks.js';
import {
  DiskRepositories,
  KeptRepositories,
  STUDIO_SCHEME,
  type Repositories,
} from './repositories.js';
import { AgentPool, type AgentRegistry, type HeldAgentPreview } from './agents/pool.js';
import { liveAgentInOrg } from './agents/in-use.js';
import { createAgentRunners, type AgentRunners } from './agents/runners.js';
import { MachineHealthService } from './agents/health.js';
import { ServerPlacementPlanner, agentPlacer, sharedServerCheck } from './agents/placement.js';
import { FileRolloutStore, RunnerUpdateService } from './runner-auth/updates.js';
import { workspaceChangesSink } from './changes.js';
import type { HostedConfig } from './agents/hosted-config.js';
import { DockerProvisioner } from '@kramahq/provisioner-docker';
import { KubernetesProvisioner } from '@kramahq/provisioner-kubernetes';
import {
  createRelayTap,
  HubRunSandboxes,
  runConsentOf,
  type OrgSecretStore,
  type RemoteAgentRuntime,
} from '@kramahq/runner-hub';
import { recoverRuns, type RecoveryMode } from './recovery.js';
import { OrgRegistry } from './orgs.js';
import {
  migrateLocalStorage,
  orgGitHomePath,
  orgSnapshotsPath,
  orgStorePath,
  orgStudioPath,
} from './storage.js';
import { existsSync } from 'node:fs';
import { HomeAgents } from './git-home/agents.js';
import { GitHome, type GitHomeSettings } from './git-home/service.js';
import { outlineAgent, type Obj } from '@kramahq/builder';
import { KRAMA_VARS } from '@kramahq/pack';
import { checkKey, openIdentity, type IdentityStorage } from './identity/storage.js';
import { onPrivateNetwork, providerFetch, type PrivateNetwork } from './identity/egress.js';
import {
  externalAgentOptions,
  requireSignedCard,
  type ExternalAgentsSettings,
} from './agents/external-settings.js';
import { OrgSecretService } from './secrets/service.js';
import { ToolCatalogueService, type AgentToolEntry } from './tools/service.js';
import { shippedTools } from './tools/shipped.js';
import {
  AgentCatalogueService,
  DocumentAgentCatalogueState,
  FileAgentCatalogueState,
  type AgentCatalogueDocument,
  type HomeAgent,
  type PackAgentEntry,
} from './agents/catalogue.js';
import { reviewedAgents } from './agents/shipped.js';
import {
  DEFAULT_OFFICIAL_SOURCE,
  isReadOnlySource,
  type OfficialSource,
} from './official-source.js';
import { brokerSecretStore } from './secrets/broker-store.js';
import { VaultKv2 } from './secrets/vault.js';

/** Job kind of the record that a webhook delivery was seen (see `api/triggers.ts`). */
export const WEBHOOK_SEEN_KIND = 'webhook.seen';

/** An agent definition together with its persona text (the contents of its `prompt.md`). */
export interface DefinitionBundle {
  definition: AgentDefinition;
  systemPrompt?: string;
}

export interface KramaOptions {
  /** Where the database, artifacts, agent configs and workspaces live. */
  home: string;
  packs: Pack[];
  /**
   * Directories of packs to read from disk (`--pack`), made available to the built-in organisation before anything runs:
   * recovery needs the pack of every run it restarts. One that does not load is reported through `onError` and left out.
   */
  packDirs?: string[];
  definitions: DefinitionBundle[];
  /** Platform policy: allowed backends, default orchestrator, default delegation mode, budget. */
  policy?: Policy;
  /** Backends known to this server. Default: the built-in wrapper backends. */
  backends?: BackendRegistry;
  /** How a backend is executed. Default: its `bin` on PATH. Tests and the demo point this at a script. */
  resolveCommand?: RuntimeOptions['resolveCommand'];
  /**
   * Where this server installs the agent wrappers its own runner needs, each the first time an agent needs it
   * (`<home>/wrappers`). `krama serve` always sets it. Absent, or with `resolveCommand`: the caller sees to the agent
   * tools, so nothing is installed or looked at and every backend counts as there.
   */
  wrappersDir?: string;
  /** Told what a person may like to know: a wrapper is being installed. */
  onNotice?: (line: string) => void;
  /** Sub-agent timings for `native` delegation. */
  subAgents?: SubAgentsOptions;
  /**
   * Where the audit record lives. `same` (default): in the main database. `separate`: in its own embedded database under
   * `<home>/audit-db`, which keeps heavy audit writes from slowing the event log (measured in the M2.5 spike; it matters
   * on PGlite, which runs one query at a time, and not on Postgres).
   */
  auditStorage?: 'same' | 'separate';
  /** A Postgres connection string. Absent: the embedded database under `<home>/db`. */
  databaseUrl?: string;
  /**
   * An already opened database to use instead of opening one. The caller owns it: `close()` leaves it open. Tests run several
   * servers on one embedded database this way (each given a store of its own over it: `openOn(db, �)`).
   */
  store?: OpenedStore;
  /**
   * Several servers share this database (M13.6b): this one joins them. Runs are then driven by one server at a time, runners
   * connected to any server are reached through it, and events and revocations reach every server. Absent (the default, and
   * every local install): this server is alone and none of that runs.
   */
  replicas?: ReplicaOptions;
  /**
   * Where artifacts, transcript bodies and snapshots are kept instead of under `home`. It is checked at start (a write, a
   * read, a list and a delete), and `close()` closes it. What `home` already holds is not copied to it.
   */
  objectStorage?: ObjectStorage;
  /** Git sources: which remotes may be used, which are trusted, and whether they must be signed. */
  sources?: {
    allow?: string[];
    trusted?: string[];
    requireSigned?: boolean;
    /** The git runner; tests isolate it from the machine's own configuration. */
    git?: Git;
    /**
     * How long the git home waits before each push it tries again by itself; `false` never by itself. Default: from
     * half a minute to an hour, eight tries.
     */
    gitHomeRetryMs?: readonly number[] | false;
    /**
     * Let a repository of the git home be a `file://` address. For tests only: a repository on the machine Krama runs
     * on could be another organisation's.
     */
    allowLocalHome?: boolean;
  };
  /**
   * The official source (docs/official-source-design.md): where the reviewed agents and the built-in packs come from.
   * Given: its packs are listed in every organisation's catalogue as `available`, it is trusted and allowed, and it is
   * never a place to write to. Absent (tests, and `off`): no official packs are listed and nothing is fetched for them;
   * the reviewed agents keep the release's pin, and the release's upstream is still never written to.
   */
  officialSource?: OfficialSource;
  /** This Krama's version, for each pack's `engine` range. */
  engineVersion?: string;
  /** Where the runner rollout is kept. Default: `runner-rollout.json` in the home folder. */
  rolloutStore?: RolloutStore;
  /** How often the timer loop looks for due jobs (ms). Default 1000. Tests make it short, or long and drive `ticker.tick()`. */
  tickMs?: number;
  /**
   * What start-up does with runs that were being driven when the last process died. `auto` (default): their orchestrators
   * are restarted with a note that this is a new process. `manual`: they are marked `interrupted` and wait for a person.
   */
  recovery?: RecoveryMode;
  /** The platform's clock. Default: the system clock. Tests inject one to move time without waiting. */
  clock?: Clock;
  /** Files attached to runs: the limits, how agents get them, and whether workspace copies are hard links. */
  attachments?: {
    maxPerRun?: number;
    maxTotalBytes?: number;
    delivery?: 'workspace' | 'reference' | 'both';
    link?: boolean;
    /** Largest single file, reported to clients (the upload route enforces the server's own setting). */
    maxUploadBytes?: number;
  };
  /**
   * Organisations other than the built-in one whose agents also run on this machine, by an in-process runner each (a
   * single-machine deployment with several organisations, and tests). Default: none, so another organisation's agents
   * run on the runners it connects. Each is attached before runs are recovered.
   */
  inProcessOrgs?: OrgId[];
  /** The address agents use to reach this server's API, when it is not the one it listens on. */
  publicUrl?: string;
  /**
   * Deprecated alias for the placement policy `preferClient` (ADR-0035): a connected machine of a person is chosen before
   * every other place, hosted and the in-process runner included. Placement is otherwise decided per agent.
   */
  preferClientRunner?: boolean;
  /** How long an organisation's runs wait for a runner that went away before they pause (default 15 minutes). */
  runnerGrace?: (orgId: string) => Partial<RunnerGracePolicy> | undefined;
  /**
   * The key that encrypts identity secrets in the database (`KRAMA_IDENTITY_KEY`). Absent: `<home>/identity.key`, made on
   * first start. Replicas sharing a database must share it.
   */
  identityKey?: Uint8Array;
  /** Keys the identity key replaced: values sealed with one are sealed again with the identity key at start (issue #90). */
  identityKeyPrevious?: readonly Uint8Array[];
  /**
   * How agents Krama did not start are reached (issue #29): per origin auth and TLS material, the proxy and which signed
   * cards are trusted. Each credential is a secret name, resolved through the server's secret resolver at start; a name
   * that is not set stops the start (`ExternalAgentsError`).
   */
  externalAgents?: ExternalAgentsSettings;
  /** The hosts external agents may be at (`externalHosts` in the policy). Absent: any that a pack was allowed. */
  externalHosts?: readonly string[];
  /**
   * How an organisation's external secret manager is reached (ADR-0036). By default through the same guard as identity
   * providers (no private or metadata addresses, no redirects); loopback is let through only when the server itself runs
   * on loopback. `fetch` replaces it (tests).
   */
  externalSecrets?: {
    allowLoopback?: boolean;
    /** The outbound proxy (default none). */
    proxy?: ProxyConfig;
    /** Private hosts and networks a secret manager may be on (default none): docs/integrations-egress.md. */
    privateNetwork?: PrivateNetwork;
    fetch?: typeof fetch;
  };
  /**
   * Hosted placement (M13.4a): a sandbox container per run that has a hosted agent. Which agents are hosted is placement's
   * decision; `hostedPacks` is a deprecated alias for a server-wide `hosted` default on the packs it names. Absent:
   * nothing is hosted.
   */
  hosted?: HostedConfig;
  /**
   * Makes the sandboxes in place of the adapter `hosted.kind` names: a managed sandbox service an embedder brings, or a
   * provisioner that keeps sandboxes in this process (tests). Used only when `hosted` is set.
   */
  hostedProvisioner?: (deps: {
    tokens: JoinTokenMinter;
    connections: RunnerConnections;
  }) => RunnerProvisioner;
  onError?: (e: unknown, where: string) => void;
}

/** Records what the server itself did on an organisation's control chain. */
export type ControlRecorder = (
  kind: string,
  actor: ActorRef,
  subject: { type: string; id: string },
  detail: Record<string, unknown>,
) => Promise<void>;

export interface Krama {
  /**
   * The root ports. The database adapters (store, events, memory, audit ledger) hold every organisation, each row under
   * row-level security; the adapters outside the database (artifacts, audit blobs, packs, transcript) keep each
   * organisation's data in a place of its own under `<home>/orgs/<orgId>/` (see `storage.ts`). Both refuse an
   * organisation this server does not know (`orgs`) with `org_unavailable`.
   */
  tenant: TenantPorts;
  /** The organisations this server holds. Add one here before its first request; an unknown one is refused everywhere. */
  orgs: OrgRegistry;
  /** The use cases of every organisation; `forOrg` is the way to one. */
  engines: TenantEngine;
  /** The engine of one organisation, with its ports (`engine.ports`). Throws `org_unavailable` for an organisation this server does not know. */
  forOrg(orgId: OrgId): Engine;
  /**
   * The built-in organisation's engine and ports: what a local install, which has only that organisation, uses. The
   * orchestrator, the MCP endpoint, the event collector, recovery and webhooks each act in the organisation of the run
   * they are working for (`forOrg`), not in this one.
   */
  engine: Engine;
  ports: Ports;
  /** People, provider connections, sessions and sign-in attempts, in the database (ADR-0038). */
  identity: IdentityStorage;
  /** What the identity key check found at start: the key recorded, the same, or rotated from a previous one (issue #90). */
  identityKey: IdentityKeyCheck;
  /** The built-in organisation's recorder (`transcripts.forOrg(orgId)` is any other's), which writes everything said and done in a run to the audit ledger, with secrets masked first. */
  transcript: TranscriptRecorder;
  /** The recorder of every organisation (`transcripts.forOrg(orgId)`), each writing to its own organisation's ledger and blobs. */
  transcripts: OrgTranscripts;
  mcp: OrchestratorMcp;
  /** Where agents Krama does not call itself report their activity and usage (`POST /agent-events`). */
  collector: AgentEventCollector;
  runner: OrchestratorRunner;
  /**
   * The agents this server started. Every one goes through a runner by the runner protocol (ADR-0035): in a local
   * install the in-process runner, over the in-memory link.
   */
  runtime: RemoteAgentRuntime;
  /** The runner hub and this server's in-process runner. */
  runners: AgentRunners;
  /** Which runner version each runner of a user's machine is steered to: the deployment's rollout and each organisation's policy. */
  runnerUpdates: RunnerUpdateService;
  /** Which agents each machine can run, and what is missing where one cannot. */
  machineHealth: MachineHealthService;
  /**
   * Installs the wrappers the agents of these packs need on this machine, in the background and ahead of their first
   * run. Does nothing where agents are not started by this server's own tools.
   */
  prefetchAgents(orgId: OrgId, packs: readonly Pack[]): Promise<void>;
  /** Writes what the server itself did to an organisation's control chain (never a secret). */
  control(orgId: OrgId): ControlRecorder;
  /** Each organisation's sandbox tier and warm pool: what it chose, what the platform offers, where the pool stands (M13.6c). */
  sandboxes: SandboxService;
  /** Whether each pack's agents are confined to their run workspace, as the organisation's administrators chose. */
  packSandboxes: PackSandboxService;
  /** Prometheus text for `GET /metrics`, when the operator turned that route on. */
  metrics: SandboxMetrics;
  /** The controller that sizes warm pools from demand, on the replica that holds its lease; absent unless turned on. */
  poolController: PoolController | undefined;
  /** Each organisation's secrets: named values that hosted agents use, write-only (ADR-0036). */
  orgSecrets: OrgSecretService;
  /** Each organisation's tool catalogue: the tools agents may be given, what each needs and who allowed it. */
  tools: ToolCatalogueService;
  /** Each organisation's agent catalogue: the agent pool found by purpose, with what each agent needs and who allowed it. */
  agentCatalogue: AgentCatalogueService;
  /** The built-in organisation's packs: those shipped with this build, those named at start-up and those installed from git. */
  packs: PackManager;
  /** The packs of one organisation: the shipped ones (shared, read-only) and those it installed from git. */
  packsFor(orgId: OrgId): Promise<PackManager>;
  /** The built-in organisation's git-sourced reusable agent definitions, registered without starting a process. */
  agentPool: AgentPool;
  /** One organisation's agent pool: the shipped definitions and the ones it installed. */
  agentPoolFor(orgId: OrgId): Promise<AgentPool>;
  /** The packs one organisation's people make here (the Studio): drafts, versions and what is published. */
  studioFor(orgId: OrgId): Promise<StudioService>;
  /** The repositories one organisation keeps what its people make in: its settings, its commits and its pushes. */
  gitHomeFor(orgId: OrgId): Promise<GitHome>;
  /** The agents and packs kept in each organisation's git home, as things to change, update and remove. */
  homeAgents: HomeAgents;
  /** The built-in organisation's other people's repositories: mirrors, pinned work trees and the lock file. */
  sources: Sources;
  /** One organisation's mirrors, work trees and lock file. Never shared: a remote private to one organisation stays so. */
  sourcesFor(orgId: OrgId): Promise<Sources>;
  backends: BackendRegistry;
  /** The agent definitions this server was started with (from its packs and local files). */
  definitions: readonly DefinitionBundle[];
  /**
   * Where the in-process runner keeps agent workspaces: `runs/<runId>/shared` and `runs/<runId>/agents/<agentId>` under
   * it. The server does not browse them (that is `ports.workspaces`, answered by the runner); it writes attachments
   * into a run's shared directory here and tests look at it.
   */
  workspaceRoot: string;
  /** What the server settled on for attachments, after defaults and what the artifact store can do. */
  attachments: {
    delivery: 'workspace' | 'reference' | 'both';
    maxPerRun: number;
    maxTotalBytes: number;
    maxUploadBytes: number;
  };
  /** Links for fetching an attached file: the one-use tickets, and the address they are built on once it is known. */
  downloads: { tickets: TicketStore; baseUrl: string | undefined };
  /** The timer loop behind schedules, sleeping runs and decision deadlines. Already started; tests may call `tick()`. */
  ticker: Ticker | undefined;
  /**
   * Each organisation's JSON documents, where they are in the database: with object storage or with replicas. Absent, they
   * are files of this server's home.
   */
  documents: DocumentStorage | undefined;
  /** What the API keeps of its operations and `Idempotency-Key`s, where servers answer for each other. Absent: in memory. */
  requests:
    | {
        operations: OperationRecords;
        keys: IdempotencyRecords;
        bus?: ReplicaBus;
        aliveMs?: number;
        onError: (e: unknown) => void;
      }
    | undefined;
  /** This server among several (M13.6b): present when started with `replicas`. */
  replicas: Replicas | undefined;
  /**
   * Whether this server can take requests now (what a load balancer asks): the database answers, the replicas' bus is up, and
   * the server is not shutting down. Never rejects.
   */
  readiness(): Promise<{ ready: boolean; checks: Record<string, 'ok' | string> }>;
  /**
   * Hands a created run of an organisation (default `org_local`) to the orchestrator and returns once it is started. It never rejects: a run that cannot start is
   * failed (still `planning`, which cannot be blocked) or blocked (already running, so a person can resume it), and the
   * reason is reported through `onError`.
   */
  startRun(run: Run, orgId?: OrgId): Promise<void>;
  /** Stops the timer, agents, the MCP endpoint and the database. Safe to call twice. */
  close(): Promise<void>;
}

/**
 * The composition root: the one place that wires adapters to the engine's ports. Local and embedded (PGlite, files on
 * disk, wrapper processes), no Docker and no native modules.
 */
export async function createKrama(o: KramaOptions): Promise<Krama> {
  const backends = o.backends ?? BackendRegistry.withBuiltins();
  // Before anything is opened: a wrong bucket or permission is said at once, and nothing has to be closed again.
  const objectsEncrypted = o.objectStorage
    ? (await checkStorage(o.objectStorage)).encrypted
    : false;
  const db: OpenedStore =
    o.store ??
    (o.databaseUrl ? await openPostgres(o.databaseUrl) : await openPglite(join(o.home, 'db')));
  const auditDb: OpenedStore | undefined =
    o.auditStorage === 'separate' ? await openPglite(join(o.home, 'audit-db')) : undefined;
  const identity = openIdentity(db, {
    home: o.home,
    key: o.identityKey,
    previous: o.identityKeyPrevious,
  });
  // A key that is not the one the database is sealed with stops the start here, before anything reads a secret.
  let identityKey: IdentityKeyCheck;
  try {
    identityKey = await checkKey(db, identity, o.home);
  } catch (e) {
    if (!o.store) await db.close().catch(() => undefined);
    await auditDb?.close().catch(() => undefined);
    throw e;
  }
  for (const [table, n] of Object.entries(identityKey.unreadable))
    o.onError?.(
      new Error(
        `${n} value(s) in ${table} are sealed with a key this server was not given; they cannot be read`,
      ),
      'identity-key',
    );
  const clock = o.clock ?? new SystemClock();
  let closed = false;
  const remoteReads = new Set<Promise<void>>();
  const stopHearing: (() => void)[] = [];
  // Other servers on this database: how to reach them, and which of them drives which run.
  const replicas = o.replicas
    ? await createReplicas(db, { ...o.replicas, ...(o.onError ? { onError: o.onError } : {}) })
    : undefined;
  if (replicas) {
    // An event appended here reaches the subscribers of every server, and theirs reach this one's, each once.
    db.events.connectReplicas((orgId, seq) => {
      replicas.bus
        .publish('events', { orgId, seq })
        .catch((e: unknown) => o.onError?.(e, 'events'));
    });
    // Reads the database for each event another server announces; those reads are finished before the database closes.
    const track = (p: Promise<void>): void => {
      const t = p
        .catch((err: unknown) => o.onError?.(err, 'events'))
        .finally(() => remoteReads.delete(t));
      remoteReads.add(t);
    };
    stopHearing.push(
      replicas.bus.subscribe('events', (m) => {
        if (closed) return;
        const e = m as { orgId: OrgId; seq: number };
        track(db.events.deliverRemote(e.orgId, e.seq));
      }),
      replicas.bus.onResync(() => {
        if (!closed) track(db.events.catchUp());
      }),
    );
  }
  // What an organisation has that is a file on a single server is a document in the database when that disk is not the only
  // one, or does not last. A write is announced so the others are quick to take it in; they are right without that.
  const shared =
    o.objectStorage || replicas
      ? new SharedDocuments(db.documents, (orgId, key) => {
          replicas?.bus
            .publish('documents', { orgId, key })
            .catch((e: unknown) => o.onError?.(e, 'documents'));
        })
      : undefined;
  const locks: OrgLocks = shared
    ? new LeaseLocks(db.orgLeases, {
        ...(o.replicas?.leaseMs ? { ttlMs: o.replicas.leaseMs } : {}),
        onError: (e) => o.onError?.(e, 'locks'),
      })
    : localLocks;
  const ids = new UlidIdGenerator();
  // What a server kept before organisations had places of their own is the built-in organisation's: move it there.
  await migrateLocalStorage(o.home);
  const orgs = new OrgRegistry(db.store.organizations);
  await orgs.load();
  const known = (orgId: OrgId): boolean => orgs.has(orgId);
  // Secrets the platform knows about (the ones it passes to agents, the tokens it issues) are masked before anything is
  // recorded, so they never reach the ledger.
  const redactor = new Redactor();
  for (const [k, v] of Object.entries(process.env))
    if (k.startsWith('KRAMA_SECRET_')) redactor.addValue(v, 'secret');
  // The activity feed and the live view read the event log, so what goes into it is masked as well.
  const events = maskedEvents(db.events, redactor);
  const envSecrets = new EnvSecretResolver();
  // What this process resolves for itself (the built-in organisation's in-process agents and packs): the environment,
  // as before, then the built-in organisation's own secret store when it has set one there.
  const secrets: SecretResolver = {
    resolve: async (ref) => {
      const v = (await envSecrets.resolve(ref)) ?? (await orgSecrets.resolveLocal(ORG_LOCAL, ref));
      redactor.addValue(v, `secret:${ref}`);
      return v;
    },
  };
  // The audit ledger keeps each organisation's chains apart, and so do the blob store and the transcript: a run is
  // recorded in the ledger and blobs of the organisation it belongs to.
  const ledgers = (auditDb ?? db).ledger;
  const objects =
    o.objectStorage &&
    objectStores({
      storage: o.objectStorage,
      encrypted: objectsEncrypted,
      tmpDir: join(o.home, 'tmp', 'uploads'),
      catalogFor: (orgId) => db.store.forOrg(orgId).artifacts,
      ids,
      clock,
      known,
    });
  const auditBlobs =
    objects?.auditBlobs ??
    new FsAuditBlobsRoot({
      dirFor: (orgId) => orgStorePath(o.home, orgId, 'audit-blobs'),
      known,
    });
  const transcripts = new OrgTranscripts({
    ledger: ledgers,
    blobs: auditBlobs,
    redactor,
    known,
    ...(o.onError ? { onError: (e, where) => o.onError!(e, where) } : {}),
  });
  const transcript = transcripts.forOrg(ORG_LOCAL);
  // The control plane's endpoints agents call through their stand-ins; known once they listen (below).
  const listening: { mcp?: string; events?: string } = {};
  // Agents fetch an attached file by a one-use link on this server; through a runner that call goes via its stand-in.
  const downloads: Krama['downloads'] = {
    tickets: new TicketStore(
      undefined,
      undefined,
      replicas && {
        relay: replicas.relay,
        replicaId: replicas.id,
        live: (id) => replicas.membership.isLive(id),
      },
    ),
    baseUrl: o.publicUrl,
  };
  // What the runners need from the engine's ports, which exist only after them.
  const late: {
    forOrg?: (orgId: OrgId) => Ports;
    delivery?: AttachmentDelivery;
    secretStore?: OrgSecretStore;
    machineHealth?: MachineHealthService;
    place?: NonNullable<Parameters<typeof createAgentRunners>[0]['place']>;
  } = {};
  // A runner names a run and nothing else, so the run says which organisation it is in: the one whose store holds it.
  const attachedTo = async (runId: string) => {
    for (const orgId of orgs.list()) {
      const ports = late.forOrg?.(orgId);
      const got = await ports?.store.runs.get(runId);
      if (got) return { run: got.value.run, ports: ports!, orgId };
    }
    return undefined;
  };
  // The hub is built just below; the version policy reaches back to it for the runners that are connected.
  const hubOf: { current?: AgentRunners['hub'] } = {};
  // The sandbox service needs the provisioner the hub's runners make, and the provisioner needs its answers: it is bound after.
  const sandboxLate: { service?: SandboxService } = {};
  // With several servers, one at a time reaps sandboxes (a lease on the database), and what counts as an orphan is read from
  // the shared state: a server never removes a sandbox because it does not hold it itself.
  const reapElection = replicas
    ? new LeaderElection({
        store: db.leader,
        name: 'sandbox-reaper',
        replicaId: replicas.id,
        ttlMs: 150_000,
        ...(o.onError ? { onError: o.onError } : {}),
      })
    : undefined;
  const sandboxIsLive = replicas
    ? sandboxLiveness({
        knows: (orgId) => orgs.has(orgId as OrgId),
        status: async (orgId, runId) =>
          (await engines.forOrg(orgId as OrgId).ports.store.runs.get(runId as Run['id']))?.value.run
            .status,
        isTerminal: (status) => isTerminalRun(status as Run['status']),
        lease: (orgId, runId) => replicas.ownership.lease(orgId as OrgId, runId),
        now: () => clock.now(),
      })
    : undefined;
  const sandboxMetrics = new SandboxMetrics(
    async () => (await sandboxLate.service?.states()) ?? [],
  );
  const runnerUpdates = new RunnerUpdateService({
    runners: identity.runners,
    // One document for the deployment: in the database when several servers share it or the home does not last, else a file.
    rollout:
      o.rolloutStore ??
      (shared ? db.rollout : new FileRolloutStore(join(o.home, 'runner-rollout.json'))),
    audit: (orgId, kind, actor, subject, detail) => controlFor(orgId)(kind, actor, subject, detail),
    versions: (orgId) =>
      hubOf.current
        ?.runners({ orgId, connected: true })
        .filter((r) => r.kind === 'client')
        .map((r) => r.version) ?? [],
    onChanged: () => hubOf.current?.refreshUpdates(),
    ...(o.onError ? { onError: o.onError } : {}),
  });
  // One person or many: on a shared server the server's own runner never uses the machine's subscription login.
  const sharedServer = sharedServerCheck(identity.directory);
  const agentTools =
    o.wrappersDir && !o.resolveCommand
      ? new AgentTools({
          root: o.wrappersDir,
          ...(o.onNotice ? { log: o.onNotice } : {}),
          // What was just installed (or could not be) is told to placement and to the System health page.
          onChange: (ids) => void runners.inProcess.checkBackends(ids).catch(() => undefined),
        })
      : undefined;
  const runners: AgentRunners = createAgentRunners({
    orgId: ORG_LOCAL,
    ...(agentTools ? { tools: agentTools } : {}),
    modelCredentials: async (orgId, id) =>
      late.machineHealth ? late.machineHealth.credentialsFor(orgId as OrgId, id) : 'none',
    sharedServer,
    updates: runnerUpdates.advisor(),
    backends,
    runtime: {
      ids,
      clock,
      secrets,
      dataDir: join(o.home, 'agents-data'),
      ...(o.resolveCommand ? { resolveCommand: o.resolveCommand } : {}),
    },
    endpoints: () => ({ ...listening, artifacts: downloads.baseUrl }),
    // Which runner an agent starts on is what its run's placement decided (the planner is wired once the engine exists).
    place: (spec, runnersNow, runId) => late.place!(spec, runnersNow, runId),
    // A call one agent makes to an agent on another runner is relayed by the hub and written to the run's transcript
    // there, in the organisation the hub has on record for the calling agent.
    relay: {
      tap: createRelayTap((_runId, orgId) =>
        known(orgId as OrgId) ? transcripts.forOrg(orgId as OrgId) : undefined,
      ),
    },
    ...(o.runnerGrace ? { runnerGrace: o.runnerGrace } : {}),
    ...(replicas
      ? { replicas: replicas.hub, joinKey: new Uint8Array(identity.deriveKey('join-tokens')) }
      : {}),
    // A runner fetches the files a run was given for itself, through its link, when it starts an agent in the workspace.
    inputs: async (runId) => {
      const found = await attachedTo(runId);
      const delivery = late.delivery;
      if (!found || (delivery !== 'workspace' && delivery !== 'both')) return [];
      return (await attachedFiles(found.ports, found.run, delivery)).map((f) => ({
        artifactId: f.id,
        name: f.name,
        mediaType: f.mediaType,
        size: f.size,
        sha256: f.sha256,
      }));
    },
    runArtifact: async (runId, artifactId) => {
      const found = await attachedTo(runId);
      if (!found || !(found.run.input.attachments ?? []).includes(artifactId as never))
        return undefined;
      const { ports } = found;
      const a = await ports.artifacts.get(artifactId as never);
      if (!a) return undefined;
      return {
        size: a.size,
        read: async (range) => (await ports.artifacts.read(artifactId as never, range))?.bytes,
      };
    },
    // What each agent turn changed in its workspace, as a runner uploads it, is recorded in the run's transcript.
    changes: workspaceChangesSink({
      portsOf: (orgId) => late.forOrg?.(orgId as OrgId),
      ...(o.onError ? { onError: (e, where) => o.onError!(e, where) } : {}),
    }),
    // Each agent's events are recorded in the log of the organisation it works for.
    events: ({ orgId, ...e }) => events.forOrg(orgId as OrgId).append(e),
    // The built-in organisation's store is the environment; another organisation has none until M13.4c.
    // Every organisation's values come from its own secret store; the built-in organisation's environment comes first.
    // Late-bound: the secret service needs the control recorder, which is made after the runners.
    secretStore: (orgId, ref) => late.secretStore!(orgId, ref),
    onSecretsIssued: (r) => {
      void orgSecrets
        .used(r.orgId as OrgId, r.issued, r)
        .catch((e: unknown) => o.onError?.(e, 'secrets'));
    },
    ...(o.hosted
      ? {
          hosted: {
            provisioner: ({ tokens, connections }) => {
              if (o.hostedProvisioner) return o.hostedProvisioner({ tokens, connections });
              const hosted = o.hosted!;
              const log = (line: string) => o.onError?.(new Error(line), 'sandbox');
              if (hosted.kind === 'kubernetes' && hosted.kubernetes) {
                const k = hosted.kubernetes;
                const provisioner = new KubernetesProvisioner({
                  image: hosted.image,
                  controlUrl: hosted.controlUrl,
                  tokens,
                  connections,
                  mode: k.mode,
                  runtimeClassName: k.runtimeClassName,
                  ...(k.kubeconfig ? { kubeconfig: k.kubeconfig } : {}),
                  ...(k.context ? { context: k.context } : {}),
                  ...(k.inCluster ? { inCluster: true } : {}),
                  ...(k.owner ? { owner: k.owner } : {}),
                  ...(k.namespacePrefix ? { namespacePrefix: k.namespacePrefix } : {}),
                  ...(k.imagePullPolicy ? { imagePullPolicy: k.imagePullPolicy } : {}),
                  ...(k.imagePullSecrets ? { imagePullSecrets: k.imagePullSecrets } : {}),
                  ...(k.nodeSelector ? { nodeSelector: k.nodeSelector } : {}),
                  ...(k.tolerations
                    ? {
                        tolerations: k.tolerations.map((t) => ({
                          ...(t.key ? { key: t.key } : {}),
                          operator: t.operator,
                          ...(t.value !== undefined ? { value: t.value } : {}),
                          ...(t.effect
                            ? {
                                effect: t.effect as 'NoSchedule' | 'PreferNoSchedule' | 'NoExecute',
                              }
                            : {}),
                        })),
                      }
                    : {}),
                  ...(sandboxIsLive ? { isLive: sandboxIsLive } : {}),
                  ...(reapElection ? { reapGate: () => reapElection.campaign() } : {}),
                  ...(k.priorityClass ? { priorityClass: k.priorityClass } : {}),
                  ...(k.protectClaimed ? { protectClaimed: true } : {}),
                  // With the pool controller on, it owns the size of each organisation's warm pool.
                  ...(hosted.pool ? { autoscaledWarmPools: true } : {}),
                  ...(k.dense
                    ? {
                        dense: {
                          runsPerPod: k.dense.runsPerPod,
                          maxPods: k.dense.maxPods,
                          ...(k.dense.cpus || k.dense.memoryMb
                            ? {
                                resources: {
                                  ...(k.dense.cpus ? { cpus: k.dense.cpus } : {}),
                                  ...(k.dense.memoryMb ? { memoryMb: k.dense.memoryMb } : {}),
                                },
                              }
                            : {}),
                        },
                      }
                    : {}),
                  ...(k.defaultConcurrentRuns
                    ? { defaultConcurrentRuns: k.defaultConcurrentRuns }
                    : {}),
                  ...(k.warmPoolSize !== undefined ? { warmPoolSize: k.warmPoolSize } : {}),
                  ...(k.sandboxApi ? { sandboxApi: k.sandboxApi } : {}),
                  ...(k.extensionsApi ? { extensionsApi: k.extensionsApi } : {}),
                  ...(k.bindClusterRole ? { bindClusterRole: k.bindClusterRole } : {}),
                  egress: {
                    cidrs: k.egress.cidrs,
                    hosts: k.egress.hosts,
                    internetPorts: k.egress.internetPorts,
                    ...(k.egress.controlPlane ? { controlPlane: k.egress.controlPlane } : {}),
                    ...(k.egress.dnsCidrs ? { dns: { cidrs: k.egress.dnsCidrs } } : {}),
                  },
                  // The organisation's own quota sets how many sandboxes its namespace may hold at once.
                  org: async (orgId) => {
                    const resources = await sandboxLate.service?.classResources(orgId as OrgId);
                    return {
                      concurrentRuns: (await engines.forOrg(orgId as OrgId).quotas.limits()).limits
                        .concurrentRuns,
                      ...(resources ? { resources } : {}),
                    };
                  },
                  log,
                });
                provisioner.startReaper(60_000, (e) => o.onError?.(e, 'sandbox-reaper'));
                return provisioner;
              }
              return new DockerProvisioner({
                image: hosted.image,
                controlUrl: hosted.controlUrl,
                tokens,
                connections,
                ...(hosted.host ? { host: hosted.host } : {}),
                ...(hosted.network ? { network: hosted.network } : {}),
                ...(hosted.owner ? { owner: hosted.owner } : {}),
                ...(hosted.runtime ? { runtime: hosted.runtime } : {}),
                ...(hosted.pull ? { pull: hosted.pull } : {}),
                ...(hosted.workspace ? { workspace: hosted.workspace } : {}),
                log,
              });
            },
            // An agent is hosted when its run's placement says so (ADR-0035), whichever provisioner makes the sandbox.
            isHosted: async (runId, agentKey) => {
              const found = await attachedTo(runId);
              const decided = agentKey ? found?.run.placement?.agents[agentKey] : undefined;
              // A run placed before this decision, or a schedule that fell back to a sandbox, says so on the run itself.
              if (decided) return decided.where.type === 'hosted';
              return found?.run.target?.type === 'hosted';
            },
            isRunOver: async (runId) => {
              const rec = await engine.ports.store.runs.get(runId as Run['id']);
              return !rec || isTerminalRun(rec.value.run.status);
            },
            request: { resources: o.hosted.resources },
            // The organisation's own choice of sandbox tier, and what became of each request (M13.6c).
            tierOf: async (orgId) => (await sandboxLate.service?.tierOf(orgId as OrgId)) ?? 'run',
            onStart: (e) => {
              sandboxMetrics.record({
                tier: e.granted,
                warm: e.warm,
                outcome: 'ok',
                seconds: e.ms / 1000,
              });
              // Only a sandbox of the run's own is new demand on the pool; a place in a dense one is not.
              if (e.granted === 'run')
                void engines
                  .forOrg(e.orgId as OrgId)
                  .ports.store.counters.add(COUNTER.sandboxStarts, 1)
                  .catch((err: unknown) => o.onError?.(err, 'sandbox-starts'));
            },
            onStartFailed: (e) =>
              sandboxMetrics.record({
                tier: e.requested,
                warm: false,
                outcome: 'failed',
                seconds: e.ms / 1000,
              }),
          },
        }
      : {}),
    // A run that was hibernated while it waited is put back before any agent of it is placed, and an agent that takes
    // the place of one it had takes its instance id.
    awake: (runId, orgId) => engines.forOrg(orgId as OrgId).hibernation.ensureAwake(runId),
    instanceFor: (spec, runId, orgId) =>
      engines.forOrg(orgId as OrgId).hibernation.claimInstance(runId, {
        definitionId: spec.definition.id,
        role: spec.definition.role,
      }),
    maskSecret: (value, ref) => redactor.addValue(value, `secret:${ref}`),
    // A spawn held for approval on its runner's machine shows on its run, in the run's organisation, until it is answered.
    onConsent: async (e) => {
      const runs = engines.forOrg(e.orgId as OrgId).runs;
      await runs.noteConsent(...runConsentOf(e, clock.now().toISOString()));
      // Nobody can approve an agent on the machine during a run nobody started there: its owner is told what to do.
      if (e.state === 'timed_out' && e.consent.unattended)
        await runs.noteUnattendedApproval(e.runId, {
          name: e.consent.name,
          ...(e.consent.machine ? { machine: e.consent.machine } : {}),
          code: e.consent.code,
          message: e.message,
        });
    },
    // What the run's pack setting was when the run was created; a run from before the setting keeps the sandbox.
    sandboxSetting: async (runId, orgId) =>
      (await engines.forOrg(orgId as OrgId).ports.store.runs.get(runId as Run['id']))?.value.run
        .sandbox?.setting ?? 'on',
    onSandboxed: (e) =>
      engines
        .forOrg(e.orgId as OrgId)
        .runs.noteSandbox(e.runId, e.agentKey ?? e.agentId, e.sandbox),
    // A run a schedule or a webhook started has nobody at the machine to approve anything.
    unattended: async (runId, orgId) => {
      const rec = await engines.forOrg(orgId as OrgId).ports.store.runs.get(runId);
      const type = rec?.value.run.trigger.type;
      return type === 'schedule' || type === 'webhook' || type === 'event';
    },
    // A runner over its organisation's limit is refused before it says anything (the server's own runner is not counted).
    admit: async (identity, connectedOthers) => {
      if (identity.kind === 'inprocess') return undefined;
      const refusal = await engines
        .forOrg(identity.orgId as OrgId)
        .quotas.runnerRefusal(connectedOthers);
      return refusal ? `quota_exceeded: ${refusal.message}` : undefined;
    },
    ...(o.onError ? { onError: o.onError } : {}),
  });
  hubOf.current = runners.hub;
  const runtime = runners.runtime;
  /** Records what the server itself did (an install, an update) on an organisation's control chain. */
  const controlFor =
    (orgId: OrgId) =>
    async (
      kind: string,
      actor: ActorRef,
      subject: { type: string; id: string },
      detail: Record<string, unknown>,
    ): Promise<void> => {
      await ledgers.forOrg(orgId).append({
        chain: 'control',
        actor: {
          type: actor.type === 'schedule' ? 'system' : actor.type,
          id: actor.id,
          ...(actor.role ? { role: actor.role } : {}),
        },
        kind,
        source: actor.type === 'system' ? 'system' : 'api',
        sourceEventId: ids.next('aud'),
        payload: { subject, ...(actor.name ? { actorName: actor.name } : {}), detail },
      });
    };
  // Sandbox pools (M13.6c): what each organisation chose, what the platform offers, and the controller that sizes warm pools.
  const kubernetes = o.hosted?.kind === 'kubernetes' ? o.hosted.kubernetes : undefined;
  const provisioner = runners.hosted?.provisioner as
    (RunnerProvisioner & Partial<SandboxPools>) | undefined;
  const pools: SandboxPools | undefined =
    provisioner?.observe && provisioner.resizeWarmPool
      ? {
          observe: () => provisioner.observe!(),
          resizeWarmPool: (id, n) => provisioner.resizeWarmPool!(id, n),
        }
      : undefined;
  const poolDemand = {
    async demandOf(orgId: string) {
      if (!orgs.has(orgId as OrgId)) return undefined;
      const engine = engines.forOrg(orgId as OrgId);
      const usage = await engine.quotas.usage(0);
      return {
        startsTotal: await engine.ports.store.counters.get(COUNTER.sandboxStarts),
        queuedRuns: usage.queuedRuns,
        activeRuns: usage.usage.concurrentRuns,
        concurrentRuns: usage.limits.concurrentRuns,
        tier: (await sandboxLate.service?.tierOf(orgId as OrgId)) ?? 'run',
      };
    },
  };
  let poolElection: LeaderElection | undefined;
  let poolController: PoolController | undefined;
  if (o.hosted?.pool && pools) {
    const p = o.hosted.pool;
    poolElection = new LeaderElection({
      store: db.leader,
      name: 'sandbox-pools',
      replicaId: replicas?.id ?? `srv_${randomBytes(6).toString('hex')}`,
      // Renewed every round: a leader that stops is replaced after a few rounds, not after a long wait.
      ttlMs: Math.max(30_000, p.intervalSec * 3000),
      ...(o.onError ? { onError: o.onError } : {}),
    });
    poolController = new PoolController({
      pools,
      demand: poolDemand,
      election: poolElection,
      policy: {
        windowMs: p.windowMin * 60_000,
        leadMs: p.leadMin * 60_000,
        platformCap: p.cap,
        scaleDownAfterMs: p.scaleDownMin * 60_000,
      },
      everyMs: p.intervalSec * 1000,
      ...(o.onError ? { onError: o.onError } : {}),
    });
  }
  sandboxMetrics.isLeader(() => poolElection?.isLeader() ?? false);
  const sandboxes = new SandboxService({
    store: identity.runners,
    hosted: o.hosted !== undefined,
    ...(kubernetes?.dense
      ? {
          dense: {
            enabled: true,
            runsPerPod: kubernetes.dense.runsPerPod,
            maxPods: kubernetes.dense.maxPods,
            orgs: kubernetes.dense.orgs,
          },
        }
      : {}),
    ...(kubernetes?.classes ? { classes: kubernetes.classes } : {}),
    ...(kubernetes?.defaultClass ? { defaultClass: kubernetes.defaultClass } : {}),
    ...(pools ? { pools } : {}),
    ...(poolController ? { controller: poolController } : {}),
    demand: poolDemand,
    record: (orgId, kind, actor, subject, detail) =>
      controlFor(orgId)(kind, actor, subject, detail),
    ...(o.clock ? { now: () => new Date(o.clock!.now()) } : {}),
  });
  sandboxLate.service = sandboxes;
  const packSandboxes = new PackSandboxService({
    store: identity.runners,
    record: (orgId, kind, actor, subject, detail) =>
      controlFor(orgId)(kind, actor, subject, detail),
    ...(o.clock ? { now: () => new Date(o.clock!.now()) } : {}),
  });
  // Each organisation's secrets are sealed under a key derived for it from the deployment's identity key (ADR-0036).
  const secretBox = (orgId: OrgId): SecretBox => identity.orgSecretBox(orgId);
  const externalFetch =
    o.externalSecrets?.fetch ??
    providerFetch({
      allowLoopback: !!o.externalSecrets?.allowLoopback,
      ...(o.externalSecrets?.proxy ? { proxy: o.externalSecrets.proxy } : {}),
      ...(o.externalSecrets?.privateNetwork
        ? { privateNetwork: o.externalSecrets.privateNetwork }
        : {}),
    });
  const secretsNetwork = o.externalSecrets?.privateNetwork;
  const orgSecrets = new OrgSecretService({
    store: new PgOrgSecretStore(db.db, db.rls, secretBox),
    audit: (orgId, kind, actor, subject, detail) => controlFor(orgId)(kind, actor, subject, detail),
    external: (s) => new VaultKv2({ ...s, fetch: externalFetch }),
    ...(secretsNetwork && !secretsNetwork.empty
      ? { privateNetwork: (address: string) => onPrivateNetwork(secretsNetwork, address) }
      : {}),
    mask: (value, ref) => redactor.addValue(value, `secret:${ref}`),
    ...(o.clock ? { now: () => new Date(o.clock!.now()) } : {}),
  });
  // The tool catalogue describes tools and writes each backend's entry. It reads where a tool is used from the agents'
  // own entries (the Studio's drafts and the packs in use); nothing an agent runs with comes from it.
  const tools: ToolCatalogueService = new ToolCatalogueService({
    store: new PgToolCatalogueStore(db.db, db.rls),
    shipped: shippedTools(o.engineVersion ?? '0.0.0'),
    audit: (orgId, kind, actor, subject, detail) => controlFor(orgId)(kind, actor, subject, detail),
    uses: async (orgId) => {
      const home = await homeOf(orgId);
      const out: AgentToolEntry[] = [];
      const read = async (
        where: AgentToolEntry['where'],
        pack: string,
        doc: Promise<{
          outline: { agents: { id: string; tools: { name: string; target: string }[] }[] };
        }>,
      ) => {
        const d = await doc.catch(() => undefined);
        for (const a of d?.outline.agents ?? [])
          for (const t of a.tools)
            out.push({ where, pack, agent: a.id, name: t.name, target: t.target });
      };
      const drafts = await home.studio.list().catch(() => []);
      for (const p of drafts) await read('studio', p.name, home.studio.document(p.name));
      const authored = new Set(drafts.map((p) => p.name));
      for (const p of await home.packs.list().catch(() => []))
        if (!authored.has(p.name))
          await read('installed', p.name, home.studio.installedDocument(p.id));
      return out;
    },
    ...(o.clock ? { now: () => new Date(o.clock!.now()) } : {}),
  });
  // Every agent of every pack an organisation has, as the Studio reads it. Reading each pack takes a while and the
  // catalogue asks on every list, so the answer is kept for a moment and dropped whenever the organisation's record gets
  // a new entry (a save, an install, a publish).
  const packAgentsKept = new Map<
    OrgId,
    { at: number; stamp?: string | undefined; value: Promise<PackAgentEntry[]> }
  >();
  const forgetPackAgents = (orgId: OrgId): void => void packAgentsKept.delete(orgId);
  const packAgents = async (orgId: OrgId): Promise<PackAgentEntry[]> => {
    // Another server may have changed something: this says at which versions the organisation is.
    if (shared) await homeOf(orgId);
    const stamp = stamps.get(orgId);
    const kept = packAgentsKept.get(orgId);
    if (kept && kept.stamp === stamp && Date.now() - kept.at < 30_000) return kept.value;
    const value = (async () => {
      const home = await homeOf(orgId);
      const out: PackAgentEntry[] = [];
      const read = async (
        where: PackAgentEntry['where'],
        pack: string,
        doc: Promise<{ outline: { agents: StudioOutlineAgent[] } }>,
      ) => {
        const d = await doc.catch(() => undefined);
        for (const a of d?.outline.agents ?? [])
          out.push({
            where,
            pack,
            agent: a.id,
            kind: a.kind,
            source: a.source,
            role: a.role,
            description: a.description,
            backend: a.backend?.id,
            model: a.model,
            tools: a.tools.map((t) => ({ name: t.name, target: t.target })),
            // The variable and, for an external agent, the name its token is kept under: never a value.
            secrets: a.secrets.map((x) => x.variable),
            ...(a.external
              ? {
                  external: {
                    agentCardUrl: a.external.agentCardUrl,
                    auth: a.external.auth,
                    tokenSecret: a.secrets[0]?.secret,
                  },
                }
              : {}),
          });
      };
      const drafts = await home.studio.list().catch(() => []);
      for (const p of drafts) await read('studio', p.name, home.studio.document(p.name));
      const authored = new Set(drafts.map((p) => p.name));
      for (const p of await home.packs.list().catch(() => []))
        if (!authored.has(p.name))
          await read('installed', p.name, home.studio.installedDocument(p.id));
      return out;
    })();
    packAgentsKept.set(orgId, { at: Date.now(), stamp, value });
    value.catch(() => forgetPackAgents(orgId));
    return value;
  };
  // The agent catalogue is the agent pool found by purpose: the reviewed agents that ship with this build and the ones an
  // organisation installed from git. Choosing one writes it into a pack; a run reads the pack and never this.
  const agentCatalogue: AgentCatalogueService = new AgentCatalogueService({
    shipped: reviewedAgents(o.officialSource ?? DEFAULT_OFFICIAL_SOURCE),
    state: shared
      ? new DocumentAgentCatalogueState((orgId) =>
          shared.document<AgentCatalogueDocument>(orgId, DOCUMENTS.agentCatalogue),
        )
      : new FileAgentCatalogueState((orgId) => orgStorePath(o.home, orgId, 'agent-pool')),
    installed: async (orgId) => {
      const pool = (await homeOf(orgId)).agentPool;
      return pool.installed().map((definition) => ({
        definition,
        tools: pool.toolEntries(definition),
      }));
    },
    tools: (orgId) => tools.list(orgId, {}),
    backends: () =>
      backends.list().map((b) => ({
        id: b.id,
        label: b.label,
        allowed: !o.policy?.allowedBackends?.length || o.policy.allowedBackends.includes(b.id),
      })),
    uses: (orgId) => packAgents(orgId),
    home: async (orgId) => {
      const infos = backends.list();
      return (await (await homeOf(orgId)).gitHome.agents()).map((a): HomeAgent => {
        const read = outlineAgent(a.name, { config: a.config }, infos);
        const card = a.config['agentCard'];
        const skills =
          typeof card === 'object' && card !== null && Array.isArray((card as Obj)['skills'])
            ? ((card as Obj)['skills'] as unknown[])
            : [];
        return {
          repository: a.repository,
          url: a.url,
          dir: a.dir,
          sha: a.sha,
          name:
            typeof card === 'object' && card !== null && typeof (card as Obj)['name'] === 'string'
              ? ((card as Obj)['name'] as string)
              : a.name,
          backend: read.backend?.id ?? a.backend,
          description: read.description,
          purposes: [
            ...new Set(
              skills.flatMap((x) => {
                const k = (typeof x === 'object' && x !== null ? x : {}) as Obj;
                return [k['name'], ...(Array.isArray(k['tags']) ? k['tags'] : [])].filter(
                  (w): w is string => typeof w === 'string',
                );
              }),
            ),
          ],
          model: read.model,
          tools: read.tools.map((t) => ({ name: t.name, target: t.target })),
          // The variables its config reads, apart from the ones Krama itself provides.
          secrets: [
            ...new Set(
              [...JSON.stringify(a.config).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(
                (m) => m[1]!,
              ),
            ),
          ].filter((v) => !KRAMA_VARS.includes(v)),
        };
      });
    },
    audit: (orgId, kind, actor, subject, detail) => controlFor(orgId)(kind, actor, subject, detail),
    ...(o.clock ? { now: () => new Date(o.clock!.now()) } : {}),
  });
  late.secretStore = brokerSecretStore({
    secrets: orgSecrets,
    localOrg: ORG_LOCAL,
    env: envSecrets,
    ...(o.onError ? { onError: o.onError } : {}),
  });
  // Each organisation has mirrors, work trees and a lock file of its own: never shared, so a private repository one
  // organisation can fetch is never fetched into, or served from, another's (ADR-0015, ADR-0036).
  // The official source was chosen by whoever runs this server: it is read like any source, and is not one more thing to
  // allow or to consent to. Every permission one of its packs asks for still is.
  const officialPattern = o.officialSource ? normalizeRemote(o.officialSource.url) : undefined;
  const allowList = o.sources?.allow
    ? [...o.sources.allow, ...(officialPattern ? [officialPattern] : [])]
    : undefined;
  const trustedList =
    o.sources?.trusted || officialPattern
      ? [...(o.sources?.trusted ?? []), ...(officialPattern ? [officialPattern] : [])]
      : undefined;
  const readOnly = (url: string): boolean => isReadOnlySource(url, o.officialSource);
  // The repositories Krama writes. With object storage the copy that counts is there and the disk is a cache; on a disk that
  // servers share they are changed by one server at a time.
  const repositories = new Map<OrgId, Repositories>();
  const repositoriesFor = (orgId: OrgId): Repositories => {
    let r = repositories.get(orgId);
    if (!r) {
      r =
        shared && o.objectStorage
          ? new KeptRepositories({
              orgId,
              storage: o.objectStorage,
              documents: shared,
              locks,
              git: o.sources?.git ?? new Git(),
              ...(o.onError ? { onError: o.onError } : {}),
            })
          : shared
            ? new DiskRepositories((own, work) =>
                locks.run(orgId, `repository/${own.kind}/${own.name}`, work),
              )
            : new DiskRepositories();
      repositories.set(orgId, r);
    }
    return r;
  };
  /** The Studio repository an address of this installation's own scheme names. */
  const studioAt = (orgId: OrgId, url: string) =>
    shared && url.startsWith(STUDIO_SCHEME)
      ? studioRepository(orgStudioPath(o.home, orgId), url.slice(STUDIO_SCHEME.length))
      : undefined;
  const orgSources = new OrgSources({
    rootFor: (orgId) => orgStorePath(o.home, orgId, 'sources'),
    // What an organisation's people make in the Studio is a source of its own, read and pinned like any other.
    localFor: (orgId) => [shared ? STUDIO_SCHEME : orgStudioPath(o.home, orgId)],
    // A repository of the organisation's git home is read from the clone Krama keeps of it, so what was committed here
    // can be used before it is pushed and reading it needs no credential.
    originFor: (orgId) => (url) => {
      const own = studioAt(orgId, url);
      if (own) return existsSync(join(own.dir, '.git')) ? own.dir : undefined;
      return gitHomes.get(orgId)?.cloneOf(url);
    },
    ...(shared
      ? {
          holdFor: (orgId) => async (url, read) => {
            const own = studioAt(orgId, url);
            if (own) {
              await repositoriesFor(orgId).fresh(own);
              return read();
            }
            const home = gitHomes.get(orgId);
            return home ? home.hold(url, read) : read();
          },
          lockFor: (orgId) => shared.document<LockFile>(orgId, DOCUMENTS.sources),
        }
      : {}),
    common: {
      ...(o.sources?.git ? { git: o.sources.git } : {}),
      ...(allowList ? { allow: allowList } : {}),
      ...(o.sources?.requireSigned ? { requireSigned: true } : {}),
    },
    known,
    // What the platform does with other people's repositories is part of the record, whoever asked.
    onEvent: (orgId, e: SourceEvent) => {
      if (e.type === 'source.fetched') return;
      void controlFor(orgId)(
        e.type,
        { type: 'system', id: 'engine' },
        { type: 'source', id: 'url' in e ? e.url : e.entry.url },
        { ...e },
      ).catch((err: unknown) => o.onError?.(err, 'sources'));
    },
  });
  const ACTIVE = [
    'planning',
    'running',
    'paused',
    'awaiting_decision',
    'blocked',
    'interrupted',
  ] as const;
  const gitHomes = new Map<OrgId, GitHome>();
  interface OrgHome {
    gitHome: GitHome;
    sources: Sources;
    packs: PackManager;
    agentPool: AgentPool;
    studio: StudioService;
  }
  // Opened the first time an organisation needs them (the built-in one's at start-up). Packs that ship with this build
  // (`o.packs`) and definitions that ship with it (`o.definitions`) are the same for every organisation and read-only;
  // what an organisation installs is its own.
  const homes = new Map<OrgId, Promise<OrgHome>>();
  const opened = new Map<OrgId, OrgHome>();
  /** At which versions an organisation's documents were when this server last looked. */
  const stamps = new Map<OrgId, string>();
  /** Takes in what other servers changed since: one question to the database, and the documents that are newer. */
  const upToDate = async (docs: DocumentStorage, orgId: OrgId, home: OrgHome): Promise<void> => {
    const now = await docs.versions(orgId);
    const moved = (key: string, version: string) =>
      (now.get(key)?.version ?? NO_DOCUMENT) !== version;
    if (moved(DOCUMENTS.gitHome, home.gitHome.version)) await home.gitHome.refresh();
    if (moved(DOCUMENTS.packs, home.packs.version)) await home.packs.refresh();
    if (moved(DOCUMENTS.agentPool, home.agentPool.version) || home.agentPool.incomplete)
      await home.agentPool.refresh();
    stamps.set(
      orgId,
      [...now]
        .filter(([key]) => !key.startsWith(PREVIEWS))
        .map(([key, v]) => `${key}@${v.version}`)
        .sort()
        .join('\n'),
    );
  };
  if (shared && replicas) {
    const look = (orgIds: Iterable<OrgId>): void => {
      for (const orgId of orgIds) {
        const home = opened.get(orgId);
        if (closed || !home) continue;
        const t: Promise<void> = upToDate(shared, orgId, home)
          .catch((e: unknown) => o.onError?.(e, 'documents'))
          .finally(() => remoteReads.delete(t));
        remoteReads.add(t);
      }
    };
    stopHearing.push(
      replicas.bus.subscribe('documents', (m) => look([(m as { orgId: OrgId }).orgId])),
      replicas.bus.onResync(() => look(opened.keys())),
    );
  }
  const homeOf = async (orgId: OrgId): Promise<OrgHome> => {
    const home = await openHome(orgId);
    if (shared) await upToDate(shared, orgId, home);
    return home;
  };
  const openHome = (orgId: OrgId): Promise<OrgHome> => {
    let home = homes.get(orgId);
    if (!home) {
      home = (async (): Promise<OrgHome> => {
        const control = controlFor(orgId);
        const gitHome = await GitHome.open({
          dir: orgGitHomePath(o.home, orgId),
          repositories: repositoriesFor(orgId),
          ...(shared
            ? { settings: shared.document<GitHomeSettings>(orgId, DOCUMENTS.gitHome) }
            : {}),
          ...(o.sources?.git ? { git: o.sources.git } : {}),
          secret: async (name) => late.secretStore?.(orgId, name),
          secretNames: async () => (await orgSecrets.list(orgId)).map((x) => x.name),
          allowed: (url) => remoteAllowed(url, o.sources?.allow),
          readOnly,
          ...(o.sources?.allowLocalHome ? { allowLocal: true } : {}),
          ...(o.sources?.gitHomeRetryMs !== undefined
            ? {
                retry:
                  o.sources.gitHomeRetryMs === false
                    ? (false as const)
                    : { delaysMs: o.sources.gitHomeRetryMs },
              }
            : {}),
          mask: (value) => redactor.addValue(value, 'secret:git-home'),
          audit: (kind, actor, subject, detail) => {
            forgetPackAgents(orgId);
            return control(kind, actor, subject, detail);
          },
          ...(o.clock ? { now: () => new Date(o.clock!.now()) } : {}),
        });
        gitHomes.set(orgId, gitHome);
        const sources = await orgSources.forOrg(orgId);
        // Whatever is recorded for the organisation may have changed what its packs hold.
        const audit: typeof control = (...a) => {
          forgetPackAgents(orgId);
          return control(...a);
        };
        const installs = <T>(work: () => Promise<T>): Promise<T> =>
          locks.run(orgId, 'packages', work);
        const packs = await PackManager.open({
          dir: orgStorePath(o.home, orgId, 'packs'),
          ...(shared
            ? {
                registry: shared.document<PackRegistry>(orgId, DOCUMENTS.packs),
                previews: new SharedPreviews<HeldPackPreview>(shared, orgId),
                exclusive: installs,
              }
            : {}),
          onUnreadable: (id, e) =>
            o.onError?.(
              new Error(`${id} is installed but cannot be read: ${(e as Error).message}`),
              'pack',
            ),
          sources,
          backends,
          secrets,
          checkProviderConfig: (d, section) =>
            validateOptions(d, section).map((i) => ({ path: i.path, message: i.message })),
          allowedBackends: o.policy?.allowedBackends,
          externalHosts: o.externalHosts,
          trusted: trustedList,
          engineVersion: o.engineVersion ?? '0.0.0',
          builtin: o.packs,
          ...(o.officialSource
            ? {
                official: o.officialSource,
                onOfficialError: (e: unknown) => o.onError?.(e, 'official source'),
              }
            : {}),
          audit,
          activeRuns: async (packId) =>
            (
              await engines
                .forOrg(orgId)
                .ports.store.runs.list({ packId, status: [...ACTIVE], limit: 100 })
            ).items.length,
        });
        const agentPool = await AgentPool.open({
          dir: orgStorePath(o.home, orgId, 'agent-pool'),
          ...(shared
            ? {
                registry: shared.document<AgentRegistry>(orgId, DOCUMENTS.agentPool),
                previews: new SharedPreviews<HeldAgentPreview>(shared, orgId),
                exclusive: installs,
                keepUnreadable: true,
              }
            : {}),
          sources,
          backends,
          secrets,
          checkProviderConfig: (d, section) =>
            validateOptions(d, section, { workspaceProvided: true }).map((i) => ({
              path: i.path,
              message: i.message,
            })),
          allowedBackends: o.policy?.allowedBackends,
          trusted: trustedList,
          builtin: o.definitions.map((b) => b.definition),
          audit,
          inUse: (definition) => definitionInUse(orgId, definition),
        });
        const studio = new StudioService({
          dir: orgStudioPath(o.home, orgId),
          repositories: repositoriesFor(orgId),
          ...(shared
            ? {
                notes: (name: string) => shared.document<StudioNote>(orgId, DOCUMENTS.studio(name)),
              }
            : {}),
          readOnly,
          ...(o.sources?.git ? { git: o.sources.git } : {}),
          sources,
          packs,
          pool: agentPool,
          backends,
          // Late-bound: made with placement, below.
          machine: () => late.machineHealth?.view(orgId, { id: '', admin: true }),
          models: (backendId) => late.machineHealth?.listed(orgId, backendId),
          allowedBackends: o.policy?.allowedBackends,
          checkProviderConfig: (d, section) =>
            validateOptions(d, section).map((i) => ({ path: i.path, message: i.message })),
          secrets,
          secretNames: async () => (await orgSecrets.list(orgId)).map((x) => x.name),
          tools: {
            renderer: () => tools.renderer(orgId),
            blockedAmong: (entries) => tools.blockedAmong(orgId, entries),
          },
          catalogueAgent: () => agentCatalogue.writer(orgId),
          home: gitHome,
          // Checking that an agent starts is starting it: once, in a directory of its own, and stopping it again.
          start: async (agent) => {
            const started = await runtime.spawn({
              orgId,
              definition: {
                id: agent.id,
                role: agent.id,
                variant: 'default',
                name: agent.id,
                description: agent.id,
                backend: { wrapper: agent.backend },
                skills: [],
                mcpServers: [],
                permissions: { tools: {} },
                memory: { enabled: false, scopes: [] },
                capabilities: [],
                source: { type: 'pack', packId: 'pack_studio-check' },
                links: {},
              },
              // The runtime starts agents for runs; this is a run of nothing, named so it is recognisable in the logs.
              assignment: { runId: `run_studiocheck${Date.now().toString(36)}` },
              workspace: { mode: 'isolated', key: `studio-check-${agent.id}` },
              baseConfig: { json: agent.config, ...(agent.root ? { root: agent.root } : {}) },
            });
            await runtime.stop(started.id);
          },
          audit,
        });
        const made = { gitHome, sources, packs, agentPool, studio };
        opened.set(orgId, made);
        return made;
      })();
      home.catch(() => homes.delete(orgId)); // an organisation whose open failed is tried again next time
      homes.set(orgId, home);
    }
    return home;
  };
  const definitionInUse = async (orgId: OrgId, definition: AgentDefinition): Promise<boolean> => {
    const { ports } = engines.forOrg(orgId);
    if (
      await liveAgentInOrg(runtime.list(), definition.id, async (runId) =>
        Boolean(await ports.store.runs.get(runId as Run['id'])),
      )
    )
      return true;
    let cursor: string | undefined;
    do {
      const page = await ports.store.runs.list({
        status: [...ACTIVE],
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      for (const {
        value: { run },
      } of page.items) {
        if (run.orchestrator.definitionId === definition.id) return true;
        const pack = await ports.packs.get(run.pack.id, run.pack.sha);
        if (Object.values(pack?.agents ?? {}).some((a) => a.definition === definition.id))
          return true;
        // Legacy rosters can select definitions later, when a worker first starts.
        if (
          pack?.roster?.some(
            (r) =>
              r.select.definitionId === definition.id ||
              (!r.select.definitionId && r.role === definition.role),
          )
        )
          return true;
      }
      cursor = page.nextCursor;
    } while (cursor);
    return false;
  };
  // The agents and packs of each organisation's git home, as things that are changed, updated and removed.
  const homeAgents = new HomeAgents({
    home: async (orgId) => (await homeOf(orgId)).gitHome,
    uses: (orgId) => packAgents(orgId),
    pool: async (orgId) => (await homeOf(orgId)).agentPool.installed(),
    installed: async (orgId) => {
      const home = await homeOf(orgId);
      return (await home.packs.list()).filter((p) => p.source.type === 'git');
    },
    activeRuns: async (orgId, pack) => {
      const found = (await (await homeOf(orgId)).packs.list()).find((p) => p.name === pack);
      if (!found) return 0;
      return (
        await engines
          .forOrg(orgId)
          .ports.store.runs.list({ packId: found.id, status: [...ACTIVE], limit: 100 })
      ).items.length;
    },
    studio: async (orgId) => (await homeOf(orgId)).studio,
    backends: () => backends.list(),
    changed: (orgId) => forgetPackAgents(orgId),
  });
  const localHome = await homeOf(ORG_LOCAL);
  const packManager = localHome.packs;
  for (const dir of o.packDirs ?? [])
    await packManager.addLocal(dir).catch((e: unknown) => {
      o.onError?.(new Error(`skipped ${e instanceof Error ? e.message : dir}`), 'pack');
    });
  const sources = localHome.sources;
  const agentPool = localHome.agentPool;
  /** An organisation's packs as the engine's port: opened on first use, and refused for an organisation not known. */
  const packRepository = (orgId: OrgId): PackRepository => ({
    get: async (id, sha) => (await homeOf(orgId)).packs.get(id, sha),
    list: async () => (await homeOf(orgId)).packs.list(),
  });
  const maxPerRun = o.attachments?.maxPerRun ?? DEFAULT_MAX_ATTACHMENTS;
  const maxTotalBytes = o.attachments?.maxTotalBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  // The database adapters (store, events, memory, audit ledger) keep every row with its organisation, under row-level
  // security, and hand out any organisation's view. The adapters outside the database keep each organisation's data in a
  // place of its own (artifact and audit-blob directories, the pack registry, the transcript's chains) and make it the
  // first time that organisation is asked for, only for an organisation this server knows.
  // The operator's settings for agents Krama did not start, their secrets resolved now (and so masked from here on).
  let externalAgents: Awaited<ReturnType<typeof externalAgentOptions>>;
  try {
    externalAgents = await externalAgentOptions(o.externalAgents, (name) => secrets.resolve(name));
  } catch (e) {
    await runners.close().catch(() => undefined);
    await replicas?.close().catch(() => undefined);
    if (!o.store) await db.close().catch(() => undefined);
    await auditDb?.close().catch(() => undefined);
    throw e;
  }
  const gateway = new A2AGateway({
    ...externalAgents,
    tap: createGatewayTap((_runId, orgId) =>
      orgId && known(orgId as OrgId) ? transcripts.forOrg(orgId as OrgId) : undefined,
    ),
    transportFor: runners.transportFor,
  });
  const tenant: TenantPorts = {
    // With the audit record in its own database a store transaction cannot include it: those writes follow the change instead.
    store: auditDb ? db.store.withoutLedger() : db.store,
    events,
    artifacts:
      objects?.artifacts ??
      new FsArtifactRoot({
        dirFor: (orgId) => orgStorePath(o.home, orgId, 'artifacts'),
        catalogFor: (orgId) => db.store.forOrg(orgId).artifacts,
        ids,
        clock,
        // A hard link shares the stored bytes with the agent's file, so it is only used when asked for.
        materializeMode: o.attachments?.link ? 'link' : 'copy',
        known,
      }),
    packs: perOrg(packRepository, { known }),
    clock,
    ids,
    notifier: new NullNotifier(),
    secrets,
    memory: db.memory,
    ledger: ledgers,
    auditBlobs,
    transcript: transcripts,
    // What the gateway sees of a run is recorded in the transcript of the organisation the call was made for.
    gateway,
    backends,
    agents: runtime,
    // Which runners are connected or away: steps wait for an absent runner and the run pauses past the grace period.
    runners: runners.hub.registry,
    workspaces: runners.workspaces,
    // Runs that wait a long time for a person give their sandbox back (ADR-0035). Only where sandboxes are made.
    ...(runners.hosted
      ? {
          sandboxes: new HubRunSandboxes({
            hub: runners.hub,
            runtime: runners.runtime,
            leases: runners.hosted,
            blobs:
              objects?.snapshots ??
              new FsSnapshotBlobsRoot({
                dirFor: (orgId) => orgSnapshotsPath(o.home, orgId),
                known,
              }),
            restorable: (backend) => {
              const d = backends.get(backend);
              return (
                d?.capabilities.resumableSessions === true && d.sessionState?.restorable === true
              );
            },
            now: () => clock.now(),
            ...(o.onError ? { onError: o.onError } : {}),
          }),
        }
      : {}),
    // Time triggers are worked out by the scheduler package; the engine owns no calendar maths.
    fireTimes: { next: nextFireAt, validate: validateTrigger },
  };
  // The runner exists only after the engine (it needs it), and a schedule can fire only once the ticker runs, after both.
  const link: { runner?: OrchestratorRunner } = {};
  const starting = new Set<Promise<void>>();
  const startRun = (run: Run, orgId: OrgId = ORG_LOCAL): Promise<void> => {
    const attempt: Promise<void> = (async () => {
      try {
        await link.runner!.start(run.id, orgId);
      } catch (e) {
        const reason = `Could not start the orchestrator: ${e instanceof Error ? e.message : 'unknown error'}`;
        o.onError?.(e, 'start-run');
        // A run still planning cannot be blocked (the state machine only allows that from running); it can only fail.
        const org = engines.forOrg(orgId);
        const cur = await org.ports.store.runs.get(run.id);
        await (
          cur?.value.run.status === 'planning'
            ? org.runs.fail(run.id, reason)
            : org.runs.block(run.id, reason)
        ).catch(() => undefined);
      }
    })().finally(() => starting.delete(attempt));
    starting.add(attempt);
    return attempt;
  };
  const engines = createTenantEngine(
    tenant,
    { ...o.policy, attachments: { maxPerRun, maxTotalBytes } },
    {
      startRun,
      // With several servers a run's hibernation is worked on where the run's lease is; elsewhere it is left to that server.
      ...(replicas
        ? {
            hibernation: (orgId: OrgId) => ({
              queue: replicas.hibernationQueue(orgId),
              onError: (e: unknown, where: string) => {
                if (!(e instanceof RunDrivenElsewhereError)) o.onError?.(e, where);
              },
            }),
          }
        : {}),
    },
  );
  const engine = engines.forOrg(ORG_LOCAL);
  const ports = engine.ports;
  // Where an agent can fetch a file from: a presigned URL when the store has one, else this server, with a one-use ticket.
  const delivery =
    o.attachments?.delivery ??
    (typeof ports.artifacts.urlFor === 'function' ? 'reference' : 'workspace');
  const workspaceRoot = join(o.home, 'agents-data', 'workspaces');
  late.forOrg = (orgId) => engines.forOrg(orgId).ports;
  late.delivery = delivery;
  /** The principal a file link stands for: a viewer in the organisation of the run it was made for. */
  const agentOf = (orgId: OrgId): Principal => ({
    ...localPrincipal('agent', 'Run agent', ['viewer']),
    memberships: [{ orgId, roles: ['viewer'] }],
  });

  const byId = new Map(o.definitions.map((b) => [b.definition.id, b]));
  // What the orchestrator reads of an organisation: its agent definitions and its packs' files. The organisation's home is
  // opened before the runner first acts for it (`prepare` below), and by the time a run exists its packs were read.
  const directories = new Map<OrgId, AgentDirectory>();
  const directoryFor = (orgId: OrgId): AgentDirectory => {
    let directory = directories.get(orgId);
    if (!directory) {
      const home = opened.get(orgId);
      if (!home) throw new DomainError('org_unavailable', `Organisation ${orgId} is not open`);
      directory = {
        definitions: () => home.agentPool.list(),
        systemPrompt: (id) => byId.get(id)?.systemPrompt ?? '',
        definitionConfig: (definition) => home.agentPool.config(definition),
        backendUsable: (b) => backends.get(b) !== undefined,
        agentFiles: (pack, agentId) => home.packs.agentFiles(pack, agentId),
      };
      directories.set(orgId, directory);
    }
    return directory;
  };
  const orgContext = (orgId: OrgId): OrgContext => {
    const org = engines.forOrg(orgId);
    return { orgId, engine: org, ports: org.ports, directory: directoryFor(orgId) };
  };
  const prepare = async (orgId: OrgId): Promise<void> => {
    await homeOf(orgId);
  };
  // A graph pack's real orchestrator and backends are known before its run is accepted, so policy covers them (#35).
  ports.graphs = {
    resolve: (pack, orgId = ORG_LOCAL) => {
      const org = orgContext(orgId);
      return resolveGraphBackends({ ports: org.ports, directory: org.directory }, pack);
    },
  };
  // A schedule that targets a person's machine may fall back to a hosted sandbox when it is away (ADR-0035, OD6), but only
  // where hosted runs exist, the organisation allows them, and no agent would need a subscription login there.
  ports.hostedFallback = async (pack, orgId) => {
    if (!o.hosted)
      return { ok: false, message: 'this installation does not run hosted sandboxes.' };
    const org = orgContext(orgId);
    const { limits } = await org.engine.quotas.limits();
    if (limits.sandboxMinutesPerMonth === 0)
      return { ok: false, message: 'your organisation does not allow hosted runs.' };
    const graph = resolveGraphBackends({ ports: org.ports, directory: org.directory }, pack);
    for (const id of new Set(graph ? [graph.root.backend, ...graph.backends] : ['a2a-claude'])) {
      const r = checkCredentialPlacement({
        agent: { name: id },
        backend: { id, auth: backends.get(id)?.auth },
        runner: 'hosted',
      });
      if (!r.ok) return { ok: false, message: r.message };
    }
    return { ok: true };
  };
  // Where each agent of a run runs (ADR-0035): decided when the run is created, recorded on it, and read when its agents start.
  const machineHealth = new MachineHealthService({
    hub: runners.hub,
    backends,
    allowedBackends: o.policy?.allowedBackends,
    records: (orgId) => identity.runners.forOrg(orgId).list(),
    secret: (orgId, name) => late.secretStore!(orgId, name),
    sharedServer,
  });
  late.machineHealth = machineHealth;
  const placement = new ServerPlacementPlanner({
    refresh: (orgId, needed) => machineHealth.refreshFor(orgId, needed),
    savedKey: (orgId, id) => machineHealth.savedKey(orgId, id),
    hub: runners.hub,
    backends,
    orgContext,
    records: (orgId) => identity.runners.forOrg(orgId).list(),
    quotas: (orgId) => engines.forOrg(orgId).quotas,
    ...(o.hosted ? { hosted: { auto: o.hosted.auto === true } } : {}),
    // The deprecated per-pack switch is a server-wide default for the packs it names.
    ...(o.hosted && o.hosted.hostedPacks.length > 0
      ? {
          serverRequest: (pack) =>
            o.hosted!.hostedPacks === '*' || o.hosted!.hostedPacks.includes(pack.id)
              ? { default: 'hosted' as const }
              : undefined,
        }
      : {}),
    ...(o.preferClientRunner ? { preferClient: true } : {}),
    sharedServer,
  });
  ports.placement = placement;
  const prefetchAgents = async (orgId: OrgId, packs: readonly Pack[]): Promise<void> => {
    if (!agentTools?.wrappers) return;
    const org = orgContext(orgId);
    const needed = new Set<string>();
    for (const pack of packs)
      try {
        const agents = placementSubjects({ ports: org.ports, directory: org.directory }, pack, {
          ...(o.policy?.defaultOrchestrator ?? {
            definitionId: 'orchestrator/default',
            backend: 'a2a-claude',
          }),
          delegation: 'native',
        });
        for (const a of agents) needed.add(a.backend);
      } catch {
        // A pack whose agents cannot be resolved is reported when it is started; nothing is fetched for it.
      }
    await Promise.all(
      [...needed].map(async (id) => {
        const d = backends.get(id);
        const allow = o.policy?.allowedBackends;
        if (!d || (allow?.length && !allow.includes(id))) return;
        await agentTools.prepare(d).catch((e: unknown) => o.onError?.(e, 'agents'));
      }),
    );
  };
  ports.packSandbox = (orgId, pack) => packSandboxes.settingFor(orgId, pack);
  late.place = agentPlacer({
    planner: placement,
    hub: runners.hub,
    orgContext,
    find: async (runId) => {
      const found = await attachedTo(runId);
      return found ? { run: found.run, orgId: found.orgId } : undefined;
    },
    record: (orgId, runId, next) => engines.forOrg(orgId).runs.notePlacement(runId, next),
  });
  const mcp = new OrchestratorMcp({
    forOrg: orgContext,
    tokens: new TokenRegistry(),
    // What a lead says goes on the run itself (its reasons, its questions), so a key in it is masked first.
    mask: (args) => redactor.redact(args).value,
    attachments: { delivery },
    // The agent may be on another machine, so the link names its own stand-in, which its runner resolves to a loopback
    // address (PROTOCOL.md 8.5) and which reaches this server's API with the ticket of the run's organisation. Without a
    // public address there is none.
    downloadUrl: async (artifactId, ttlSeconds, orgId) => {
      if (!downloads.baseUrl) return undefined;
      const { ticket } = downloads.tickets.issue(agentOf(orgId), {
        scope: `artifact:${artifactId}`,
        ttlMs: ttlSeconds * 1000,
      });
      return `${endpointStandIn('artifacts')}${API_BASE_PATH}/artifacts/${artifactId}/content?ticket=${ticket}`;
    },
    ...(o.onError ? { onError: (e, tool) => o.onError!(e, `mcp:${tool}`) } : {}),
  });
  const mcpBaseUrl = await mcp.listen();
  listening.mcp = mcpBaseUrl;
  const collector = new AgentEventCollector({
    forOrg: orgContext,
    tokens: new EventTokens(),
    ...(o.onError ? { onError: (e) => o.onError!(e, 'collector') } : {}),
  });
  await collector.listen();
  listening.events = collector.url;
  const runner = new OrchestratorRunner({
    forOrg: orgContext,
    prepare,
    mcp,
    mcpBaseUrl,
    collector,
    ...(replicas ? { ownership: replicas.gate } : {}),
    ...(o.subAgents ? { subAgents: o.subAgents } : {}),
    external: {
      hosts: o.externalHosts,
      // An agent calls an external one itself, so the gateway's own check of the card would never run: it is made here,
      // before the run is given the address. Only when the operator asks for signed cards.
      ...(o.externalAgents?.cards?.requireSigned
        ? {
            check: (a) => requireSignedCard(gateway, a),
          }
        : {}),
    },
    ...(o.onError ? { onError: o.onError } : {}),
  });
  link.runner = runner;
  // Runs another server drove are recovered here when its lease lapses, one at a time, as after a crash.
  const recoverOne = async (orgId: OrgId, runId: string): Promise<void> => {
    await prepare(orgId);
    const org = orgContext(orgId);
    await recoverRuns({
      orgId,
      engine: org.engine,
      ports: org.ports,
      runner,
      mode: o.recovery ?? 'auto',
      mine: async (id) => id === runId,
      onError: o.onError,
    });
    // A run its old server was putting to sleep or waking is carried on from what its record says.
    const state = (await org.ports.store.runs.get(runId))?.value.run.hibernation?.state;
    if (state === 'hibernating') await org.engine.hibernation.consider(runId);
    else if (state === 'hibernated' || state === 'restoring')
      await org.engine.hibernation.ensureAwake(runId);
  };
  replicas?.attach({ runner, recover: recoverOne, knows: (orgId) => orgs.has(orgId) });
  ports.executor = runner; // the runner is told whenever a decision settles
  await runners.start();
  for (const orgId of o.inProcessOrgs ?? []) await runners.attachInProcess(orgId);
  // Runs the last process was driving have nobody driving them now: mark them, settle their orphaned steps and (in `auto`)
  // restart their orchestrators; runs asleep are watched, so their wake-up (and the note in it) reaches an orchestrator. This
  // must come before the ticker: a wake-up job that is already due would otherwise run against a run nobody is watching.
  // Every organisation this server holds: a run interrupted in one is recovered in that one.
  // First, what a stopped server left half way of hibernating a run is settled: a run that was fully saved is recorded
  // as hibernated, one that was not carries on as it is, and what no run names any more leaves the storage.
  for (const orgId of orgs.list())
    await engines
      .forOrg(orgId)
      .hibernation.recover()
      .catch((e: unknown) => o.onError?.(e, 'hibernation-recover'));
  for (const orgId of orgs.list()) {
    await prepare(orgId)
      .then(() => {
        const org = orgContext(orgId);
        return recoverRuns({
          orgId,
          engine: org.engine,
          ports: org.ports,
          runner,
          mode: o.recovery ?? 'auto',
          // Runs another server drives are left to it; the rest are taken, with their leases.
          ...(replicas
            ? {
                mine: async (runId: string) =>
                  (await replicas.gate.acquire(orgId, runId)) === 'mine',
                release: (runId: string) => replicas.gate.release(runId),
              }
            : {}),
          onError: o.onError,
        });
      })
      .catch((e: unknown) => o.onError?.(e, 'recover'));
  }
  // Runs that were waiting for a slot when the last process stopped start now, in every organisation that has room.
  for (const orgId of orgs.list())
    await engines
      .forOrg(orgId)
      .runs.promoteQueued()
      .catch((e: unknown) => o.onError?.(e, 'promote-queued'));
  // Last, so a job that is already due starts against a complete server.
  // The loop takes due jobs from every organisation's queue and runs each in the organisation it came from.
  const jobHandlers = engines.jobHandlers();
  if (replicas) {
    // Looking at a waiting run for hibernation is the job of the server that drives it, whichever timer loop claimed the job.
    const hibernate = jobHandlers[HIBERNATE_JOB]!;
    replicas.relay.handle('hibernation.job', (p) => hibernate((p as { job: Job }).job));
    jobHandlers[HIBERNATE_JOB] = async (job) => {
      const runId = job.payload['runId'];
      const holder =
        typeof runId === 'string' && job.orgId
          ? await replicas.ownership.holderOf(job.orgId as OrgId, runId, (id) =>
              replicas.membership.isLive(id),
            )
          : undefined;
      if (!holder) return hibernate(job);
      await replicas.relay.call(holder, 'hibernation.job', { job }, { deadlineMs: 120_000 });
    };
  }
  const ticker = ports.store.jobs
    ? createTicker({
        jobs: jobsAcrossOrgs(tenant.store),
        clock,
        // A `webhook.seen` row is a record that a delivery arrived; when it falls due the delivery is forgotten.
        handlers: {
          ...jobHandlers,
          // A job any server's timer loop may have claimed: a record that a delivery arrived is forgotten when it falls due.
          [WEBHOOK_SEEN_KIND]: async () => undefined,
        },
        intervalMs: o.tickMs ?? 1000,
        onError: (job, e) => o.onError?.(e, `job:${job.kind}`),
        onLoopError: (e) => o.onError?.(e, 'scheduler'),
      })
    : undefined;
  ticker?.start();
  poolController?.start();
  // What was committed to a git home and not pushed before the last stop is tried again by itself: each organisation
  // that has a git home is opened, and its git home tells from its clones what is left to send.
  void (async () => {
    for (const orgId of orgs.list()) {
      if (closed) return;
      const has = shared
        ? await shared.versions(orgId).then(
            (v) => v.get(DOCUMENTS.gitHome)?.exists === true,
            () => false,
          )
        : existsSync(join(orgGitHomePath(o.home, orgId), 'home.json'));
      if (!has || closed) continue;
      await homeOf(orgId).catch((e: unknown) => o.onError?.(e, 'git-home'));
    }
  })();

  return {
    tenant,
    orgs,
    engines,
    forOrg: (orgId) => engines.forOrg(orgId),
    engine,
    ports,
    identity,
    identityKey,
    transcript,
    transcripts,
    mcp,
    collector,
    runner,
    runtime,
    runners,
    runnerUpdates,
    machineHealth,
    prefetchAgents,
    control: controlFor,
    sandboxes,
    packSandboxes,
    metrics: sandboxMetrics,
    poolController,
    orgSecrets,
    tools,
    ticker,
    replicas,
    documents: shared,
    requests: shared && {
      operations: db.operations,
      keys: db.idempotency,
      ...(replicas ? { bus: replicas.bus } : {}),
      ...(o.replicas?.leaseMs ? { aliveMs: o.replicas.leaseMs } : {}),
      onError: (e) => o.onError?.(e, 'requests'),
    },
    async readiness() {
      const checks: Record<string, string> = {};
      if (closed) checks['server'] = 'shutting down';
      try {
        await db.ping();
        checks['database'] = 'ok';
      } catch (e) {
        checks['database'] = e instanceof Error ? e.message.slice(0, 200) : 'unavailable';
      }
      if (replicas)
        checks['replicas'] = replicas.membership.isLive(replicas.id) ? 'ok' : 'not a member yet';
      return { ready: Object.values(checks).every((c) => c === 'ok'), checks };
    },
    startRun,
    packs: packManager,
    packsFor: async (orgId) => (await homeOf(orgId)).packs,
    agentPool,
    agentPoolFor: async (orgId) => (await homeOf(orgId)).agentPool,
    agentCatalogue,
    studioFor: async (orgId) => (await homeOf(orgId)).studio,
    gitHomeFor: async (orgId) => (await homeOf(orgId)).gitHome,
    homeAgents,
    sources,
    sourcesFor: (orgId) => orgSources.forOrg(orgId),
    backends,
    get definitions() {
      return agentPool.list().map((definition) => ({
        definition,
        systemPrompt: byId.get(definition.id)?.systemPrompt ?? '',
      }));
    },
    workspaceRoot,
    attachments: {
      delivery,
      maxPerRun,
      maxTotalBytes,
      maxUploadBytes: o.attachments?.maxUploadBytes ?? 100 * 1000 * 1000,
    },
    downloads,
    async close() {
      if (closed) return;
      closed = true;
      await ticker?.stop(); // first: nothing new may start while the rest shuts down
      await replicas?.quiesce(); // nor a run taken over from a server that just left
      await Promise.allSettled([...starting]);
      const driven = runner.shutdown();
      // Only once every drive knows it is ending: an agent that waits for its tool to be downloaded then fails to start, and a
      // drive that did not know would block its run for it.
      await agentTools?.close();
      await driven;
      // After the drives end and before the database goes: unfinished runs are handed to the other servers at once.
      await replicas?.close();
      for (const stop of stopHearing) stop();
      await Promise.allSettled([...remoteReads]);
      await mcp.close();
      await collector.close();
      // Sizing pools stops before the runners and their sandboxes go, and the lease is given up so another server leads at once.
      await poolController?.stop();
      await poolElection?.resign();
      await reapElection?.resign();
      await runners.close();
      // Closing the runners reports them away: what the engine does about that (it reads and writes runs) is finished, and
      // it stops listening, before the database goes. Left running it queries a closed database.
      for (const orgId of orgs.list()) {
        const away = engines.forOrg(orgId).away;
        await away.settled().catch(() => undefined);
        away.stop();
        await away.settled().catch(() => undefined);
        const hibernation = engines.forOrg(orgId).hibernation;
        hibernation.stop();
        await hibernation.settled().catch(() => undefined);
      }
      // Nothing is pushed by itself any more; what was committed stays, and the next start tries it again.
      for (const g of gitHomes.values()) g.close();
      await Promise.all([...gitHomes.values()].map((g) => g.settled()));
      for (const r of repositories.values()) if (r instanceof KeptRepositories) await r.settled();
      await transcripts.closeAll(); // whatever a run's record is missing is written down before the database closes
      if (!o.store) await db.close();
      await auditDb?.close();
      o.objectStorage?.close();
    },
  };
}
