import { CONFINEMENT_VAR, confinementEnabled } from '@kramahq/agent-runtime';
import type { ActorRef, OrgId, Pack, PackSandbox, PackSandboxSetting } from '@kramahq/contract';
import {
  SANDBOX_PLACES,
  resolveSandbox,
  type RunnerSettings,
  type SandboxPlace,
} from '@kramahq/engine';

/** Where the choices live: the organisation's settings document, under row-level security with the rest of its data. */
export interface PackSandboxStore {
  forOrg(orgId: OrgId): {
    settings(): Promise<RunnerSettings>;
    putSettings(s: RunnerSettings): Promise<void>;
  };
}

export interface PackSandboxOptions {
  store: PackSandboxStore;
  /** Records what an administrator changed on the organisation's control chain. */
  record: (
    orgId: OrgId,
    kind: string,
    actor: ActorRef,
    subject: { type: string; id: string },
    detail: Record<string, unknown>,
  ) => Promise<void>;
  /** The server's environment, for the operator's switch. Default: this process's. */
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

/**
 * Whether the agents of each pack are sandboxed, as the organisation's administrators chose. It is Krama's record about
 * a pack, kept apart from the pack: nothing in a pack's files is read for it, and updating or rolling back the pack
 * does not touch it. A choice is tied to where the pack came from, so another pack that takes the same id later (an
 * install after an uninstall, another `--pack` folder with the same name) starts on `auto`.
 */
export class PackSandboxService {
  constructor(private readonly o: PackSandboxOptions) {}

  async settingFor(orgId: OrgId, pack: Pick<Pack, 'id' | 'source'>): Promise<PackSandboxSetting> {
    return (await this.entry(orgId, pack))?.setting ?? 'auto';
  }

  private async entry(orgId: OrgId, pack: Pick<Pack, 'id' | 'source'>) {
    const held = (await this.o.store.forOrg(orgId).settings()).packSandbox?.[pack.id];
    return held && held.source === pack.source.url ? held : undefined;
  }

  async view(orgId: OrgId, pack: Pack, caller: { admin: boolean }): Promise<PackSandbox> {
    const held = await this.entry(orgId, pack);
    const setting = held?.setting ?? 'auto';
    return {
      packId: pack.id,
      setting,
      canChange: caller.admin,
      resolves: SANDBOX_PLACES.map((where) => this.resolved(setting, where)),
      ...(held ? { updatedAt: held.updatedAt, updatedBy: held.updatedBy } : {}),
    };
  }

  private resolved(
    setting: PackSandboxSetting,
    where: SandboxPlace,
  ): PackSandbox['resolves'][number] {
    if (where === 'this_server' && !confinementEnabled(this.o.env ?? process.env))
      return { where, sandboxed: false, reason: `${CONFINEMENT_VAR}=off is set on this server.` };
    const r = resolveSandbox(setting, where);
    if (where === 'remote_runner' && !r.enabled)
      return {
        where,
        sandboxed: true,
        reason:
          'Sandboxed all the same, unless the owner of that computer allows otherwise (allowUnsandboxed: true in its runner.yaml).',
      };
    return { where, sandboxed: r.enabled, reason: r.reason };
  }

  /** Changes the choice for a pack. The route has already checked that the caller is an administrator. */
  async set(
    orgId: OrgId,
    pack: Pick<Pack, 'id' | 'source'>,
    setting: PackSandboxSetting,
    actor: ActorRef,
  ): Promise<void> {
    const before = await this.settingFor(orgId, pack);
    const store = this.o.store.forOrg(orgId);
    const held = await store.settings();
    const next = { ...held.packSandbox };
    if (setting === 'auto') delete next[pack.id];
    else
      next[pack.id] = {
        setting,
        source: pack.source.url,
        updatedAt: (this.o.now?.() ?? new Date()).toISOString(),
        updatedBy: actor.id,
      };
    // Recorded first: a change that cannot be written to the audit chain is not made.
    await this.o.record(
      orgId,
      'pack.sandbox.updated',
      actor,
      { type: 'pack', id: pack.id },
      { setting, before, source: pack.source.url },
    );
    await store.putSettings({ ...held, packSandbox: next });
  }

  /** A pack that is uninstalled takes its choice with it. */
  async forget(orgId: OrgId, packId: string): Promise<void> {
    const store = this.o.store.forOrg(orgId);
    const held = await store.settings();
    if (!held.packSandbox?.[packId]) return;
    const next = { ...held.packSandbox };
    delete next[packId];
    await store.putSettings({ ...held, packSandbox: next });
  }
}
