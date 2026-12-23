import { z } from 'zod';

import { id } from './primitives.js';

/**
 * Shared pieces of the runner protocol: identifiers, digests, limits and the stable code lists. See `PROTOCOL.md` in
 * this folder for the rules these schemas encode.
 */

// ---- Versions --------------------------------------------------------------

/** The protocol version these schemas describe. A new number means a change an old peer cannot ignore. */
export const RUNNER_PROTOCOL_VERSION = 1 as const;

/**
 * How many protocol versions a control plane speaks at once, the current one included: the current and the previous
 * (ADR-0035, "Compatibility across versions"). A breaking change is a new version number; the control plane keeps the
 * one before it for a window, and drops it by lowering `min` here in a later release. This is the one place the window
 * is set; the tests, the schema export and `PROTOCOL.md` section 10 follow from it.
 */
export const RUNNER_PROTOCOL_VERSIONS_SPOKEN = 2;

/** The range of versions a control plane speaks when the current one is `current` (see `RUNNER_PROTOCOL_VERSIONS_SPOKEN`). */
export const supportedProtocolRange = (
  current: number = RUNNER_PROTOCOL_VERSION,
  spoken: number = RUNNER_PROTOCOL_VERSIONS_SPOKEN,
): { min: number; max: number } => ({ min: Math.max(1, current - spoken + 1), max: current });

/** What this build can speak. Both ends offer a range; the highest version in both ranges is used. */
export const RUNNER_PROTOCOL_SUPPORTED: { readonly min: number; readonly max: number } =
  supportedProtocolRange();

export const protocolRange = z
  .object({ min: z.int().positive(), max: z.int().positive() })
  .refine((r) => r.min <= r.max, { message: 'min must not be greater than max' });
export type ProtocolRange = z.infer<typeof protocolRange>;

/** Optional behaviour added without a new version. Offered in `hello`, enabled in `welcome`; unknown names are ignored. */
export const featureName = z
  .string()
  .regex(/^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)*$/)
  .max(64);

/**
 * Features of version 1 (section 10). `spawn.inputs`: the runner places the files named in `inputs` of an
 * `agent.spawn` in the run's shared workspace, fetching them through the `artifacts` endpoint.
 */
export const SPAWN_INPUTS_FEATURE = 'spawn.inputs' as const;

/**
 * `relay.agent` (section 8.5, "Runner to control plane, to another agent"): the runner may open an HTTP stream whose
 * target is an agent of the same run on another runner, and a spawn may mark a peer `relay`. The control plane relays
 * the stream to the runner that holds the agent (ADR-0035, "Placement is per agent").
 */
export const RELAY_AGENT_FEATURE = 'relay.agent' as const;

/**
 * `update.policy` (M13.3i): `welcome` carries `update` (the version policy of this runner: minimum, recommended, channel
 * and mode) and the control plane may send `update.available` and receive `runner.update`. A control plane sends none of
 * them to a runner that has not turned the feature on.
 */
export const UPDATE_POLICY_FEATURE = 'update.policy' as const;

/** A release channel. `stable` is the default; `beta` gets releases earlier. */
export const releaseChannel = z.enum(['stable', 'beta']);
export type ReleaseChannel = z.infer<typeof releaseChannel>;

/** A runner version as releases name it: `1.4.0` or `1.5.0-beta.2` (semantic versioning, no build metadata). */
export const releaseVersion = z
  .string()
  .max(64)
  .regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/);
export type ReleaseVersion = z.infer<typeof releaseVersion>;

/**
 * `run.snapshot`: the runner saves a run's workspaces and its agents' session files into parts the control plane reads
 * (`run.snapshot`, `snapshot.read`), and puts such parts back into a new sandbox (`run.restore`, `snapshot.fetch`). A
 * runner offers it only where the control plane may hold those files: never a runner on a person's own machine.
 */
export const RUN_SNAPSHOT_FEATURE = 'run.snapshot' as const;

/**
 * `backends.check`: the runner looks again at the backends of its machine when the control plane asks (`backends.check`),
 * so a person can see whether a sign-in or an installation they just did worked. Without it a control plane shows what
 * the runner last reported.
 */
export const BACKENDS_CHECK_FEATURE = 'backends.check' as const;

// ---- Identifiers -----------------------------------------------------------

export const orgId = id('org');
export const runId = id('run');
/** A runner's identity, given at enrolment (or fixed for the in-process runner). */
export const runnerId = id('rnr');
/** One logical connection of a runner. It survives reconnects until either end resets it. */
export const runnerSessionId = id('rns');
/** An agent process a runner started. This is the address of the agent: the protocol never carries its URL or port. */
export const agentInstanceId = id('agt');

/** Where the runner runs. It decides what may be sent to it (see `invariants.ts`). */
export const runnerKind = z.enum(['inprocess', 'client', 'hosted']);
export type RunnerKind = z.infer<typeof runnerKind>;

/** Content digest of a bundle: the only way to name what an agent is started from. */
export const bundleDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export type BundleDigest = z.infer<typeof bundleDigest>;

export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** A sequence number: positive, counted per direction within a session, shared by every stream. */
export const seq = z.int().positive();
/** A position: the highest sequence number received in order. 0 means nothing yet. */
export const seqPosition = z.int().nonnegative();

/** Stream 0 carries control messages. HTTP streams use 1 and above. */
export const CONTROL_STREAM = 0 as const;
export const streamId = z.int().positive();
/** Streams opened by the control plane are odd, streams opened by the runner are even, so the two never collide. */
export const serverStreamId = streamId.refine((n) => n % 2 === 1, {
  message: 'a stream opened by the control plane has an odd id',
});
export const runnerStreamId = streamId.refine((n) => n % 2 === 0, {
  message: 'a stream opened by the runner has an even id',
});

/** Correlates a response with its request. Chosen by the requester, unique among its requests in the session. */
export const correlationId = z.string().min(1).max(64);

/**
 * Names one logical HTTP request, whatever stream carries it. Chosen by the opener and kept if the same request is ever
 * opened again, which is how the other end recognises a repeat.
 */
export const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

/**
 * A path inside a workspace: relative, forward slashes, no `..`, no drive letter. The runner still resolves links and
 * checks the real location; this only keeps the obviously wrong ones off the wire.
 */
export const workspacePath = z
  .string()
  .max(4096)
  .refine(
    (p) =>
      !p.includes('\0') &&
      !p.includes('\\') &&
      !p.startsWith('/') &&
      !/^[A-Za-z]:/.test(p) &&
      !p.split('/').includes('..'),
    { message: 'must be a relative path inside the workspace' },
  );

// ---- Limits ----------------------------------------------------------------

/** Set by the control plane in `welcome`; both ends keep to them for the life of the session. */
export const linkLimits = z.object({
  /** Largest encoded frame, in bytes. A larger frame closes the connection (`frame_too_large`). */
  maxFrameBytes: z.int().positive(),
  /** Largest body of one `http.data` frame, in bytes before encoding. */
  maxChunkBytes: z.int().positive(),
  /** Body bytes a sender may send on a new stream before the receiver grants more. */
  initialStreamCredit: z.int().nonnegative(),
  /** HTTP streams one end may have open at once. */
  maxOpenStreams: z.int().positive(),
  /** A sender stops when this many of its frames are not yet acknowledged. */
  maxUnackedFrames: z.int().positive(),
  /** A sender stops when its unacknowledged frames add up to this many bytes. */
  maxUnackedBytes: z.int().positive(),
});
export type LinkLimits = z.infer<typeof linkLimits>;

export const DEFAULT_LINK_LIMITS: LinkLimits = {
  maxFrameBytes: 1024 * 1024,
  maxChunkBytes: 64 * 1024,
  initialStreamCredit: 256 * 1024,
  maxOpenStreams: 256,
  maxUnackedFrames: 4096,
  maxUnackedBytes: 16 * 1024 * 1024,
};

// ---- Stable codes ----------------------------------------------------------

/** Why a connection is refused or closed. A code keeps its meaning; a new one is added only behind a feature. */
export const CLOSE_CODES = [
  'version_unsupported',
  'unauthorized',
  'revoked',
  'runner_kind_not_allowed',
  'replaced',
  'going_away',
  'heartbeat_timeout',
  'protocol_error',
  'invariant_violation',
  'seq_gap',
  'frame_too_large',
  'flow_control_violation',
  'unacked_overflow',
  'busy',
  'internal',
] as const;
export const closeCode = z.enum(CLOSE_CODES);
export type CloseCode = z.infer<typeof closeCode>;

/** Why a control request failed. */
export const CONTROL_ERROR_CODES = [
  'invalid_params',
  'method_not_found',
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
  'lease_lapsed',
  'secret_values_forbidden',
  'secret_not_found',
  'too_large',
  'timeout',
  'unavailable',
  'internal',
] as const;
export const controlErrorCode = z.enum(CONTROL_ERROR_CODES);
export type ControlErrorCode = z.infer<typeof controlErrorCode>;

/** Why an HTTP stream was aborted. */
export const STREAM_ABORT_CODES = [
  'not_allowed',
  'agent_not_found',
  'agent_not_running',
  'binding_invalid',
  'endpoint_unknown',
  'duplicate_request',
  'lease_lapsed',
  'too_many_streams',
  'upstream_unreachable',
  'upstream_reset',
  'timeout',
  'canceled',
  'stream_lost',
  'too_large',
  'flow_control_violation',
  'internal',
] as const;
export const streamAbortCode = z.enum(STREAM_ABORT_CODES);
export type StreamAbortCode = z.infer<typeof streamAbortCode>;

/** A message for a person or a log. Never a secret, never a stack trace. */
export const humanMessage = z.string().max(2000);
