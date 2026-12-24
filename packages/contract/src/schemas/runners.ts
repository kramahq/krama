import { z } from 'zod';
import { id, iso } from './common.js';
import { orgId, orgRole } from './organization.js';

// ---- Runners as principals of an organisation (ADR-0038, ADR-0035) --------------
//
// A runner (a person's machine, later a sandbox) attaches once, registers its own public key and is then known by this
// record: owned by the person who attached it, listed and revoked by them or by an administrator. The private key is on
// the runner and never here; what the API shows of the key is its thumbprint.

/** A runner's id: `rnr_` and a ULID. It is also the OAuth `client_id` of the runner. */
export const runnerRecordId = id('rnr');
export type RunnerRecordId = z.infer<typeof runnerRecordId>;

export const runnerStatus = z.enum(['pending', 'active', 'revoked']);
export type RunnerRecordStatus = z.infer<typeof runnerStatus>;

export const runnerAttachMethod = z.enum(['browser', 'device', 'enrolment']);

/** Whether the machine is being kept awake for runs, as the runner last said (ADR-0035, OD6). */
export const runnerKeepAwakeView = z.object({
  /** What the machine's own policy asks for. */
  mode: z.enum(['while-running', 'always', 'never']),
  onlyOnMains: z.boolean(),
  /** `holding`: it will not sleep on its own now. `unavailable`: asked for, but this machine cannot do it. */
  state: z.enum(['off', 'idle', 'holding', 'on-battery', 'unavailable']),
  /** For administrators: how it is done on that machine. */
  method: z.string().optional(),
  /** Why it is `unavailable`. */
  reason: z.string().optional(),
});
export type RunnerKeepAwakeView = z.infer<typeof runnerKeepAwakeView>;

// ---- Updates (M13.3i, spec 5a.6) ----------------------------------------------------

/** A runner version as releases name it: `1.4.0` or `1.5.0-beta.2`. */
export const runnerVersion = z
  .string()
  .max(64)
  .regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/);
export const releaseChannelName = z.enum(['stable', 'beta']);
/** How an organisation's runners update: by themselves, when an administrator approves, or not at all. */
export const updatePolicyMode = z.enum(['auto', 'approve', 'pinned']);

/**
 * Where a runner stands against the version policy. `current`: nothing to do. `available`: it will update by itself.
 * `awaiting_approval`: an administrator must approve `target`. `held`: staged rollout has not reached it yet.
 * `stopped`: the rollout was stopped. `pinned`: the organisation keeps it on its version. `below_minimum`: too old to
 * work, admitted only to update. `updating`: it is fetching or restarting.
 */
export const runnerUpdateState = z.object({
  state: z.enum([
    'current',
    'available',
    'awaiting_approval',
    'held',
    'stopped',
    'pinned',
    'below_minimum',
    'updating',
    'unknown',
  ]),
  /** The version it is running. */
  current: runnerVersion.optional(),
  /** The version it is being steered to, when there is one. */
  target: runnerVersion.optional(),
  channel: releaseChannelName,
  /** The last thing it reported about an update: for administrators. */
  last: z
    .object({
      state: z.enum(['downloading', 'draining', 'updated', 'rolled_back', 'failed']),
      version: runnerVersion.optional(),
      other: runnerVersion.optional(),
      detail: z.string().optional(),
      at: iso,
    })
    .optional(),
});
export type RunnerUpdateState = z.infer<typeof runnerUpdateState>;

/** One backend a runner reported, with the provider command line tool it found (which stays the user's). */
export const runnerBackendView = z.object({
  id: z.string(),
  installed: z.boolean(),
  /** Not installed yet: the runner installs it by itself the first time an agent needs it. */
  onDemand: z.boolean().optional(),
  /** The version of the wrapper the runner installed or found. */
  version: z.string().optional(),
  signedIn: z.union([z.boolean(), z.literal('unknown')]),
  detail: z.string().optional(),
  cli: z
    .object({
      name: z.string(),
      version: z.string().optional(),
      minimum: z.string().optional(),
      /** The tool is older than the oldest version the backend or a pack works with. */
      tooOld: z.boolean(),
    })
    .optional(),
});
export type RunnerBackendView = z.infer<typeof runnerBackendView>;

/**
 * Why a runner's WebSocket fails, as it reported on the rescue channel. A copy of the closed list in
 * `@kramahq/runner-protocol` (`RESCUE_REASONS`); a server test checks they match.
 */
export const RUNNER_RESCUE_REASONS = [
  'ws_refused',
  'ws_timeout',
  'ws_closed',
  'tls_failed',
  'proxy_error',
  'unknown',
] as const;

/**
 * A runner that is alive but reaches Krama only through the fallback (the rescue channel, an HTTPS long poll), because
 * its WebSocket cannot be established or kept. `hint` is one sentence for anyone; the rest is the detail an
 * administrator needs.
 */
export const runnerFallbackView = z.object({
  /** When it started reaching Krama this way. */
  since: iso,
  /** Its last poll. */
  lastPollAt: iso,
  reason: z.enum(RUNNER_RESCUE_REASONS),
  /** Attempts to open the WebSocket that failed in a row. */
  attempts: z.number().int().nonnegative(),
  /** What usually causes it, for a person. */
  hint: z.string(),
});
export type RunnerFallbackView = z.infer<typeof runnerFallbackView>;

/**
 * For administrators: the runner's link as the server that answers sees it. `state`: `connected`, `disconnected` (away;
 * its runs wait for it until `graceEndsAt`) or `reset` (back on a new session). `session`: the link session, `active`,
 * `resumable` (dropped, kept for a resume) or `ended`. Absent when this server has not seen the runner since it started.
 */
export const runnerLinkView = z.object({
  state: z.enum(['connected', 'disconnected', 'reset']),
  session: z.enum(['active', 'resumable', 'ended']).optional(),
  /** When it entered `state`. */
  since: iso,
  /** While `disconnected`: when its runs stop waiting for it. */
  graceEndsAt: iso.optional(),
});
export type RunnerLinkView = z.infer<typeof runnerLinkView>;

/** For administrators: a run the runner holds agents of, and its lease on the run (`lease.renew`). */
export const runnerRunView = z.object({
  runId: z.string(),
  lease: z.enum(['held', 'lapsed', 'released']),
});
export type RunnerRunView = z.infer<typeof runnerRunView>;

export const runnerSummary = z.object({
  id: runnerRecordId,
  orgId,
  /** What the machine was called when it was attached. */
  name: z.string(),
  kind: z.enum(['client', 'hosted']),
  status: runnerStatus,
  /** How it was attached: the browser flow, the device flow, or an enrolment token. */
  attachedVia: runnerAttachMethod,
  /** The person who attached it; the runner acts for no one else. */
  ownerId: z.string(),
  /** Whether other people of the organisation may run agents on it. Default: only its owner's runs. */
  shared: z.boolean().optional(),
  ownerName: z.string().optional(),
  os: z.string().optional(),
  version: z.string().optional(),
  /** Whether it is connected right now. */
  connected: z.boolean(),
  /** What the runner last said, while it is connected: whether its policy takes runs nobody started at it. */
  acceptsUnattended: z.boolean().optional(),
  /** What the runner last said about keeping the machine awake for runs. Absent: it does not say. */
  keepAwake: runnerKeepAwakeView.optional(),
  /**
   * Present while the runner is not connected but polls the rescue channel: "reaching Krama through the fallback". The
   * web app shows it instead of plain "offline".
   */
  fallback: runnerFallbackView.optional(),
  /**
   * The last time the service heard from it: now while it is connected, else when its link last went quiet (or, before
   * that was recorded, the last time it got a token). The web app's "Offline since".
   */
  lastSeenAt: iso.optional(),
  /** For administrators: its link and session, while the answering server knows them. */
  link: runnerLinkView.optional(),
  /** For administrators: the runs it holds agents of, with its lease on each. */
  runs: z.array(runnerRunView).optional(),

  /** Version policy and update state; absent while the runner has not connected. */
  update: runnerUpdateState.optional(),
  /** What it reported it can run, with versions; absent while it has not connected. */
  backends: z.array(runnerBackendView).optional(),
  /** For administrators: the SHA-256 thumbprint (RFC 7638) of its public key, and the algorithm. */
  keyThumbprint: z.string().optional(),
  keyAlg: z.enum(['EdDSA', 'ES256']).optional(),
  createdAt: iso,
  attachedAt: iso.optional(),
  keyRotatedAt: iso.optional(),
  lastTokenAt: iso.optional(),
  revokedAt: iso.optional(),
  revokedBy: z.string().optional(),
});
export type RunnerSummary = z.infer<typeof runnerSummary>;

/** What the owner or an administrator may change about a runner. Today its name. */
export const updateRunner = z.object({
  /** What the machine is called in lists. Shown to people only; never used for a decision. */
  name: z.string().trim().min(1).max(64),
});
export type UpdateRunner = z.infer<typeof updateRunner>;

export const listRunnersQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
  status: runnerStatus.optional(),
});

/** An organisation's runner settings. Everything is off, or at its safest, until an administrator changes it. */
export const runnerSettings = z.object({
  /** Whether one-time enrolment tokens may be made and used (unattended machines, fleets). Off by default. */
  enrolmentEnabled: z.boolean(),
  /** The lowest role that may approve attaching a machine. Default `operator`. */
  attachRole: orgRole,
  /** How the organisation's runners update. Default `auto`. */
  updatePolicy: updatePolicyMode,
  /** With `pinned`: the version they stay on. */
  pinnedVersion: runnerVersion.optional(),
  /** With `approve`: the newest version an administrator approved. Runners move to it, never past it. */
  approvedVersion: runnerVersion.optional(),
  /** The release channel of the organisation's runners. Default `stable`. */
  channel: releaseChannelName,
  updatedAt: iso.optional(),
  updatedBy: z.string().optional(),
});
export type RunnerSettingsView = z.infer<typeof runnerSettings>;

export const updateRunnerSettings = z
  .object({
    enrolmentEnabled: z.boolean().optional(),
    attachRole: orgRole.optional(),
    updatePolicy: updatePolicyMode.optional(),
    /** `null` removes the pin. */
    pinnedVersion: runnerVersion.nullable().optional(),
    approvedVersion: runnerVersion.nullable().optional(),
    channel: releaseChannelName.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Change at least one setting',
  });

/**
 * The deployment's rollout of runner versions (staged rollout): a platform administrator sets what every organisation's
 * runners are steered to. `minimum`: below it a runner may connect only to update. `recommended`: per channel, the version
 * runners move to (subject to each organisation's policy). `percentage`: how many runners may take it now; a runner's place
 * is fixed by its id, so raising the number only adds runners. `stopped`: nobody is moved to a recommended version until
 * it is lifted (the minimum still applies).
 */
export const runnerRollout = z.object({
  minimum: runnerVersion.optional(),
  recommended: z.object({ stable: runnerVersion.optional(), beta: runnerVersion.optional() }),
  percentage: z.number().int().min(0).max(100),
  stopped: z.boolean(),
  updatedAt: iso.optional(),
  updatedBy: z.string().optional(),
  /** Whether the caller may change it: platform administrators only. */
  canEdit: z.boolean(),
  /** For the viewer's organisation: how many of its runners are on each version, so a rollout can be watched. */
  versions: z.array(z.object({ version: z.string(), count: z.number().int().nonnegative() })),
});
export type RunnerRolloutView = z.infer<typeof runnerRollout>;

export const updateRunnerRollout = z
  .object({
    minimum: runnerVersion.nullable().optional(),
    recommended: z
      .object({
        stable: runnerVersion.nullable().optional(),
        beta: runnerVersion.nullable().optional(),
      })
      .optional(),
    percentage: z.number().int().min(0).max(100).optional(),
    stopped: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Change at least one setting',
  });

export const createEnrolmentToken = z.object({
  /** A note ("build farm, row 3"); also the runner's name when the runner gives none. */
  label: z.string().trim().min(1).max(64).optional(),
});

/** A one-time enrolment token as it is made: the only time the value is shown. */
export const enrolmentTokenCreated = z.object({
  id: id('ret'),
  /** `kre_...`: give it to the machine as `KRAMA_ENROLL`. Shown once; only its digest is kept. */
  token: z.string(),
  label: z.string().optional(),
  createdAt: iso,
  /** About an hour after it was made. */
  expiresAt: iso,
});

export const enrolmentTokenSummary = z.object({
  id: id('ret'),
  label: z.string().optional(),
  createdBy: z.string(),
  createdByName: z.string().optional(),
  createdAt: iso,
  expiresAt: iso,
  usedAt: iso.optional(),
  runnerId: runnerRecordId.optional(),
  /** When an administrator revoked it before it was used. */
  revokedAt: iso.optional(),
  revokedBy: z.string().optional(),
  /** `unused`, `used`, `expired` or `revoked`. */
  state: z.enum(['unused', 'used', 'expired', 'revoked']),
});
