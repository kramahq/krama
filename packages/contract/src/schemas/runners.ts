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
  updatedAt: iso.optional(),
  updatedBy: z.string().optional(),
});
export type RunnerSettingsView = z.infer<typeof runnerSettings>;

export const updateRunnerSettings = z
  .object({
    enrolmentEnabled: z.boolean().optional(),
    attachRole: orgRole.optional(),
  })
  .refine((v) => v.enrolmentEnabled !== undefined || v.attachRole !== undefined, {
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
  /** `unused`, `used` or `expired`. */
  state: z.enum(['unused', 'used', 'expired']),
});
