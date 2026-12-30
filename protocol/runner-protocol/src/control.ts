import { z } from 'zod';

import { agentStatus, gitStatus, iso, treeEntry } from './primitives.js';
import {
  agentInstanceId,
  bundleDigest,
  controlErrorCode,
  humanMessage,
  orgId,
  releaseChannel,
  releaseVersion,
  runId,
  sha256Hex,
  workspacePath,
} from './common.js';
import { runnerBackend, runnerCapabilities } from './handshake.js';
import { workspaceChanges } from './changes.js';

/**
 * Control messages: the typed requests, responses and events on stream 0. The catalogue is closed. A method that is
 * not listed here for a direction does not exist in that direction, and no method runs a command the sender chose.
 */

// ---- Stand-ins -------------------------------------------------------------

/** The endpoints of the control plane an agent may call, by name. The runner gives each a loopback stand-in. */
export const logicalEndpoint = z.enum(['mcp', 'events', 'artifacts']);
export type LogicalEndpoint = z.infer<typeof logicalEndpoint>;

/**
 * How a spawn's configuration names an address it cannot know: the control plane writes a stand-in reference and the
 * runner replaces it with the loopback address it serves. `krama-standin://endpoint/mcp` is the stand-in for the MCP
 * endpoint; `krama-standin://agent/agt_…` is the address of another agent of the same run.
 */
export const STAND_IN_PREFIX = 'krama-standin://' as const;
export const endpointStandIn = (endpoint: LogicalEndpoint): string =>
  `${STAND_IN_PREFIX}endpoint/${endpoint}`;
export const agentStandIn = (id: string): string => `${STAND_IN_PREFIX}agent/${id}`;

const STAND_IN_RE = /krama-standin:\/\/(endpoint|agent)\/([A-Za-z0-9_-]+)/g;
const STAND_IN_ANY_RE = /krama-standin:\/\/[^\s"'/]*(\/[A-Za-z0-9_-]*)?/g;

/** Every stand-in reference inside a JSON value, and every string that starts like one but is not well formed. */
export function standInRefs(value: unknown): {
  endpoints: string[];
  agents: string[];
  malformed: string[];
} {
  const endpoints = new Set<string>();
  const agents = new Set<string>();
  const malformed = new Set<string>();
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      const good = new Set<string>();
      for (const m of v.matchAll(STAND_IN_RE)) {
        good.add(m[0]);
        (m[1] === 'endpoint' ? endpoints : agents).add(m[2]!);
      }
      for (const m of v.matchAll(STAND_IN_ANY_RE)) if (!good.has(m[0])) malformed.add(m[0]);
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') Object.values(v).forEach(visit);
  };
  visit(value);
  return { endpoints: [...endpoints], agents: [...agents], malformed: [...malformed] };
}

// ---- Agents ----------------------------------------------------------------

/** What an agent is started from: a bundle the runner fetches and checks by digest. Never a command line. */
export const bundleRef = z.object({
  digest: bundleDigest,
  /** `agent`: one agent's own directory. `pack`: a pack, with the agent picked by `agentId`. */
  kind: z.enum(['agent', 'pack']),
  /** The agent definition inside the bundle. Required for a pack. */
  agentId: z.string().min(1).max(256).optional(),
  /** Where the bundle came from, for the consent prompt on the machine. Not used to fetch anything. */
  source: z
    .object({
      type: z.enum(['git', 'pack', 'local']),
      url: z.string().max(2048).optional(),
      ref: z.string().max(256).optional(),
      name: z.string().max(256).optional(),
    })
    .optional(),
});
export type BundleRef = z.infer<typeof bundleRef>;

/** Environment names a spawn may set. Everything else in the process environment is the runner's own business. */
export const SPAWN_ENV_NAME = /^(KRAMA_[A-Z0-9_]{1,64}|A2A_MCP_PARENT_AGENT_ID)$/;

/** An environment variable that needs a secret. Only the reference travels in a spawn. */
export const secretBinding = z.object({
  /** The variable the agent process reads. */
  env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
  /** The reference, as the agent definition wrote it. */
  ref: z.string().min(1).max(512),
});

const json: z.ZodType<unknown> = z.json();

/** The folder of a run's shared workspace that attached files go in, and the index kept beside them. */
export const INPUTS_DIR = 'inputs' as const;
export const INPUTS_MANIFEST = 'manifest.json' as const;

/**
 * A file the run was given (ADR-0034), named by reference. The runner fetches the bytes through the `artifacts`
 * endpoint of the same spawn and puts them at `inputs/<name>` in the run's shared workspace before it starts the agent.
 * The name is one safe path segment the control plane settled; the runner checks it again.
 */
export const spawnInput = z.object({
  /** The artifact to fetch (`GET /api/v1/artifacts/{artifactId}/content` on the `artifacts` endpoint). */
  artifactId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  name: z
    .string()
    .min(1)
    .max(255)
    .refine(
      (n) => !/[/\\\0]/.test(n) && n !== '.' && n !== '..' && n.toLowerCase() !== INPUTS_MANIFEST,
      { message: 'a file name is one path segment and is not manifest.json' },
    ),
  mediaType: z.string().max(255).default('application/octet-stream'),
  /** The size and checksum the runner checks the fetched bytes against. */
  size: z.int().nonnegative(),
  sha256: sha256Hex,
});
export type SpawnInput = z.infer<typeof spawnInput>;

/**
 * Whether an agent is confined to its run workspace on the machine it runs on, with a sentence for a person that says
 * why. In a spawn it is what the control plane decided; in an agent's description it is what the runner did.
 */
export const agentSandbox = z.object({
  enabled: z.boolean(),
  reason: z.string().max(500),
});
export type AgentSandbox = z.infer<typeof agentSandbox>;

export const spawnParams = z.object({
  orgId,
  runId,
  /** Chosen by the control plane. Asking again with the same id and digest returns the agent that is already there. */
  agentInstanceId,
  bundle: bundleRef,
  /** The backend the control plane expects the bundle to use. The runner refuses when the bundle says otherwise. */
  backend: z.string().regex(/^[a-z][a-z0-9-]*$/),
  role: z.string().min(1).max(128),
  /** `isolated`: a private directory for this agent. `shared`: one directory shared by `key`. */
  workspace: z.object({
    mode: z.enum(['isolated', 'shared']),
    key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  }),
  /** What this run adds to the bundle's own configuration. Data only: see `findExecLike` in `invariants.ts`. */
  overlay: z
    .object({
      model: z.string().max(256).optional(),
      systemPrompt: z.string().max(1_000_000).optional(),
      allowedTools: z.array(z.string().max(256)).max(1024).optional(),
      /** Merged over the wrapper configuration. May name addresses only as stand-in references. */
      config: z.record(z.string(), json).optional(),
    })
    .default({}),
  /** The control-plane endpoints this agent may call. The runner serves a stand-in for each and for nothing else. */
  endpoints: z.array(logicalEndpoint).max(8).default([]),
  /** The other agents of the run this agent may call. */
  peers: z
    .array(
      z.object({
        name: z.string().min(1).max(128),
        agentInstanceId,
        /**
         * The peer runs on another runner: its stand-in is a loopback listener of this runner that forwards the call over
         * the link (a stream whose target is the peer). Sent only to a runner with the `relay.agent` feature on. Absent:
         * the peer is on this runner and is reached on loopback.
         */
        relay: z.boolean().optional(),
      }),
    )
    .max(256)
    .default([]),
  secrets: z.array(secretBinding).max(128).default([]),
  /**
   * Files the run was given, to place in the run's shared workspace under `inputs/` before the agent starts (only for
   * `workspace.mode` `shared`). The runner fetches each through the `artifacts` endpoint, which the spawn must grant.
   */
  inputs: z.array(spawnInput).max(256).default([]),
  /** Plain, non-secret settings for the process. Names are limited to `SPAWN_ENV_NAME`. */
  env: z.record(z.string().regex(SPAWN_ENV_NAME), z.string().max(4096)).default({}),
  /** Nobody is at the machine: the runner starts it only if the digest was approved beforehand. */
  unattended: z.boolean().default(false),
  /**
   * Whether to start the agent inside the runner's sandbox. Absent: inside. A runner on a person's machine starts it
   * outside only if that machine's own policy allows it too.
   */
  sandbox: agentSandbox.optional(),
  /** The runner holds the run for this long without a renewal (see `lease.renew`). */
  lease: z.object({ ttlMs: z.int().positive() }),
});
export type SpawnParams = z.infer<typeof spawnParams>;
export type SpawnParamsInput = z.input<typeof spawnParams>;

/** An agent as its runner reports it. There is no address: the instance id is the address. */
export const runnerAgent = z.object({
  agentInstanceId,
  runId,
  digest: bundleDigest,
  backend: z.string(),
  role: z.string(),
  status: agentStatus,
  startedAt: iso,
  lastHealthAt: iso.optional(),
  /** Times the runner restarted it after a crash. */
  restarts: z.int().nonnegative().default(0),
  /** Set once stopped: how the process ended. */
  exit: z
    .object({ code: z.int().nullable().optional(), signal: z.string().max(32).optional() })
    .optional(),
  /** Why it is unhealthy or stopped, for a person. */
  detail: z.string().max(2000).optional(),
  /**
   * The workspace it works in, in the form `workspace.list` gives: `shared` for the run's shared workspace, or the
   * name of the agent's private directory (its instance id). Never a path.
   */
  workspaceId: z.string().max(128).optional(),
  /** Whether the runner started it inside its sandbox, and why. Absent: an older runner, which always does. */
  sandbox: agentSandbox.optional(),
});
export type RunnerAgent = z.infer<typeof runnerAgent>;

export const lease = z.object({
  runId,
  /** `held`: carry on. `released`: the run is no longer this runner's; stop its agents. */
  state: z.enum(['held', 'released']),
  ttlMs: z.int().positive().optional(),
});

// ---- Workspaces ------------------------------------------------------------

const workspaceTarget = z.object({ runId, workspaceId: z.string().min(1).max(128) });

/** A piece of a file or bundle. `data` is base64. */
const byteRangeResult = z.object({
  sizeBytes: z.int().nonnegative(),
  offset: z.int().nonnegative(),
  data: z.base64(),
  /** This piece reaches the end. */
  eof: z.boolean(),
});

const rangeParams = {
  offset: z.int().nonnegative().default(0),
  maxBytes: z
    .int()
    .positive()
    .max(512 * 1024)
    .default(256 * 1024),
};

// ---- Snapshots (feature `run.snapshot`) ---------------------------------------

/** Chosen by the control plane before it asks, so asking again names the same snapshot. */
export const snapshotId = z.string().regex(/^snap_[A-Za-z0-9]{1,64}$/);

/**
 * The name of one part of a snapshot. It says what the part is and, with the runner's own records, where it goes:
 * `workspace.shared` or `workspace.<agent directory>` (a workspace of the run, as `workspace.list` names it),
 * `session.backend.<backend id>` (session files under the home directory, shared by the agents of that backend) or
 * `session.agent.<agent instance id>` (session files under one agent's own directory). Never a path.
 */
export const snapshotPartId = z
  .string()
  .regex(
    /^(workspace\.[A-Za-z0-9][A-Za-z0-9_.-]{0,127}|session\.backend\.[a-z][a-z0-9-]{0,63}|session\.agent\.agt_[A-Za-z0-9]{1,64})$/,
  );

/** One part: an archive the runner wrote and only a runner reads. The control plane keeps the bytes by their hash. */
export const snapshotPart = z.object({
  id: snapshotPartId,
  kind: z.enum(['workspace', 'session']),
  /** The size of the archive. */
  sizeBytes: z.int().nonnegative(),
  sha256: sha256Hex,
  /** How many files it holds. */
  files: z.int().nonnegative(),
});
export type SnapshotPart = z.infer<typeof snapshotPart>;

const snapshotRange = {
  runId,
  snapshotId,
  part: snapshotPartId,
  ...rangeParams,
};

// ---- The catalogue ---------------------------------------------------------

/** Requests the control plane sends to a runner. */
export const SERVER_METHODS = {
  'agent.spawn': {
    params: spawnParams,
    result: z.object({ agent: runnerAgent, alreadyRunning: z.boolean().default(false) }),
  },
  'agent.stop': {
    params: z.object({ agentInstanceId }),
    /** `stopped: false` means there was nothing to stop. Stopping twice is not an error. */
    result: z.object({ stopped: z.boolean() }),
  },
  'agent.restart': {
    params: z.object({ agentInstanceId }),
    result: z.object({ agent: runnerAgent }),
  },
  'agent.list': {
    params: z.object({
      runId: runId.optional(),
      agentInstanceIds: z.array(agentInstanceId).max(1024).optional(),
    }),
    result: z.object({ agents: z.array(runnerAgent) }),
  },
  'run.release': {
    params: z.object({
      runId,
      /** What becomes of the run's workspaces on the runner. */
      workspace: z.enum(['keep', 'delete']).default('keep'),
      reason: z.string().max(500).optional(),
    }),
    result: z.object({ stopped: z.array(agentInstanceId) }),
  },
  /**
   * Feature `run.snapshot`. Saves the run's workspaces, and the session files of the named agents' backends, as parts
   * the control plane then reads with `snapshot.read`. The run's agents must be stopped first (`conflict` otherwise):
   * nothing is saved under a running process. Which folders hold a backend's session files is the runner's own
   * knowledge (its backend descriptors); the request cannot name a path. Asked again with the same `snapshotId`, it
   * answers with the parts it already made. `too_large` when the parts would pass `maxBytes`.
   */
  'run.snapshot': {
    params: z.object({
      runId,
      snapshotId,
      /** The agents whose session files are wanted. */
      sessions: z.array(agentInstanceId).max(1024).default([]),
      maxBytes: z.int().positive(),
    }),
    result: z.object({ snapshotId, parts: z.array(snapshotPart).max(2048) }),
  },
  /** Feature `run.snapshot`. A piece of a part made by `run.snapshot`. */
  'snapshot.read': {
    params: z.object(snapshotRange),
    result: byteRangeResult,
  },
  /**
   * Feature `run.snapshot`. Puts parts back: the runner fetches each with `snapshot.fetch`, checks its size and hash,
   * and unpacks it where its name says. The run must have no running agent here (`conflict` otherwise). Asked again
   * for a snapshot it has already put back, it changes nothing.
   */
  'run.restore': {
    params: z.object({ runId, snapshotId, parts: z.array(snapshotPart).max(2048) }),
    result: z.object({
      restored: z.array(snapshotPartId),
      alreadyRestored: z.boolean().default(false),
    }),
  },
  'workspace.list': {
    params: z.object({ runId }),
    result: z.object({
      workspaces: z.array(
        z.object({
          id: z.string(),
          mode: z.enum(['isolated', 'shared']),
          agents: z.array(agentInstanceId),
        }),
      ),
    }),
  },
  'workspace.tree': {
    params: workspaceTarget.extend({ path: workspacePath.default('') }),
    result: z.object({ entries: z.array(treeEntry), truncated: z.boolean().default(false) }),
  },
  'workspace.read': {
    params: workspaceTarget.extend({ path: workspacePath.min(1), ...rangeParams }),
    result: byteRangeResult.extend({
      mediaType: z.string().max(255).optional(),
      /** When the file last changed. The control plane builds a validator (`ETag`) from it and the size. */
      modifiedAt: iso.optional(),
    }),
  },
  'workspace.gitStatus': {
    params: workspaceTarget,
    result: gitStatus,
  },
  'workspace.diff': {
    params: workspaceTarget.extend({ base: z.string().max(256).optional() }),
    result: z.object({
      base: z.string().optional(),
      diff: z.string(),
      truncated: z.boolean().default(false),
    }),
  },
  /**
   * Feature `update.policy`: a newer version is wanted. It names a version and nothing else: the runner builds the address
   * itself, from the fixed release host, and checks the signature and checksum before it uses anything. Answered at once
   * (`accepted`: it will fetch it and restart; `current`: it already is that version or newer; `declined`: it will not).
   */
  'update.available': {
    params: z.object({
      version: releaseVersion,
      channel: releaseChannel,
      /** Why now: `minimum` (the runner is too old to work), `recommended`, `approved` (an administrator approved it). */
      reason: z.enum(['minimum', 'recommended', 'approved']),
    }),
    result: z.object({
      state: z.enum(['accepted', 'current', 'declined']),
      detail: humanMessage.optional(),
    }),
  },
  /**
   * Feature `backends.check`: look at the backends of this machine again (all of them, or the named ones) and answer with
   * what was found; `runner.capabilities` follows. It names backends the runner knows and nothing else: which programs
   * are asked, and how, is the runner's own knowledge. `install` also puts the wrapper of a backend in place now and not
   * at first use; a runner on a person's machine refuses that (`forbidden`). With `models` the providers are asked for
   * their models again, whatever they said before; an older runner ignores it.
   */
  'backends.check': {
    params: z.object({
      backends: z
        .array(z.string().regex(/^[a-z][a-z0-9-]*$/))
        .min(1)
        .max(64)
        .optional(),
      install: z.boolean().default(false),
      models: z.boolean().optional(),
    }),
    result: z.object({ backends: z.array(runnerBackend) }),
  },
} as const;

/** Requests a runner sends to the control plane. */
export const RUNNER_METHODS = {
  'bundle.fetch': {
    params: z.object({ digest: bundleDigest, ...rangeParams }),
    result: byteRangeResult.extend({ digest: bundleDigest, mediaType: z.string().max(255) }),
  },
  'secret.request': {
    /** Scoped to one agent of one run: the control plane answers only for references that agent's spawn named. */
    params: z.object({
      runId,
      agentInstanceId,
      refs: z.array(z.string().min(1).max(512)).min(1).max(128),
    }),
    /** Values. The control plane sends this only to a hosted runner (see `invariants.ts`). */
    result: z.object({
      secrets: z.array(z.object({ ref: z.string(), secretValue: z.string() })),
      /** References that have no value in the organisation's store. */
      missing: z.array(z.string()).default([]),
    }),
  },
  'lease.renew': {
    params: z.object({ runIds: z.array(runId).min(1).max(256) }),
    result: z.object({ leases: z.array(lease) }),
  },
  /**
   * Feature `run.snapshot`. A piece of a part named in a `run.restore` this runner is serving. The control plane
   * answers only the runner it asked to restore that run, and only for that snapshot.
   */
  'snapshot.fetch': {
    params: z.object(snapshotRange),
    result: byteRangeResult,
  },
} as const;

export type ServerMethod = keyof typeof SERVER_METHODS;
export type RunnerMethod = keyof typeof RUNNER_METHODS;
export const SERVER_METHOD_NAMES = Object.keys(SERVER_METHODS) as ServerMethod[];
export const RUNNER_METHOD_NAMES = Object.keys(RUNNER_METHODS) as RunnerMethod[];

/** Events a runner sends to the control plane. They expect no answer; an unknown event is ignored. */
export const RUNNER_EVENTS = {
  /** An agent changed state: started, became unhealthy, was restarted, stopped. */
  'agent.status': z.object({ agent: runnerAgent, at: iso }),
  /** What the runner can do changed (a sign-in, a new backend, capacity). Replaces what `hello` said. */
  'runner.capabilities': z.object({ capabilities: runnerCapabilities, at: iso }),
  /**
   * Feature `update.policy`: where an update stands. `draining`: no new runs are taken and the runner will restart;
   * `updated`: the new version connected and passed its health check; `rolled_back`: it did not, and the launcher went
   * back to `version` (the one that failed is `failed`).
   */
  'runner.update': z.object({
    state: z.enum(['downloading', 'draining', 'updated', 'rolled_back', 'failed']),
    version: releaseVersion.optional(),
    /** With `updated`: the version it replaced. With `rolled_back`: the version that failed. */
    other: releaseVersion.optional(),
    detail: humanMessage.optional(),
    at: iso,
  }),
  /** A person on the machine approved or refused a digest. A spawn that got `consent_required` may be tried again. */
  'consent.updated': z.object({
    digest: bundleDigest,
    state: z.enum(['approved', 'denied']),
    at: iso,
  }),
  /**
   * What one agent turn changed in its workspace (feature `workspace.changes`, see `changes.ts`). Sent after the bodies it
   * names have gone up on the `changes` endpoint; the control plane records it in the run's transcript.
   */
  'workspace.changes': workspaceChanges,
} as const;
export type RunnerEvent = keyof typeof RUNNER_EVENTS;
export const RUNNER_EVENT_NAMES = Object.keys(RUNNER_EVENTS) as RunnerEvent[];

/**
 * What a machine tells the control plane when it holds a spawn for consent (`consent_required`), so the web UI can say
 * "Approve on your machine: `krama runner approve <code>`". It describes what was asked, from the runner's own reading
 * of the bundle; it is shown to people and never acted on.
 */
export const consentRequest = z.object({
  /** The short code the person types on the machine: `7KQ-2PD`. */
  code: z.string().regex(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/),
  /** The agent or pack, as its bundle names it. */
  name: z.string().min(1).max(256),
  kind: z.enum(['agent', 'pack']),
  source: bundleRef.shape.source,
  /** What running it asks of the machine. */
  asks: z.object({
    backend: z.string().max(128),
    model: z.string().max(256).optional(),
    /** MCP servers, as `name` or `name: command` (a server that starts a process on the machine). */
    mcpServers: z.array(z.string().max(512)).max(64).default([]),
    tools: z.array(z.string().max(256)).max(256).default([]),
    /** Names of the environment variables it wants secrets for. Never values. */
    secrets: z.array(z.string().max(128)).max(128).default([]),
  }),
  /** The machine's own name for itself, for the message. */
  machine: z.string().max(256).optional(),
  /** The run was not started by a person at the machine: nothing runs until the digest is approved beforehand. */
  unattended: z.boolean().optional(),
});
export type ConsentRequest = z.infer<typeof consentRequest>;

export const controlError = z.object({
  code: controlErrorCode,
  message: humanMessage,
  /** The same request may succeed later without a change. */
  retryable: z.boolean().default(false),
  /** With `consent_required` and `digest_mismatch`: the digest in question. */
  digest: bundleDigest.optional(),
  /** With `consent_required`: what is waiting for approval on the machine. */
  consent: consentRequest.optional(),
  /** With `digest_mismatch`: what the bytes hashed to. */
  actualSha256: sha256Hex.optional(),
});
export type ControlError = z.infer<typeof controlError>;

export type ParamsOf<M extends ServerMethod | RunnerMethod> = M extends ServerMethod
  ? z.infer<(typeof SERVER_METHODS)[M]['params']>
  : M extends RunnerMethod
    ? z.infer<(typeof RUNNER_METHODS)[M]['params']>
    : never;
export type ResultOf<M extends ServerMethod | RunnerMethod> = M extends ServerMethod
  ? z.infer<(typeof SERVER_METHODS)[M]['result']>
  : M extends RunnerMethod
    ? z.infer<(typeof RUNNER_METHODS)[M]['result']>
    : never;
