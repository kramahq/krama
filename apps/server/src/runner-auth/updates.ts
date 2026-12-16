import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ActorRef, OrgId, Principal, RunnerRolloutView } from '@kramahq/contract';
import {
  DEFAULT_ROLLOUT_CONFIG,
  DEFAULT_RUNNER_SETTINGS,
  type RolloutConfig,
  type RolloutStore,
  type RunnerSettings,
  type RunnerStore,
} from '@kramahq/engine';
import {
  decideUpdate,
  type Rollout,
  type RunnerUpdates,
  type UpdatePolicy,
} from '@kramahq/runner-hub';
import { isReleaseVersion } from '@kramahq/runner-protocol';
import { RunnerError, type RunnerAudit } from './service.js';

/** The rollout in a file of the server's home: one document for the deployment, written atomically. */
export class FileRolloutStore implements RolloutStore {
  constructor(private readonly path: string) {}

  async get(): Promise<RolloutConfig> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<RolloutConfig>;
      return {
        ...DEFAULT_ROLLOUT_CONFIG,
        ...raw,
        recommended: { ...(raw.recommended ?? {}) },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_ROLLOUT_CONFIG };
      // A file nobody can read must not move runners: fall back to "no rollout", and say so to whoever asks.
      throw new Error(`Cannot read the runner rollout file ${this.path}: ${(e as Error).message}`, {
        cause: e,
      });
    }
  }

  async put(config: RolloutConfig): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = join(dirname(this.path), `.rollout-${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(config, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(tmp, this.path);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}

const toPolicy = (s: RunnerSettings): UpdatePolicy => ({
  mode: s.updatePolicy,
  channel: s.channel,
  pinnedVersion: s.pinnedVersion,
  approvedVersion: s.approvedVersion,
});
const toRollout = (c: RolloutConfig): Rollout => ({
  minimum: c.minimum,
  recommended: { ...c.recommended },
  percentage: c.percentage,
  stopped: c.stopped,
});

export interface RunnerUpdateServiceOptions {
  runners: RunnerStore;
  rollout: RolloutStore;
  audit: RunnerAudit;
  now?: () => Date;
  /** The versions the connected runners of an organisation report, so a rollout can be watched. */
  versions: (orgId: OrgId) => readonly string[];
  /** Told after the rollout changed: decide again for every connected runner. Never throws into the caller. */
  onChanged?: () => void | Promise<void>;
  onError?: (e: unknown, where: string) => void;
}

const versionOrNull = (what: string, v: string | null | undefined): string | null | undefined => {
  if (v === undefined || v === null) return v;
  if (!isReleaseVersion(v))
    throw new RunnerError('validation_failed', `${what} must look like 1.4.0 or 1.5.0-beta.2`);
  return v;
};

/**
 * The deployment's rollout of runner versions (staged rollout, M13.3i) and what the hub reads to steer runners: the
 * organisation's policy and this rollout, loaded before a runner's hello is read and answered at once after. A change is
 * recorded on the control chain of the organisation the platform administrator made it from.
 */
export class RunnerUpdateService {
  private readonly now: () => Date;
  private readonly policies = new Map<string, RunnerSettings>();
  private rollout: RolloutConfig = { ...DEFAULT_ROLLOUT_CONFIG };

  constructor(private readonly o: RunnerUpdateServiceOptions) {
    this.now = o.now ?? (() => new Date());
  }

  /** What the hub is given: it loads an organisation's policy and the rollout, then decides without waiting. */
  advisor(): RunnerUpdates {
    return {
      prepare: async (orgId) => {
        await this.load(orgId as OrgId);
      },
      decide: ({ runnerId, version, orgId }) =>
        decideUpdate({
          runnerId,
          version,
          policy: toPolicy(this.policies.get(orgId) ?? DEFAULT_RUNNER_SETTINGS),
          rollout: toRollout(this.rollout),
        }),
    };
  }

  /** Reads the organisation's settings and the rollout. A rollout that cannot be read keeps the last one held. */
  async load(orgId: OrgId): Promise<void> {
    this.policies.set(orgId, await this.o.runners.forOrg(orgId).settings());
    try {
      this.rollout = await this.o.rollout.get();
    } catch (e) {
      this.o.onError?.(e, 'rollout');
    }
  }

  async view(orgId: OrgId, canEdit: boolean): Promise<RunnerRolloutView> {
    const c = await this.o.rollout.get();
    const counts = new Map<string, number>();
    for (const v of this.o.versions(orgId)) counts.set(v, (counts.get(v) ?? 0) + 1);
    return {
      ...(c.minimum ? { minimum: c.minimum } : {}),
      recommended: {
        ...(c.recommended.stable ? { stable: c.recommended.stable } : {}),
        ...(c.recommended.beta ? { beta: c.recommended.beta } : {}),
      },
      percentage: c.percentage,
      stopped: c.stopped,
      ...(c.updatedAt ? { updatedAt: c.updatedAt } : {}),
      ...(c.updatedBy ? { updatedBy: c.updatedBy } : {}),
      canEdit,
      versions: [...counts].map(([version, count]) => ({ version, count })),
    };
  }

  async update(
    patch: {
      minimum?: string | null | undefined;
      recommended?:
        { stable?: string | null | undefined; beta?: string | null | undefined } | undefined;
      percentage?: number | undefined;
      stopped?: boolean | undefined;
    },
    by: Principal,
    actor: ActorRef,
    orgId: OrgId,
  ): Promise<RolloutConfig> {
    const held = await this.o.rollout.get();
    const minimum = versionOrNull('The minimum version', patch.minimum);
    const stable = versionOrNull('The stable version', patch.recommended?.stable);
    const beta = versionOrNull('The beta version', patch.recommended?.beta);
    if (
      patch.percentage !== undefined &&
      !(Number.isInteger(patch.percentage) && patch.percentage >= 0 && patch.percentage <= 100)
    )
      throw new RunnerError('validation_failed', 'The percentage is a whole number from 0 to 100');
    const next: RolloutConfig = {
      ...held,
      recommended: { ...held.recommended },
      updatedAt: this.now().toISOString(),
      updatedBy: by.id,
    };
    const set = <K extends 'minimum'>(key: K, v: string | null | undefined) => {
      if (v === null) delete next[key];
      else if (v !== undefined) next[key] = v;
    };
    set('minimum', minimum);
    if (stable === null) delete next.recommended.stable;
    else if (stable !== undefined) next.recommended.stable = stable;
    if (beta === null) delete next.recommended.beta;
    else if (beta !== undefined) next.recommended.beta = beta;
    if (patch.percentage !== undefined) next.percentage = patch.percentage;
    if (patch.stopped !== undefined) next.stopped = patch.stopped;
    await this.o.rollout.put(next);
    this.rollout = next;
    await this.o.audit(
      orgId,
      'runner.rollout.updated',
      actor,
      { type: 'deployment', id: 'runner-rollout' },
      {
        minimum: next.minimum ?? null,
        recommended: next.recommended,
        percentage: next.percentage,
        stopped: next.stopped,
        before: {
          minimum: held.minimum ?? null,
          recommended: held.recommended,
          percentage: held.percentage,
          stopped: held.stopped,
        },
      },
    );
    await Promise.resolve(this.o.onChanged?.()).catch((e: unknown) =>
      this.o.onError?.(e, 'rollout'),
    );
    return next;
  }
}
