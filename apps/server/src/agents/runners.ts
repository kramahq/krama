import { arch, platform, release } from 'node:os';
import { join } from 'node:path';
import type {
  AgentTools,
  BackendRegistry,
  ModelCredentials,
  RuntimeOptions,
} from '@kramahq/agent-runtime';
import { resolveSandbox, type SandboxPlace } from '@kramahq/engine';
import type { PackSandboxSetting } from '@kramahq/contract';
import type {
  AgentRef,
  JoinTokenMinter,
  RunnerConnections,
  RunnerGracePolicy,
  RunnerProvisioner,
  RunnerRequest,
} from '@kramahq/engine';
import {
  JoinTokens,
  RemoteAgentRuntime,
  type RemoteAgentRuntimeOptions,
  RunnerHub,
  SecretBroker,
  type BrokerRecord,
  type OrgSecretStore,
  RunnerWorkspaceBrowser,
  forwardToHttp,
  serveChangeBodies,
  serveRunArtifacts,
  type RemoteAgentEvent,
  type RelayOptions,
  type RunArtifact,
  type RunnerHubOptions,
  type ConsentWait,
  type HubReplicas,
} from '@kramahq/runner-hub';
import type { SpawnInput } from '@kramahq/runner-protocol';
import { LinkClosedError, memoryConnector } from '@kramahq/runner-link';
import { LinkedRunner } from '@kramahq/runner-core';
import type { WorkspaceChangesSink } from '../changes.js';
import { HostedRunners, type HostedRunnersOptions } from './hosted.js';

/** The in-process runner's identity. It is the built-in organisation's, and its kind is fixed (PROTOCOL.md 1). */
export const IN_PROCESS_RUNNER_ID = 'rnr_inprocess';

export interface AgentRunners {
  /** The control plane's end of every runner link. */
  hub: RunnerHub;
  /** The engine's agent runtime: every agent is started through a runner, by the runner protocol. */
  runtime: RemoteAgentRuntime;
  /** The workspaces of runs, read from the runner that holds them. */
  workspaces: RunnerWorkspaceBrowser;
  /** This server's own runner, connected to the hub over the in-memory transport. It is the built-in organisation's. */
  inProcess: LinkedRunner;
  /**
   * Another in-process runner, for another organisation, so that organisation can run agents on this machine (a
   * single-machine deployment with several organisations, and tests). A hosted organisation connects a runner of its own.
   * Returns it started; `close()` stops it with the rest.
   */
  attachInProcess(orgId: string): Promise<LinkedRunner>;
  /**
   * The join tokens hosted sandboxes dial in with. The runner link's WebSocket endpoint (M13.3a) hands the token a
   * sandbox presents to `hub.acceptJoin`.
   */
  joinTokens: JoinTokens;
  /** Sandboxes for hosted runs, when a provisioner is configured. */
  hosted?: HostedRunners;
  /** The gateway's way to an agent behind a runner. */
  transportFor: (agent: AgentRef) => ReturnType<RemoteAgentRuntime['transportFor']>;
  /** Reaps agents a crashed previous server left behind, then connects the in-process runner. */
  start(): Promise<void>;
  /** Stops every agent, then the runner and the hub. */
  close(): Promise<void>;
}

/**
 * Where an agent on `runner` is, as far as the sandbox setting is concerned. A hosted runner counts as the run's own
 * sandbox only when this server holds the run's lease on that very runner and the lease is not for a shared (dense)
 * pod. Anything it cannot tell is treated as shared.
 */
export function sandboxPlaceOf(
  runner: { runnerId: string; kind: string },
  lease: { runnerId: string; tier?: string | undefined } | undefined,
): SandboxPlace {
  if (runner.kind === 'inprocess') return 'this_server';
  if (runner.kind !== 'hosted') return 'remote_runner';
  return lease && lease.runnerId === runner.runnerId && (lease.tier ?? 'run') === 'run'
    ? 'hosted_run'
    : 'hosted_shared';
}

const os = (): 'windows' | 'macos' | 'linux' =>
  platform() === 'win32' ? 'windows' : platform() === 'darwin' ? 'macos' : 'linux';

/**
 * The runners of a local install (ADR-0035, ADR-0037): the hub, and the in-process runner on the in-memory transport, so
 * a laptop exercises the same protocol code as the hosted service. There is no other path: the server never starts an
 * agent process except through a runner.
 */
export function createAgentRunners(o: {
  orgId: string;
  backends: BackendRegistry;
  runtime: Omit<RuntimeOptions, 'events' | 'catalog'>;
  /**
   * The agent tools of this machine: installs a backend's wrapper when the first agent needs it and says what is missing.
   * Absent where the caller sees to them (tests, the demo): every backend then counts as there.
   */
  tools?: AgentTools;
  /** What an agent of a backend signs in with on this machine, so its provider is asked for models as that agent would. */
  modelCredentials?: (orgId: string, backendId: string) => Promise<ModelCredentials>;
  /** The base URLs of the orchestrator's MCP endpoint and the event sink, once they listen. */
  endpoints: () => {
    mcp?: string | undefined;
    events?: string | undefined;
    /** This server's own address, where an attached file is fetched by a one-use link. */
    artifacts?: string | undefined;
  };
  /** The files a run was given, which its runner places in the shared workspace when it starts an agent there. */
  inputs?: (runId: string) => Promise<readonly SpawnInput[]>;
  /** An attachment of a run, which a runner fetches for itself by the stream binding (no ticket). */
  runArtifact?: (runId: string, artifactId: string) => Promise<RunArtifact | undefined>;
  /**
   * Where what runners upload of each agent turn's workspace changes is kept (the `changes` endpoint and the
   * `workspace.changes` event). Without it the feature is offered and its uploads are refused.
   */
  changes?: WorkspaceChangesSink;
  /** Where `agent.*` events are recorded. */
  events: (e: RemoteAgentEvent) => unknown;
  /** A spawn held for approval on the runner's machine: the run shows it while it waits (M13.3c). */
  onConsent?: (e: ConsentWait) => unknown;
  /** Whether a run was started without its owner at hand (a schedule, a webhook), so its runner must not wait for one. */
  unattended?: (runId: string, orgId: string) => boolean | Promise<boolean>;
  /**
   * The sandbox setting a run was created with. With it, every spawn says whether its agent is to be sandboxed: the
   * setting resolved for the place the agent was put.
   */
  sandboxSetting?: (runId: string, orgId: string) => Promise<PackSandboxSetting>;
  /** Told how each agent was actually started, so its run can show it. */
  onSandboxed?: RemoteAgentRuntimeOptions['onSandboxed'];
  /**
   * The organisations' secret stores, for the broker that answers a hosted runner's `secret.request`. Until the per-org
   * encrypted store (M13.4c) this is the server's own secret resolver.
   */
  secretStore: OrgSecretStore;
  /** Whether more than one person uses this server for the organisation (see `RemoteAgentRuntimeOptions`). */
  sharedServer?: (orgId: string) => Promise<boolean>;
  /** Told each value the broker hands over, so the server masks it in what it records. */
  maskSecret?: (value: string, ref: string) => void;
  /** Told which references the broker issued to which agent (never a value). */
  onSecretsIssued?: (r: BrokerRecord) => void;
  /** How long an organisation's runs wait for a runner that went away (defaults: 15 minutes, 2 hours when unattended). */
  runnerGrace?: (orgId: string) => Partial<RunnerGracePolicy> | undefined;
  /**
   * Which runner starts an agent: what the run's placement decided (ADR-0035). Without it, the run's own sandbox, else the
   * first connected runner (in a local install, the in-process runner).
   */
  place?: RemoteAgentRuntimeOptions['place'];
  /** Whether a runner may connect (its organisation's runner limit); a reason refuses it. */
  admit?: RunnerHubOptions['admit'];
  /** Which version each runner of a user's machine is steered to (M13.3i). */
  updates?: RunnerHubOptions['updates'];
  /**
   * Calls between agents on different runners, which the hub relays (ADR-0035): the tap that writes them to the run's
   * transcript, and how long a call waits for a runner that is away.
   */
  relay?: RelayOptions;
  /** Several servers share the runners (M13.6b): how this hub sees and reaches the runners the others hold. */
  replicas?: HubReplicas;
  /** The key join tokens are signed with. Servers that share runners share it, so any of them can check a token another made. */
  joinKey?: Uint8Array;
  /**
   * Hosted placement (M13.4a): a run for which `isHosted` is true gets a sandbox from the provisioner before its first
   * agent is placed, and loses it when `isRunOver` says so. Without it every agent runs on the in-process runner.
   */
  hosted?: {
    /** Builds the provisioner, given what it needs from the hub. */
    provisioner: (deps: {
      tokens: JoinTokenMinter;
      connections: RunnerConnections;
    }) => RunnerProvisioner;
    isHosted: (runId: string, agentKey?: string) => Promise<boolean>;
    isRunOver: (runId: string) => Promise<boolean>;
    request?: Pick<RunnerRequest, 'resources' | 'labels'>;
    sweepEveryMs?: number;
    /** The sandbox class an organisation chose, and what became of each request for a sandbox (M13.6c). */
    tierOf?: HostedRunnersOptions['tierOf'];
    onStart?: HostedRunnersOptions['onStart'];
    onStartFailed?: HostedRunnersOptions['onStartFailed'];
  };
  /**
   * Called before any agent of a run is placed, and before its sandbox is asked for: a run that was hibernated is put
   * back first (ADR-0035). A rejection fails the spawn.
   */
  awake?: (runId: string, orgId: string) => Promise<void>;
  /** The instance id an agent started for a hibernated run takes over, when its spec names none. */
  instanceFor?: RemoteAgentRuntimeOptions['instanceFor'];
  onError?: (e: unknown, where: string) => void;
}): AgentRunners {
  const joinTokens = new JoinTokens(o.joinKey ? { key: o.joinKey } : {});
  const hub = new RunnerHub({
    ...(o.runnerGrace ? { gracePolicy: o.runnerGrace } : {}),
    joinTokens,
    broker: new SecretBroker({
      store: o.secretStore,
      ...(o.maskSecret ? { mask: o.maskSecret } : {}),
      ...(o.onSecretsIssued ? { record: o.onSecretsIssued } : {}),
    }),
    endpoints: {
      mcp: forwardToHttp(() => o.endpoints().mcp),
      events: forwardToHttp(() => o.endpoints().events),
      artifacts: o.runArtifact
        ? serveRunArtifacts({
            open: o.runArtifact,
            ticketed: forwardToHttp(() => o.endpoints().artifacts),
          })
        : forwardToHttp(() => o.endpoints().artifacts),
      ...(o.changes
        ? {
            changes: serveChangeBodies({
              store: (b) => o.changes!.store(b),
            }),
          }
        : {}),
    },
    ...(o.admit ? { admit: o.admit } : {}),
    ...(o.relay ? { relay: o.relay } : {}),
    ...(o.updates ? { updates: o.updates } : {}),
    ...(o.replicas ? { replicas: o.replicas } : {}),
    ...(o.onError ? { onError: o.onError } : {}),
  });
  if (o.changes)
    hub.on('workspace.changes', (e) => {
      void o.changes!.record(e);
    });
  const hosted = o.hosted
    ? new HostedRunners({
        provisioner: o.hosted.provisioner({ tokens: joinTokens, connections: hub }),
        orgId: o.orgId,
        isHosted: o.hosted.isHosted,
        isRunOver: o.hosted.isRunOver,
        ...(o.hosted.request ? { request: o.hosted.request } : {}),
        ...(o.hosted.sweepEveryMs !== undefined ? { sweepEveryMs: o.hosted.sweepEveryMs } : {}),
        ...(o.hosted.tierOf ? { tierOf: o.hosted.tierOf } : {}),
        ...(o.hosted.onStart ? { onStart: o.hosted.onStart } : {}),
        ...(o.hosted.onStartFailed ? { onStartFailed: o.hosted.onStartFailed } : {}),
        // A run that ends in a dense sandbox: its runner stops that run's agents and cleans its workspace, the pod stays.
        releaseShared: async (lease, reason) => {
          hub.releaseRun(lease.runId);
          await hub
            .request(
              lease.runnerId,
              'run.release',
              { runId: lease.runId as never, workspace: 'delete', reason },
              // A runner that is gone is not waited for: the pod's own end cleans what it held.
              { deadlineMs: 10_000 },
            )
            .catch(() => undefined);
          runtime.releaseRun(lease.runId);
        },
        ...(o.onError ? { onError: o.onError } : {}),
      })
    : undefined;
  const workspaceRoot = join(o.runtime.dataDir, 'workspaces');
  const runtime = new RemoteAgentRuntime({
    hub,
    ids: o.runtime.ids,
    orgId: o.orgId,
    endpoints: o.endpoints,
    // The in-process runner shares this machine, so its agents' workspace path is known; browsing goes through the port.
    workspacePath: (runner, runId, workspaceId) =>
      runner.kind !== 'inprocess'
        ? undefined
        : workspaceId === 'shared'
          ? join(workspaceRoot, 'runs', runId, 'shared')
          : join(workspaceRoot, 'runs', runId, 'agents', workspaceId),
    ...(o.inputs ? { inputs: o.inputs } : {}),
    ...(o.place ? { place: o.place } : {}),
    resumable: (b) => o.backends.get(b)?.capabilities.resumableSessions,
    backendAuth: (b) => o.backends.get(b)?.auth,
    ...(o.sharedServer ? { sharedServer: o.sharedServer } : {}),
    hasSecret: async (orgId, name) => (await o.secretStore(orgId as never, name)) !== undefined,
    events: o.events,
    ...(o.onConsent ? { onConsent: o.onConsent } : {}),
    ...(o.unattended ? { unattended: o.unattended } : {}),
    ...(o.sandboxSetting
      ? {
          sandbox: async ({ runId, orgId, runner }) =>
            resolveSandbox(await o.sandboxSetting!(runId, orgId), await placeOf(runner, runId)),
        }
      : {}),
    ...(o.onSandboxed ? { onSandboxed: o.onSandboxed } : {}),
    ...(hosted || o.awake
      ? {
          beforePlace: async (spec, runId) => {
            const orgId = spec.orgId ?? o.orgId;
            await o.awake?.(runId, orgId);
            await hosted?.ensure(runId, spec.placementKey, orgId);
            // A run in the organisation's dense sandbox is placed on that runner, which serves it and no other run by default.
            const lease = await hosted?.leaseOf(runId);
            if (lease?.tier === 'dense')
              hub.place(runId, { runnerId: lease.runnerId, orgId: lease.orgId });
          },
        }
      : {}),
    ...(o.instanceFor ? { instanceFor: o.instanceFor } : {}),
    ...(o.onError ? { onError: o.onError } : {}),
  });
  const placeOf = async (
    runner: { runnerId: string; kind: string },
    runId: string,
  ): Promise<SandboxPlace> =>
    sandboxPlaceOf(runner, runner.kind === 'hosted' ? await hosted?.leaseOf(runId) : undefined);
  const workspaces = new RunnerWorkspaceBrowser({ hub, orgId: o.orgId });
  const tools = o.tools;
  const makeRunner = (orgId: string, runnerId: `rnr_${string}`): LinkedRunner =>
    new LinkedRunner({
      runtime: {
        ...(tools
          ? {
              prepareBackend: (d, spec) => tools.prepareFor(d, spec),
              resolveCommand: (d) => tools.resolve(d),
            }
          : {}),
        ...o.runtime,
        catalog: o.backends,
      },
      ...(tools
        ? {
            backends: {
              check: async (ids, { install, models }) => {
                const named = o.backends.list().filter((d) => !ids || ids.includes(d.id));
                // What went wrong with an install is in the report that follows.
                if (install)
                  await Promise.all(named.map((d) => tools.prepare(d).catch(() => undefined)));
                return (await tools.report(named, {
                  freshModels: models,
                  scope: orgId,
                  ...(o.modelCredentials
                    ? { credentials: (d) => o.modelCredentials!(orgId, d.id) }
                    : {}),
                })) as never;
              },
            },
          }
        : {}),
      connect: memoryConnector((t) =>
        hub.accept(t, { orgId, runnerId, kind: 'inprocess' as const }),
      ),
      runner: { id: runnerId, kind: 'inprocess', version: '0.0.0', name: 'in-process' },
      capabilities: {
        os: { platform: os(), arch: arch(), release: release().slice(0, 128) },
        backends: tools
          ? (tools.quick(o.backends.list()) as never)
          : o.backends
              .list()
              .map((b) => ({ id: b.id, installed: true, signedIn: 'unknown' as const })),
        labels: ['local'],
        capacity: { maxAgents: 1000, runningAgents: 0 },
        acceptsUnattended: true,
      },
      backoff: { initialMs: 10, maxMs: 1000 },
      ...(o.onError ? { onError: o.onError } : {}),
    });
  const inProcess = makeRunner(o.orgId, IN_PROCESS_RUNNER_ID);
  const attached: LinkedRunner[] = [];
  return {
    hub,
    runtime,
    workspaces,
    inProcess,
    async attachInProcess(orgId) {
      const runner = makeRunner(orgId, `${IN_PROCESS_RUNNER_ID}_${orgId}`);
      attached.push(runner);
      await runner.start();
      return runner;
    },
    joinTokens,
    ...(hosted ? { hosted } : {}),
    transportFor: (agent) => runtime.transportFor(agent),
    async start() {
      await hosted?.start();
      await inProcess.start();
      // Now that it is connected, find out what this machine has (it runs a few programs once).
      if (tools)
        void inProcess.checkBackends().catch((e: unknown) => {
          // The server stopped while its machine was being looked at: there is nobody left to tell.
          if (!(e instanceof LinkClosedError)) o.onError?.(e, 'agents');
        });
    },
    async close() {
      await runtime.shutdown();
      await hosted?.close();
      await inProcess.shutdown();
      for (const r of attached) await r.shutdown();
      hub.close();
    },
  };
}
