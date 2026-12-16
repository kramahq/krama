import { z } from 'zod';
import { iso } from './common.js';
import { orgId } from './organization.js';

// ---- Quotas per organisation (ADR-0036) -------------------------------------

/** The things an organisation is limited in. */
export const QUOTA_KEYS = [
  'concurrentRuns',
  'runsPerDay',
  'sandboxMinutesPerMonth',
  'storageBytes',
  'runners',
] as const;
export const quotaKey = z.enum(QUOTA_KEYS);
export type QuotaKey = z.infer<typeof quotaKey>;

/** A limit is a whole number, or `null` for no limit. */
const limit = z.number().int().min(0).nullable();

/** What an organisation may use: every quota, each a number or `null` (unlimited). */
export const quotaLimits = z.object({
  /** Runs that are open at once (not finished). A run over it waits in the queue, in the `queued` state. */
  concurrentRuns: limit,
  /** Runs created per UTC day. Over it a new run is refused. */
  runsPerDay: limit,
  /** Hosted sandbox time per UTC month, in minutes (counted from hosted runner time). Over it a new run is refused. */
  sandboxMinutesPerMonth: limit,
  /** Bytes of artifacts (and so far nothing else). Over it a new run or upload is refused. */
  storageBytes: limit,
  /** Connected runners. Over it a runner's connection is refused. */
  runners: limit,
});
export type QuotaLimits = z.infer<typeof quotaLimits>;

/** The limits set for one organisation. A quota left out is not set for it: the deployment's default applies. */
export const quotaOverrides = quotaLimits.partial();
export type QuotaOverrides = z.infer<typeof quotaOverrides>;

/** What an organisation is using now, in the unit of its quota. */
export const quotaUsage = z.object({
  concurrentRuns: z.number().int().min(0),
  runsPerDay: z.number().int().min(0),
  sandboxMinutesPerMonth: z.number().min(0),
  storageBytes: z.number().int().min(0),
  runners: z.number().int().min(0),
});
export type QuotaUsage = z.infer<typeof quotaUsage>;

export const orgUsage = z.object({
  orgId,
  /** What applies: the organisation's own limits over the deployment's defaults. `null` is unlimited. */
  limits: quotaLimits,
  /** What the organisation itself has had set (absent quotas follow the default). */
  overrides: quotaOverrides,
  usage: quotaUsage,
  /** Runs waiting for a free slot. */
  queuedRuns: z.number().int().min(0),
  /** The day and month the counters above are for (UTC). */
  period: z.object({ day: z.string(), month: z.string() }),
  /** What the storage figure covers, so nobody reads it as the whole disk. */
  storageCovers: z.array(z.string()),
  /** Whether the caller may change the limits (a platform administrator). */
  canEdit: z.boolean(),
  updatedAt: iso.optional(),
});
export type OrgUsage = z.infer<typeof orgUsage>;

/** Sets the limits of an organisation. It replaces what was set: a quota left out goes back to the default. */
export const setQuotas = z.object({ limits: quotaOverrides });
export type SetQuotas = z.infer<typeof setQuotas>;

// ---- Sandboxes of an organisation (ADR-0035, M13.6c) -------------------------

/** How hosted runs get a sandbox: one each (the default), or a place in the organisation's own long-lived dense sandbox. */
export const sandboxTier = z.enum(['run', 'dense']);
export type SandboxTier = z.infer<typeof sandboxTier>;

/**
 * The sandboxes of an organisation: what it chose, what the platform offers, and where its pool stands. Counts only, no run
 * and no pod name. Open to an administrator of the organisation and to a platform administrator.
 */
export const orgSandboxes = z.object({
  orgId,
  /** Whether this deployment makes sandboxes for hosted runs at all. When not, there is nothing to choose. */
  hosted: z.boolean(),
  /** What the organisation chose. */
  tier: sandboxTier,
  /** What a new run gets now: `dense` only when the organisation chose it and the platform offers it. */
  effectiveTier: sandboxTier,
  /** Whether the platform lets this organisation choose the dense tier. */
  denseAllowed: z.boolean(),
  /** The sandbox class (resources a sandbox gets by default); absent: the platform's default. */
  sandboxClass: z.string().optional(),
  /** The classes the platform defines. */
  classes: z.array(z.string()),
  /** The warm pool: sandboxes started before a run asks for one. */
  warm: z.object({
    supported: z.boolean(),
    count: z.number().int().min(0),
    target: z.number().int().min(0),
  }),
  /** Sandboxes holding a run, and ones asked for that no node has taken yet. */
  active: z.number().int().min(0),
  pending: z.number().int().min(0),
  queuedRuns: z.number().int().min(0),
  /** What sizing the pool is based on; present while one replica has worked it out. */
  autoscaling: z
    .object({
      wanted: z.number().int().min(0),
      bound: z.enum(['demand', 'quota', 'platform', 'organisation']),
      reason: z.enum(['grow', 'hold', 'shrink', 'capped', 'steady']),
    })
    .optional(),
  /** The dense tier's pods and places, when the platform has it. */
  dense: z
    .object({
      pods: z.number().int().min(0),
      ready: z.number().int().min(0),
      runs: z.number().int().min(0),
      runsPerPod: z.number().int().min(1),
      maxPods: z.number().int().min(1),
    })
    .optional(),
  /** Whether the caller may change the tier (an administrator of the organisation), and the class (a platform administrator). */
  canChooseTier: z.boolean(),
  canEditClass: z.boolean(),
  updatedAt: iso.optional(),
});
export type OrgSandboxes = z.infer<typeof orgSandboxes>;

/** Changes the sandboxes of an organisation. What is left out stays. `sandboxClass: null` goes back to the default class. */
export const setOrgSandboxes = z
  .object({
    tier: sandboxTier.optional(),
    sandboxClass: z.string().min(1).max(40).nullable().optional(),
  })
  .strict();
export type SetOrgSandboxes = z.infer<typeof setOrgSandboxes>;
