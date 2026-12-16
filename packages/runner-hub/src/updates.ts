import { createHash } from 'node:crypto';
import {
  compareVersions,
  isNewerVersion,
  parseVersion,
  type ReleaseChannel,
  type UpdateNotice,
} from '@kramahq/runner-protocol';

/**
 * What the control plane decides about one runner's version (M13.3i, spec 5a.6): from the organisation's policy and the
 * deployment's rollout, which version the runner is steered to, if any. Pure: no clock, no store. It names versions and
 * nothing else; the runner builds the address itself and checks the signature.
 */

/** An organisation's say in how its runners update. */
export interface UpdatePolicy {
  /** `auto`: follow the recommended version. `approve`: only up to the version an administrator approved. `pinned`: stay. */
  mode: 'auto' | 'approve' | 'pinned';
  channel: ReleaseChannel;
  /** With `pinned`: the version they are kept on. */
  pinnedVersion?: string | undefined;
  /** With `approve`: the newest version an administrator approved. */
  approvedVersion?: string | undefined;
}

/** The deployment's rollout (staged rollout). */
export interface Rollout {
  /** Below it a runner may connect only to update. */
  minimum?: string | undefined;
  recommended: { stable?: string | undefined; beta?: string | undefined };
  /** 0 to 100: how many runners may take the recommended version now. */
  percentage: number;
  /** Nobody is moved to a recommended version until this is lifted. The minimum still applies. */
  stopped: boolean;
}

export const DEFAULT_UPDATE_POLICY: UpdatePolicy = { mode: 'auto', channel: 'stable' };
export const DEFAULT_ROLLOUT: Rollout = { recommended: {}, percentage: 100, stopped: false };

export type UpdateStateName =
  | 'current'
  | 'available'
  | 'awaiting_approval'
  | 'held'
  | 'stopped'
  | 'pinned'
  | 'below_minimum'
  | 'unknown';

export interface UpdateDecision {
  state: UpdateStateName;
  current: string;
  /** The version to move to, always newer than `current`. */
  target?: string;
  /** Why the runner is asked to move to `target`. */
  reason?: 'minimum' | 'recommended' | 'approved';
  /** The newest version the policy would allow if only an approval or the rollout were different. */
  recommended?: string;
  notice: UpdateNotice;
}

/**
 * A runner's place in a staged rollout of `version`, 0 to 99: fixed by the runner's id and the version, so raising the
 * percentage only adds runners and a runner never drops out again.
 */
export function rolloutBucket(runnerId: string, version: string): number {
  const h = createHash('sha256').update(`${version}\n${runnerId}`).digest();
  return h.readUInt32BE(0) % 100;
}

const newerThan = (v: string | undefined, current: string): v is string =>
  v !== undefined && parseVersion(v) !== undefined && isNewerVersion(v, current);

export function decideUpdate(input: {
  runnerId: string;
  /** The version the runner says it is. */
  version: string;
  policy?: UpdatePolicy;
  rollout?: Rollout;
}): UpdateDecision {
  const policy = input.policy ?? DEFAULT_UPDATE_POLICY;
  const rollout = input.rollout ?? DEFAULT_ROLLOUT;
  const current = input.version;
  const recommended = rollout.recommended[policy.channel];
  const validMinimum =
    rollout.minimum !== undefined && parseVersion(rollout.minimum) ? rollout.minimum : undefined;
  const notice = (belowMinimum: boolean): UpdateNotice => ({
    channel: policy.channel,
    mode: policy.mode,
    belowMinimum,
    ...(validMinimum ? { minimum: validMinimum } : {}),
    ...(recommended && parseVersion(recommended) ? { recommended } : {}),
  });
  if (!parseVersion(current)) return { state: 'unknown', current, notice: notice(false) };

  // Too old to work: it updates now, whatever the organisation's policy, the rollout percentage or a stop.
  if (validMinimum && compareVersions(current, validMinimum) < 0) {
    const pinned = policy.mode === 'pinned' ? policy.pinnedVersion : undefined;
    const candidates = [pinned, recommended, validMinimum].filter(
      (v): v is string => v !== undefined && parseVersion(v) !== undefined,
    );
    const target = candidates.find((v) => compareVersions(v, validMinimum) >= 0)!;
    return {
      state: 'below_minimum',
      current,
      target,
      reason: 'minimum',
      ...(recommended ? { recommended } : {}),
      notice: notice(true),
    };
  }

  const done = (d: Omit<UpdateDecision, 'current' | 'notice'>): UpdateDecision => ({
    current,
    notice: notice(false),
    ...d,
  });
  const steer = (
    candidate: string,
    reason: 'recommended' | 'approved',
    honourPercentage: boolean,
  ): UpdateDecision => {
    if (rollout.stopped) return done({ state: 'stopped', recommended: candidate });
    if (honourPercentage && rolloutBucket(input.runnerId, candidate) >= rollout.percentage)
      return done({ state: 'held', recommended: candidate });
    return done({ state: 'available', target: candidate, reason, recommended: candidate });
  };

  switch (policy.mode) {
    case 'pinned':
      // An explicit choice of the organisation: it ignores the percentage but not a stop.
      return newerThan(policy.pinnedVersion, current)
        ? steer(policy.pinnedVersion, 'approved', false)
        : done({ state: 'pinned' });
    case 'approve': {
      if (newerThan(policy.approvedVersion, current))
        return steer(policy.approvedVersion, 'approved', true);
      return newerThan(recommended, current)
        ? done({ state: 'awaiting_approval', recommended })
        : done({ state: 'current' });
    }
    default:
      return newerThan(recommended, current)
        ? steer(recommended, 'recommended', true)
        : done({ state: 'current' });
  }
}
