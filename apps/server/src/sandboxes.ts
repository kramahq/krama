import type { ActorRef, OrgId, OrgSandboxes } from '@kramahq/contract';
import {
  DEFAULT_SANDBOX_CHOICE,
  denseAllowedFor,
  tierFor,
  type DemandSource,
  type DensePlatformPolicy,
  type OrgSandboxChoice,
  type PoolController,
  type PoolDemand,
  type PoolObservation,
  type RunnerResources,
  type RunnerSettings,
  type SandboxPools,
  type SandboxTier,
} from '@kramahq/engine';

/** Where an organisation's sandbox choice lives: its runner settings, a document per organisation. */
export interface SandboxChoiceStore {
  forOrg(orgId: OrgId): {
    settings(): Promise<RunnerSettings>;
    putSettings(s: RunnerSettings): Promise<void>;
  };
}

export interface SandboxServiceOptions {
  store: SandboxChoiceStore;
  /** Whether this deployment makes sandboxes for hosted runs. */
  hosted: boolean;
  dense?: DensePlatformPolicy | undefined;
  /** The classes the platform defines, by name. */
  classes?: Record<string, RunnerResources> | undefined;
  /** The class an organisation that chose none gets. */
  defaultClass?: string | undefined;
  pools?: SandboxPools | undefined;
  controller?: PoolController | undefined;
  demand?: DemandSource | undefined;
  /** Records what an administrator changed on the organisation's control chain. */
  record: (
    orgId: OrgId,
    kind: string,
    actor: ActorRef,
    subject: { type: string; id: string },
    detail: Record<string, unknown>,
  ) => Promise<void>;
  now?: () => Date;
  /** How long a look at the cluster is reused (the dashboard and the metrics share it). Default 10 s. */
  cacheMs?: number;
}

/** What an organisation's administrator may be refused: a sentence safe to show. */
export class SandboxChoiceError extends Error {
  override name = 'SandboxChoiceError';
}

export interface SandboxState {
  orgId: string;
  observation: PoolObservation | undefined;
  demand: PoolDemand | undefined;
}

/**
 * The sandboxes of the organisations (ADR-0035, M13.6c): which tier each chose, whether the platform lets it, and where its
 * pool stands. The choice is kept with the organisation's runner settings. Only the organisation's own record is ever read
 * for an organisation: nothing here lists or compares organisations for a caller.
 */
export class SandboxService {
  private seen: { at: number; byOrg: Map<string, PoolObservation> } | undefined;

  constructor(private readonly o: SandboxServiceOptions) {}

  private now(): number {
    return (this.o.now?.() ?? new Date()).getTime();
  }

  /** Forgets the last look at the cluster: the next read asks again. */
  refresh(): void {
    this.seen = undefined;
  }

  get classNames(): string[] {
    return Object.keys(this.o.classes ?? {});
  }

  async choiceOf(orgId: OrgId): Promise<OrgSandboxChoice> {
    const s = (await this.o.store.forOrg(orgId).settings()).sandbox;
    return s
      ? { tier: s.tier, ...(s.sandboxClass ? { sandboxClass: s.sandboxClass } : {}) }
      : DEFAULT_SANDBOX_CHOICE;
  }

  /** The tier a new run of the organisation gets. */
  async tierOf(orgId: OrgId): Promise<SandboxTier> {
    return tierFor(orgId, await this.choiceOf(orgId), this.o.dense);
  }

  /** The resources the organisation's sandbox class gives its sandboxes; absent: the deployment's defaults. */
  async classResources(orgId: OrgId): Promise<RunnerResources | undefined> {
    const name = (await this.choiceOf(orgId)).sandboxClass ?? this.o.defaultClass;
    const c = name ? this.o.classes?.[name] : undefined;
    return c ? { ...c } : undefined;
  }

  private async observations(): Promise<Map<string, PoolObservation>> {
    const ttl = this.o.cacheMs ?? 10_000;
    if (this.seen && this.now() - this.seen.at < ttl) return this.seen.byOrg;
    const byOrg = new Map<string, PoolObservation>();
    if (this.o.pools)
      for (const obs of await this.o.pools.observe().catch(() => [] as PoolObservation[]))
        byOrg.set(obs.orgId, obs);
    this.seen = { at: this.now(), byOrg };
    return byOrg;
  }

  /** The state of every organisation's pool, for the metrics: the cluster's counts and the queue. */
  async states(): Promise<SandboxState[]> {
    const seen = await this.observations();
    const out: SandboxState[] = [];
    for (const [orgId, observation] of seen)
      out.push({ orgId, observation, demand: await this.o.demand?.demandOf(orgId) });
    return out;
  }

  async view(orgId: OrgId, caller: { platform: boolean; admin: boolean }): Promise<OrgSandboxes> {
    const settings = await this.o.store.forOrg(orgId).settings();
    const choice = await this.choiceOf(orgId);
    const allowed = denseAllowedFor(orgId, this.o.dense);
    const obs = (await this.observations()).get(orgId);
    const demand = await this.o.demand?.demandOf(orgId);
    const plan = this.o.controller?.stateOf(orgId);
    return {
      orgId,
      hosted: this.o.hosted,
      tier: choice.tier,
      effectiveTier: tierFor(orgId, choice, this.o.dense),
      denseAllowed: allowed,
      ...((choice.sandboxClass ?? this.o.defaultClass)
        ? { sandboxClass: (choice.sandboxClass ?? this.o.defaultClass)! }
        : {}),
      classes: this.classNames,
      warm: {
        supported: obs?.warmSupported ?? false,
        count: obs?.warm ?? 0,
        target: obs?.warmTarget ?? 0,
      },
      active: obs?.active ?? 0,
      pending: obs?.pending ?? 0,
      queuedRuns: demand?.queuedRuns ?? 0,
      ...(plan
        ? { autoscaling: { wanted: plan.wanted, bound: plan.bound, reason: plan.reason } }
        : {}),
      ...(obs?.dense ? { dense: obs.dense } : {}),
      // Only where there is something to choose: a deployment without sandboxes, or without the tier, has no switch.
      canChooseTier: this.o.hosted && allowed && (caller.admin || caller.platform),
      canEditClass: this.o.hosted && this.classNames.length > 0 && caller.platform,
      ...(settings.sandbox?.updatedAt ? { updatedAt: settings.sandbox.updatedAt } : {}),
    };
  }

  /** Changes the organisation's choice. The caller was checked to be its administrator (or a platform one) by the route. */
  async update(
    orgId: OrgId,
    patch: { tier?: SandboxTier | undefined; sandboxClass?: string | null | undefined },
    by: { actor: ActorRef; platform: boolean },
  ): Promise<void> {
    if (!this.o.hosted)
      throw new SandboxChoiceError('This deployment does not make sandboxes for hosted runs');
    if (patch.tier === 'dense' && !denseAllowedFor(orgId, this.o.dense))
      throw new SandboxChoiceError(
        'The dense sandbox tier is not offered to this organisation on this deployment',
      );
    if (patch.sandboxClass !== undefined) {
      if (!by.platform)
        throw new SandboxChoiceError('Only a platform administrator can change the sandbox class');
      if (patch.sandboxClass !== null && !this.o.classes?.[patch.sandboxClass])
        throw new SandboxChoiceError(
          `There is no sandbox class "${patch.sandboxClass}" (${this.classNames.join(', ') || 'none are defined'})`,
        );
    }
    const store = this.o.store.forOrg(orgId);
    const held = await store.settings();
    const before = held.sandbox ?? { tier: 'run' as SandboxTier };
    const next = {
      tier: patch.tier ?? before.tier,
      ...(patch.sandboxClass === null
        ? {}
        : (patch.sandboxClass ?? before.sandboxClass)
          ? { sandboxClass: (patch.sandboxClass ?? before.sandboxClass)! }
          : {}),
      updatedAt: (this.o.now?.() ?? new Date()).toISOString(),
      updatedBy: by.actor.id,
    };
    await store.putSettings({ ...held, sandbox: next });
    await this.o.record(
      orgId,
      'sandbox.settings.updated',
      by.actor,
      { type: 'organization', id: orgId },
      {
        tier: next.tier,
        sandboxClass: next.sandboxClass ?? null,
        before: { tier: before.tier, sandboxClass: before.sandboxClass ?? null },
      },
    );
  }
}
