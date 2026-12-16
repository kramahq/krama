import type { RunnerRolloutView, RunnerSettingsView, RunnerSummary } from '@kramahq/contract';
import { ProblemError } from './problems.js';
import type { MockState } from './state.js';

/**
 * The version rules of the real server (M13.3i), in the mock: which update state a runner is in, what a settings change
 * must satisfy, and the rollout an administrator edits. Versions are semantic (`1.4.0`, `1.5.0-beta.2`).
 */
const SEMVER = /^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/;

const parts = (v: string): number[] => v.split('-')[0]!.split('.').map(Number);
/** Negative when `a` is older than `b`. A pre-release is older than its release. */
export function compareVersions(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return Number(!a.includes('-')) - Number(!b.includes('-'));
}

const bad = (detail: string, field: string): never => {
  throw new ProblemError('validation_failed', 'The setting is not valid', detail, [
    { field, message: detail },
  ]);
};
const checkVersion = (v: unknown, field: string): void => {
  if (typeof v !== 'string' || !SEMVER.test(v)) bad('A version looks like 1.4.0', field);
};

type SettingsBody = Partial<{
  enrolmentEnabled: boolean;
  attachRole: RunnerSettingsView['attachRole'];
  updatePolicy: RunnerSettingsView['updatePolicy'];
  pinnedVersion: string | null;
  approvedVersion: string | null;
  channel: RunnerSettingsView['channel'];
}>;

/** What to set and which keys to drop (`null` removes a pin or an approval). Throws a validation problem. */
export function validateSettingsPatch(
  held: RunnerSettingsView,
  body: SettingsBody,
): { set: Partial<RunnerSettingsView>; remove: ('pinnedVersion' | 'approvedVersion')[] } {
  const { pinnedVersion, approvedVersion, ...rest } = body;
  const set: Partial<RunnerSettingsView> = { ...rest };
  const remove: ('pinnedVersion' | 'approvedVersion')[] = [];
  if (pinnedVersion === null) remove.push('pinnedVersion');
  else if (pinnedVersion !== undefined) {
    checkVersion(pinnedVersion, 'pinnedVersion');
    set.pinnedVersion = pinnedVersion;
  }
  if (approvedVersion === null) remove.push('approvedVersion');
  else if (approvedVersion !== undefined) {
    checkVersion(approvedVersion, 'approvedVersion');
    set.approvedVersion = approvedVersion;
  }
  const policy = set.updatePolicy ?? held.updatePolicy;
  const pinned = remove.includes('pinnedVersion')
    ? undefined
    : (set.pinnedVersion ?? held.pinnedVersion);
  if (policy === 'pinned' && !pinned)
    bad('Say which version to keep the machines on', 'pinnedVersion');
  return { set, remove };
}

type RolloutBody = {
  minimum?: string | null;
  recommended?: { stable?: string | null; beta?: string | null };
  percentage?: number;
  stopped?: boolean;
};

/** The rollout after a change, or a validation problem. */
export function rulesOf(held: MockState['rollout'], body: RolloutBody): MockState['rollout'] {
  const next: MockState['rollout'] = { ...held, recommended: { ...held.recommended } };
  if (body.minimum === null) delete next.minimum;
  else if (body.minimum !== undefined) {
    checkVersion(body.minimum, 'minimum');
    next.minimum = body.minimum;
  }
  for (const ch of ['stable', 'beta'] as const) {
    const v = body.recommended?.[ch];
    if (v === null) delete next.recommended[ch];
    else if (v !== undefined) {
      checkVersion(v, `recommended.${ch}`);
      next.recommended[ch] = v;
    }
  }
  if (body.percentage !== undefined) next.percentage = body.percentage;
  if (body.stopped !== undefined) next.stopped = body.stopped;
  return next;
}

export function rolloutView(s: MockState): RunnerRolloutView {
  const counts = new Map<string, number>();
  for (const r of s.runners)
    if (r.status === 'active' && r.version) counts.set(r.version, (counts.get(r.version) ?? 0) + 1);
  return {
    ...s.rollout,
    canEdit: true,
    versions: [...counts].map(([version, count]) => ({ version, count })),
  };
}

/** A runner with its update state worked out from the organisation's policy and the rollout. */
export function runnerWithUpdate(s: MockState, r: RunnerSummary): RunnerSummary {
  if (r.update || r.status !== 'active' || !r.version) return r;
  const { updatePolicy, pinnedVersion, approvedVersion, channel } = s.runnerSettings;
  const { minimum, recommended, stopped } = s.rollout;
  const rec = recommended[channel];
  const current = r.version;
  const base = { current, channel };
  const below = minimum !== undefined && compareVersions(current, minimum) < 0;
  const newer = (v: string | undefined): v is string => !!v && compareVersions(v, current) > 0;
  let state: NonNullable<RunnerSummary['update']>['state'];
  let target: string | undefined;
  if (below) {
    state = 'below_minimum';
    target = rec ?? minimum;
  } else if (updatePolicy === 'pinned') {
    state = 'pinned';
  } else if (!newer(rec)) {
    state = 'current';
  } else if (updatePolicy === 'approve' && !newer(approvedVersion)) {
    state = 'awaiting_approval';
    target = rec;
  } else if (stopped) {
    state = 'stopped';
    target = rec;
  } else {
    state = 'available';
    target = updatePolicy === 'approve' ? approvedVersion : rec;
  }
  void pinnedVersion;
  return { ...r, update: { state, ...base, ...(target ? { target } : {}) } };
}
