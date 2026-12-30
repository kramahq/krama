import { z } from 'zod';

import { iso } from './primitives.js';
import {
  RUNNER_PROTOCOL_SUPPORTED,
  closeCode,
  featureName,
  humanMessage,
  linkLimits,
  orgId,
  releaseChannel,
  releaseVersion,
  protocolRange,
  runnerId,
  runnerKind,
  runnerSessionId,
  seqPosition,
  type ProtocolRange,
} from './common.js';

/**
 * The handshake: the first frame in each direction on every connection. The runner sends `hello`; the control plane
 * answers `welcome` or `reject`. These frames carry no sequence number. Who the runner is was already settled by the
 * transport (its credential on the connection request); nothing here is a credential.
 */

/** How a backend may be given its credentials (ADR-0035: a subscription login is used only on the user's own machine). */
export const backendAuthMode = z.enum(['apiKey', 'cloudCredential', 'subscriptionLogin']);
export type BackendAuthMode = z.infer<typeof backendAuthMode>;

/**
 * One thing the runner looked at to say whether a backend can run there, for a person to read. `pending`: nothing to do,
 * the runner sees to it (or cannot look yet). `unknown`: it could not tell. Never a value of a key, and a path under
 * the account's home directory is written with `$HOME`.
 */
export const runnerBackendCheck = z.object({
  /** `wrapper`, `program`, `sign-in`, or the id of a prerequisite of the backend. */
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  label: z.string().min(1).max(200),
  state: z.enum(['ok', 'problem', 'pending', 'unknown']),
  detail: z.string().max(500).optional(),
  /** What a person does about it. */
  fix: z.string().max(500).optional(),
  /** The command that does it, to copy into a terminal on that machine. */
  command: z.string().max(1000).optional(),
});
export type RunnerBackendCheck = z.infer<typeof runnerBackendCheck>;

/**
 * The models a backend can use on this machine: what its provider lists for the account agents run with there. A runner
 * asks the wrapper (`models --json`), which sends nothing to a model.
 */
export const runnerBackendModels = z.object({
  items: z
    .array(
      z.object({
        /** The name the wrapper's `model` setting takes. */
        id: z.string().min(1).max(200),
        /** The provider's name for people. */
        name: z.string().max(200).optional(),
        /** For a name that moves with the provider's releases (`sonnet`): the model it stands for today. */
        resolvesTo: z.string().max(200).optional(),
      }),
    )
    .max(1000),
  /** The model that `auto` is now, when the provider says. */
  default: z.string().max(200).optional(),
  /**
   * Why there is no list, or why the one here could not be asked for again. `code` is one of the wrapper's
   * (`signed-out`, `empty`, `unreachable`, `unsupported`, `failed`), and more can come.
   */
  problem: z
    .object({ code: z.string().regex(/^[a-z][a-z-]{0,31}$/), message: z.string().max(500) })
    .optional(),
  /** When the provider gave this list, or did not. */
  at: iso,
});
export type RunnerBackendModels = z.infer<typeof runnerBackendModels>;

/** One wrapper as the runner found it on its machine. */
export const runnerBackend = z.object({
  /** Backend id from the registry, e.g. `a2a-codex`. */
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  installed: z.boolean(),
  /**
   * With `installed: false`: the runner installs the wrapper by itself the first time an agent needs it, so the backend
   * can be placed there. The first `agent.spawn` of it then takes as long as the download.
   */
  onDemand: z.boolean().optional(),
  /** Being installed right now. */
  installing: z.boolean().optional(),
  /** Version of the wrapper package, when installed. */
  version: z.string().max(64).optional(),
  /** `unknown`: the runner could not tell (the backend has no check). */
  signedIn: z.union([z.boolean(), z.literal('unknown')]),
  /** The ways this backend can get credentials on this machine. */
  authModes: z.array(backendAuthMode).default([]),
  /** Why it is not usable, for a person. */
  detail: z.string().max(500).optional(),
  /**
   * The provider's own command line tool, which stays the user's (`codex`, `claude`): what the runner found, so the web
   * app can warn when a pack needs a newer one. Behind nothing: an old control plane ignores it.
   */
  cli: z
    .object({
      name: z.string().min(1).max(64),
      version: z.string().max(64).optional(),
      /** The oldest version the backend or pack says it works with. */
      minimum: z.string().max(64).optional(),
    })
    .optional(),
  /** What was looked at, when the runner looked. Behind nothing: an old control plane ignores it. */
  checks: z.array(runnerBackendCheck).max(16).optional(),
  checkedAt: iso.optional(),
  /**
   * The models its provider lists. Absent: the wrapper is not there, or cannot list them (an older runner or wrapper).
   * Behind nothing: an old control plane ignores it.
   */
  models: runnerBackendModels.optional(),
});
export type RunnerBackend = z.infer<typeof runnerBackend>;

export const runnerCapacity = z.object({
  /** Agents this runner will run at once. */
  maxAgents: z.int().nonnegative(),
  runningAgents: z.int().nonnegative(),
  /** Runs it will hold at once, when it limits them. */
  maxRuns: z.int().positive().optional(),
});

/** Whether the machine is being kept awake for runs (ADR-0035, OD6). A statement by the runner, for people to read. */
export const runnerKeepAwake = z.object({
  /** What the machine's own policy asks for. */
  mode: z.enum(['while-running', 'always', 'never']),
  /** Whether it is held only on mains power. */
  onlyOnMains: z.boolean().default(false),
  /** `holding`: the machine will not sleep on its own now. `unavailable`: asked for, but this machine cannot do it. */
  state: z.enum(['off', 'idle', 'holding', 'on-battery', 'unavailable']),
  /** How it is done here (`caffeinate`, `systemd-inhibit`, `SetThreadExecutionState`). */
  method: z.string().max(64).optional(),
  /** Why it is `unavailable`. */
  reason: z.string().max(300).optional(),
});
export type RunnerKeepAwake = z.infer<typeof runnerKeepAwake>;

/** What a runner can do. Placement reads this; it is a statement by the runner, checked again when it is asked to spawn. */
export const runnerCapabilities = z.object({
  os: z.object({
    platform: z.enum(['windows', 'macos', 'linux']),
    arch: z.string().max(32),
    release: z.string().max(128).optional(),
  }),
  backends: z.array(runnerBackend),
  /** Free labels for placement (`laptop`, `gpu`, `team-a`). */
  labels: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/)).max(64),
  capacity: runnerCapacity,
  /** Whether the machine's own policy lets it take runs nobody is watching. */
  acceptsUnattended: z.boolean().default(false),
  /** Absent: the runner does not keep the machine awake (older runners, hosted sandboxes, the server's own). */
  keepAwake: runnerKeepAwake.optional(),
});
export type RunnerCapabilities = z.infer<typeof runnerCapabilities>;

/** Asks to continue a session after a drop. */
export const resumeRequest = z.object({
  sessionId: runnerSessionId,
  /** The highest sequence number the runner has received in order from the control plane. */
  lastReceivedSeq: seqPosition,
});

export const hello = z.object({
  t: z.literal('hello'),
  /** The versions the runner can speak. */
  protocol: protocolRange,
  runner: z.object({
    id: runnerId,
    kind: runnerKind,
    /** Version of the runner program. */
    version: z.string().max(64),
    /** A name a person gave the machine. */
    name: z.string().max(128).optional(),
  }),
  capabilities: runnerCapabilities,
  features: z.array(featureName).max(64).default([]),
  resume: resumeRequest.optional(),
});
export type Hello = z.infer<typeof hello>;

/** What became of the session. */
export const sessionResume = z.discriminatedUnion('status', [
  /** A first connection: both directions start at sequence number 1. */
  z.object({ status: z.literal('new') }),
  /** The session continues. Each end sends again everything after the other's `lastReceivedSeq`, with the same numbers. */
  z.object({
    status: z.literal('resumed'),
    /** The highest sequence number the control plane has received in order from the runner. */
    lastReceivedSeq: seqPosition,
  }),
  /**
   * The old session could not be continued, so this is a new one: numbering starts again at 1, every stream and every
   * unanswered request of the old session is gone, and nothing of it is sent again as it was.
   */
  z.object({
    status: z.literal('reset'),
    reason: z.enum(['unknown_session', 'expired', 'position_lost', 'server_restarted']),
  }),
]);
export type SessionResume = z.infer<typeof sessionResume>;

/**
 * The version policy the control plane holds for one runner (feature `update.policy`). `minimum`: below it the runner
 * may stay connected only to update. `recommended`: what it is steered towards on its `channel`. `mode`: how an update
 * starts (the organisation's setting). It names versions, never places: the runner builds every address itself.
 */
export const updateNotice = z.object({
  channel: releaseChannel,
  mode: z.enum(['auto', 'approve', 'pinned']),
  minimum: releaseVersion.optional(),
  recommended: releaseVersion.optional(),
  /** The runner is older than `minimum`: it is admitted only to update and is given no work. */
  belowMinimum: z.boolean().default(false),
});
export type UpdateNotice = z.infer<typeof updateNotice>;

export const welcome = z.object({
  t: z.literal('welcome'),
  /** The version both ends will speak. */
  protocol: z.int().positive(),
  /** The offered features the control plane turned on. */
  features: z.array(featureName).max(64).default([]),
  /** The organisation the runner belongs to, as the control plane knows it. */
  orgId,
  runnerId,
  session: z.object({ id: runnerSessionId, resume: sessionResume }),
  limits: linkLimits,
  heartbeat: z.object({
    /** An end that has sent nothing for this long sends a `ping`. */
    intervalMs: z.int().positive(),
    /** An end that has received nothing for this long treats the connection as lost. */
    timeoutMs: z.int().positive(),
  }),
  serverTime: iso,
  /** Present when the feature `update.policy` is on. */
  update: updateNotice.optional(),
});
export type Welcome = z.infer<typeof welcome>;

/** The connection is refused; the control plane closes it after this frame. */
export const reject = z.object({
  t: z.literal('reject'),
  code: closeCode,
  message: humanMessage,
  /** With `version_unsupported`: what the control plane can speak. */
  supported: protocolRange.optional(),
  /** Whether trying again can help, and how long to wait first. Absent means do not try again without a change. */
  retryAfterMs: z.int().nonnegative().optional(),
});
export type Reject = z.infer<typeof reject>;

/**
 * The version two ends will speak: the highest in both ranges, or `undefined` when they share none (the control plane
 * then answers `reject` with `version_unsupported`).
 */
export function negotiateProtocol(
  offered: ProtocolRange,
  supported: ProtocolRange = RUNNER_PROTOCOL_SUPPORTED,
): number | undefined {
  const version = Math.min(offered.max, supported.max);
  return version >= offered.min && version >= supported.min ? version : undefined;
}

/** The `reject` a control plane sends when `negotiateProtocol` finds no common version. */
export function versionMismatch(
  offered: ProtocolRange,
  supported: ProtocolRange = RUNNER_PROTOCOL_SUPPORTED,
): Reject {
  return {
    t: 'reject',
    code: 'version_unsupported',
    message:
      offered.max < supported.min
        ? `The runner speaks protocol ${offered.min}-${offered.max}; this server needs ${supported.min} or later. Update the runner.`
        : `The runner needs protocol ${offered.min} or later; this server speaks ${supported.min}-${supported.max}. Update the server.`,
    supported: { ...supported },
  };
}

/** The features both ends know, in the order the runner offered them. */
export const negotiateFeatures = (offered: readonly string[], known: readonly string[]): string[] =>
  offered.filter((f, i) => known.includes(f) && offered.indexOf(f) === i);
