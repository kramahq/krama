import { highestRole, type ActorRef, type OrgId, type Principal } from '@kramahq/contract';
import {
  ORG_SECRET_KINDS,
  ORG_SECRET_MAX_VALUE,
  OrgSecretExists,
  orgSecretKey,
  rolesIn,
  type ExternalSecretBackend,
  type OrgSecretKind,
  type OrgSecretRecord,
  type OrgSecretSettings,
  type OrgSecretsStorage,
} from '@kramahq/engine';
import { SecretBackendError, defaultVaultPrefix, type VaultSetting } from './vault.js';

/** An action on the organisation's secrets that is refused, with the problem the API answers. */
export class OrgSecretError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict' | 'validation_failed' | 'backend_unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'OrgSecretError';
  }
}

/** Records what the server did on an organisation's control chain. Never a value. */
export type SecretAudit = (
  orgId: OrgId,
  kind: string,
  actor: ActorRef,
  subject: { type: string; id: string },
  detail: Record<string, unknown>,
) => Promise<void>;

export interface OrgSecretServiceOptions {
  store: OrgSecretsStorage;
  audit: SecretAudit;
  /** Opens a connection to an organisation's external manager. Absent: external managers are not available. */
  external?: (setting: VaultSetting & { token: string }) => ExternalSecretBackend;
  /**
   * Whether a manager's address is on the operator's private-network allow-list (by name or literal address), so the
   * settings change says so on the control chain. Absent: no allow-list.
   */
  privateNetwork?: (address: string) => boolean;
  /** Told each value as it is set, so the server masks it in what it records from then on. */
  mask?: (value: string, ref: string) => void;
  now?: () => Date;
}

const NAME = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const ENV = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** What an API user may be told about a secret: everything but the value. */
export type SecretView = Omit<OrgSecretRecord, 'orgId' | 'key'>;
export const viewOf = (r: OrgSecretRecord): SecretView => {
  const { orgId: _o, key: _k, ...rest } = r;
  void [_o, _k];
  return rest;
};

/** The settings as an administrator sees them: where, never the token. */
export interface SecretSettingsView {
  backend: 'internal' | 'vault';
  vault?: VaultSetting & { tokenSet: boolean };
  updatedAt?: string;
  updatedBy?: string;
}

export interface SecretInput {
  name: string;
  kind: OrgSecretKind;
  description?: string | undefined;
  provider?: string | undefined;
  env?: string | undefined;
  value: string;
}

/**
 * The organisation's secrets (ADR-0036): who may name and set them, where the values are kept (sealed in the database,
 * or in the external manager the organisation chose), and the one reading path, `resolve`, that the broker uses to hand
 * a value to a hosted runner. Values are write-only: nothing the API returns carries one. Every change and every use is
 * on the organisation's control chain, by name and never by value.
 */
export class OrgSecretService {
  private readonly now: () => Date;

  constructor(private readonly o: OrgSecretServiceOptions) {
    this.now = o.now ?? (() => new Date());
  }

  private iso = () => this.now().toISOString();

  // ---- The secrets ------------------------------------------------------------------

  list(orgId: OrgId): Promise<OrgSecretRecord[]> {
    return this.o.store.forOrg(orgId).list();
  }

  async get(orgId: OrgId, name: string): Promise<OrgSecretRecord> {
    const r = await this.o.store.forOrg(orgId).get(this.name(name));
    if (!r) throw new OrgSecretError('not_found', `There is no secret named ${name}`);
    return r;
  }

  async create(orgId: OrgId, by: Principal, input: SecretInput): Promise<OrgSecretRecord> {
    const name = this.name(input.name);
    const value = this.value(input.kind, input.value);
    this.kind(input.kind);
    const env = this.env(input.env);
    const repo = this.o.store.forOrg(orgId);
    const settings = await repo.settings();
    const location = settings.backend;
    const now = this.iso();
    const base: OrgSecretRecord = {
      orgId,
      name,
      key: orgSecretKey(name),
      kind: input.kind,
      description: (input.description ?? '').trim().slice(0, 500),
      ...(input.provider ? { provider: input.provider.slice(0, 100) } : {}),
      ...(env ? { env } : {}),
      location,
      createdBy: by.id,
      createdAt: now,
      updatedBy: by.id,
      updatedAt: now,
    };
    if (await repo.get(name))
      throw new OrgSecretError('conflict', `A secret named ${name} already exists`);
    if (location === 'vault') await (await this.backend(orgId)).write(base.key, value);
    try {
      const made = await repo.create(base, location === 'internal' ? value : undefined);
      this.o.mask?.(value, name);
      await this.o.audit(orgId, 'secret.created', this.actor(by, orgId), subject(made), {
        kind: made.kind,
        location,
      });
      return made;
    } catch (e) {
      if (location === 'vault') await this.forget(orgId, base.key);
      if (e instanceof OrgSecretExists) throw new OrgSecretError('conflict', e.message);
      throw e;
    }
  }

  async update(
    orgId: OrgId,
    name: string,
    by: Principal,
    patch: {
      value?: string | undefined;
      description?: string | undefined;
      kind?: OrgSecretKind | undefined;
    },
  ): Promise<OrgSecretRecord> {
    const repo = this.o.store.forOrg(orgId);
    const held = await this.get(orgId, name);
    if (patch.kind) this.kind(patch.kind);
    const kind = patch.kind ?? held.kind;
    const settings = await repo.settings();
    // A new value goes where the organisation keeps secrets now; the one it replaces is dropped from the other place.
    const location = patch.value !== undefined ? settings.backend : held.location;
    const value = patch.value !== undefined ? this.value(kind, patch.value) : undefined;
    if (value !== undefined && location === 'vault')
      await (await this.backend(orgId)).write(held.key, value);
    const next = await repo.update(held.name, {
      by: by.id,
      at: this.iso(),
      ...(patch.kind ? { kind: patch.kind } : {}),
      ...(patch.description !== undefined
        ? { description: patch.description.trim().slice(0, 500) }
        : {}),
      ...(value !== undefined ? { value, location } : {}),
    });
    if (!next) throw new OrgSecretError('not_found', `There is no secret named ${name}`);
    if (value !== undefined) {
      this.o.mask?.(value, held.name);
      if (held.location === 'vault' && location === 'internal') await this.forget(orgId, held.key);
    }
    await this.o.audit(orgId, 'secret.updated', this.actor(by, orgId), subject(next), {
      valueReplaced: value !== undefined,
      ...(patch.kind ? { kind: patch.kind } : {}),
      ...(patch.description !== undefined ? { description: true } : {}),
      location: next.location,
    });
    return next;
  }

  async remove(orgId: OrgId, name: string, by: Principal): Promise<void> {
    const held = await this.get(orgId, name);
    if (held.location === 'vault') await (await this.backend(orgId)).remove(held.key).catch(wrap);
    await this.o.store.forOrg(orgId).delete(held.name);
    await this.o.audit(orgId, 'secret.deleted', this.actor(by, orgId), subject(held), {
      location: held.location,
    });
  }

  /**
   * Whether the secret has a value where it is kept. It says nothing of whether the value works (that only the provider
   * can tell), and shows nothing of it.
   */
  async test(
    orgId: OrgId,
    name: string,
    by: Principal,
  ): Promise<{ present: boolean; location: OrgSecretRecord['location'] }> {
    const held = await this.get(orgId, name);
    let present: boolean;
    if (held.location === 'vault')
      present = await (await this.backend(orgId)).exists(held.key).catch(wrap);
    else present = (await this.o.store.forOrg(orgId).open(held.name))?.value !== undefined;
    await this.o.audit(orgId, 'secret.tested', this.actor(by, orgId), subject(held), { present });
    return { present, location: held.location };
  }

  // ---- Reading, for the broker -------------------------------------------------------

  /**
   * A secret's value for a hosted runner, or `undefined` when the organisation has none by that name. The only reading
   * path: the broker calls it. A value that cannot be opened (a key changed, a row copied) is treated as missing and
   * reported, never returned.
   */
  async resolve(orgId: OrgId, ref: string): Promise<string | undefined> {
    const repo = this.o.store.forOrg(orgId);
    if (!NAME.test(ref)) return undefined;
    const opened = await repo.open(ref);
    if (!opened) return undefined;
    if (opened.record.location === 'vault')
      return (await this.backend(orgId)).read(opened.record.key);
    return opened.value;
  }

  /**
   * For the server's own in-process agents of the built-in organisation, after the environment: a value of its store, or
   * nothing. A store that cannot be read (the database not yet open, a manager down) is "none", so a local install that
   * never set a secret is never held up by it.
   */
  async resolveLocal(orgId: OrgId, ref: string): Promise<string | undefined> {
    try {
      return await this.resolve(orgId, ref);
    } catch {
      return undefined;
    }
  }

  /** Marks the secrets the broker handed over (last used) and puts the use on the control chain. Never a value. */
  async used(
    orgId: OrgId,
    refs: readonly string[],
    use: { runId: string; agentInstanceId: string; runnerId: string },
  ): Promise<void> {
    const repo = this.o.store.forOrg(orgId);
    const at = this.iso();
    for (const ref of refs) {
      const held = await repo.get(ref);
      if (!held) continue;
      await repo.markUsed(held.name, at, use.runId);
      await this.o.audit(
        orgId,
        'secret.used',
        { type: 'system', id: 'secret-broker' },
        subject(held),
        { runId: use.runId, agentInstanceId: use.agentInstanceId, runnerId: use.runnerId },
      );
    }
  }

  // ---- Where the values are kept -----------------------------------------------------

  async settings(orgId: OrgId): Promise<SecretSettingsView> {
    const repo = this.o.store.forOrg(orgId);
    const s = await repo.settings();
    return {
      backend: s.backend,
      ...(s.vault
        ? { vault: { ...s.vault, tokenSet: (await repo.openToken()) !== undefined } }
        : {}),
      ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
      ...(s.updatedBy ? { updatedBy: s.updatedBy } : {}),
    };
  }

  /** Where new values go, and the manager's address, mount, path and token (write-only, like the secrets). */
  async updateSettings(
    orgId: OrgId,
    by: Principal,
    patch: {
      backend: 'internal' | 'vault';
      vault?:
        { address: string; mount?: string; pathPrefix?: string; namespace?: string } | undefined;
      token?: string | undefined;
    },
  ): Promise<SecretSettingsView> {
    const repo = this.o.store.forOrg(orgId);
    const held = await repo.settings();
    let vault = held.vault;
    if (patch.vault) {
      const address = this.address(patch.vault.address);
      vault = {
        address,
        mount: (patch.vault.mount ?? 'secret').replace(/^\/+|\/+$/g, '') || 'secret',
        pathPrefix:
          (patch.vault.pathPrefix ?? '').replace(/^\/+|\/+$/g, '') || defaultVaultPrefix(orgId),
        ...(patch.vault.namespace ? { namespace: patch.vault.namespace.trim() } : {}),
      };
    }
    const token = patch.token?.trim();
    if (patch.backend === 'vault') {
      if (!this.o.external)
        throw new OrgSecretError(
          'validation_failed',
          'This server cannot use an external secret manager',
        );
      if (!vault) throw new OrgSecretError('validation_failed', 'Say where Vault is (its address)');
      if (!token && (await repo.openToken()) === undefined)
        throw new OrgSecretError('validation_failed', 'Give a Vault token');
    }
    const next: OrgSecretSettings = {
      backend: patch.backend,
      ...(vault ? { vault } : {}),
      updatedAt: this.iso(),
      updatedBy: by.id,
    };
    await repo.putSettings(next, token || undefined);
    await this.o.audit(
      orgId,
      'secret.settings.updated',
      this.actor(by, orgId),
      { type: 'organization', id: orgId },
      {
        backend: next.backend,
        ...(vault
          ? { address: vault.address, mount: vault.mount, pathPrefix: vault.pathPrefix }
          : {}),
        ...(vault && this.o.privateNetwork?.(vault.address) ? { privateNetwork: true } : {}),
        tokenReplaced: !!token,
      },
    );
    return this.settings(orgId);
  }

  // ---- helpers ------------------------------------------------------------------------

  private async backend(orgId: OrgId): Promise<ExternalSecretBackend> {
    const repo = this.o.store.forOrg(orgId);
    const s = await repo.settings();
    const token = await repo.openToken();
    if (!this.o.external || !s.vault || !token)
      throw new OrgSecretError(
        'backend_unavailable',
        'The organisation keeps this secret in an external manager that is not set up',
      );
    const b = this.o.external({ ...s.vault, token });
    return {
      kind: b.kind,
      describe: () => b.describe(),
      read: (p) => b.read(p).catch(wrap),
      write: (p, v) => b.write(p, v).catch(wrap),
      remove: (p) => b.remove(p).catch(wrap),
      exists: (p) => b.exists(p).catch(wrap),
    };
  }

  /** Drops a value written to the manager when the record that goes with it could not be. Best effort. */
  private async forget(orgId: OrgId, key: string): Promise<void> {
    try {
      await (await this.backend(orgId)).remove(key);
    } catch {
      /* the original failure is the one to report */
    }
  }

  private name(raw: string): string {
    const n = raw.trim();
    if (!NAME.test(n))
      throw new OrgSecretError(
        'validation_failed',
        'A name starts with a letter and has letters, digits, dots, dashes or underscores (up to 64)',
      );
    return n;
  }

  private kind(k: string): void {
    if (!ORG_SECRET_KINDS.includes(k as OrgSecretKind))
      throw new OrgSecretError(
        'validation_failed',
        `The kind is one of ${ORG_SECRET_KINDS.join(', ')}`,
      );
  }

  private env(e: string | undefined): string | undefined {
    if (!e) return undefined;
    if (!ENV.test(e)) throw new OrgSecretError('validation_failed', 'Not a valid variable name');
    return e;
  }

  private value(kind: OrgSecretKind, raw: string): string {
    const v = kind === 'apiKey' ? raw.trim() : raw;
    if (!v) throw new OrgSecretError('validation_failed', 'The value is empty');
    if (v.length > ORG_SECRET_MAX_VALUE)
      throw new OrgSecretError('validation_failed', 'The value is too long');
    return v;
  }

  private address(raw: string): string {
    let u: URL;
    try {
      u = new URL(raw.trim());
    } catch {
      throw new OrgSecretError('validation_failed', 'The Vault address is not a valid URL');
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback))
      throw new OrgSecretError('validation_failed', 'The Vault address must be https');
    if (u.username || u.password)
      throw new OrgSecretError('validation_failed', 'Leave credentials out of the address');
    return u.origin + u.pathname.replace(/\/+$/, '');
  }

  private actor(p: Principal, orgId: OrgId): ActorRef {
    const role = highestRole(rolesIn(p, orgId));
    return { type: 'user', id: p.id, name: p.name, ...(role ? { role } : {}) };
  }
}

const subject = (r: OrgSecretRecord) => ({ type: 'secret', id: r.name });

/** A manager failure as the service's own, so the API can say it plainly. */
function wrap(e: unknown): never {
  if (e instanceof SecretBackendError) throw new OrgSecretError('backend_unavailable', e.message);
  throw e;
}
