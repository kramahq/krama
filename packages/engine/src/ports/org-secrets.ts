import type { OrgId } from '@kramahq/contract';

// ---- The organisation's secret store (ADR-0036, ADR-0035) ---------------------------
//
// Hosted agents use only credentials the organisation gave. Each organisation names its secrets and sets their values;
// a value is write-only: nothing here, and nothing built on it, hands one back except the broker that gives it to a
// hosted runner. The record below is everything about a secret except its value.

/** What a secret is, for the people who manage it. `apiKey` and `cloudCredential` are the modes of a backend's `auth`. */
export type OrgSecretKind = 'apiKey' | 'cloudCredential' | 'other';
export const ORG_SECRET_KINDS: readonly OrgSecretKind[] = ['apiKey', 'cloudCredential', 'other'];

/** Where a secret's value is kept: sealed in Krama's database, or in the external secret manager the organisation set. */
export type OrgSecretLocation = 'internal' | 'vault';

export interface OrgSecretRecord {
  orgId: OrgId;
  /** What a pack's `secrets` binding names (the reference). Case is kept for display. */
  name: string;
  /** What the name is looked up by: upper case, anything but a letter or digit as `_`, like the environment's names. */
  key: string;
  kind: OrgSecretKind;
  description: string;
  /** The backend (provider) this credential is for, when chosen from the list. Informational. */
  provider?: string;
  /** The environment variable the agent gets it as, when chosen from a backend's modes. Informational. */
  env?: string;
  location: OrgSecretLocation;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
  /** The last time the control plane handed the value to a hosted runner. */
  lastUsedAt?: string;
  /** Who it was last handed to: the run it was for (never a value). */
  lastUsedRunId?: string;
}

/** A secret's lookup key: the same normalisation the server's environment uses for references. */
export const orgSecretKey = (name: string): string => name.toUpperCase().replace(/[^A-Z0-9]/g, '_');

/** The longest a value may be (a service-account JSON is a few kilobytes). */
export const ORG_SECRET_MAX_VALUE = 16 * 1024;

/** How an organisation's secrets are kept. `internal` unless an administrator chose an external manager. */
export interface OrgSecretSettings {
  backend: 'internal' | 'vault';
  /** Where the manager is. Present when `backend` is `vault`. Nothing here is secret (the token is sealed apart). */
  vault?: {
    /** `https://vault.example.com:8200` */
    address: string;
    /** The KV v2 mount, `secret` by default. */
    mount: string;
    /** Under the mount, where Krama keeps this organisation's secrets, `krama/<org>` by default. */
    pathPrefix: string;
    /** Vault Enterprise namespace. */
    namespace?: string;
  };
  updatedAt?: string;
  updatedBy?: string;
}

export const DEFAULT_ORG_SECRET_SETTINGS: OrgSecretSettings = { backend: 'internal' };

/** A secret that is already there. */
export class OrgSecretExists extends Error {
  constructor(name: string) {
    super(`A secret named ${name} already exists`);
    this.name = 'OrgSecretExists';
  }
}

/**
 * One organisation's secrets, as the database keeps them. `value` is only the sealed value of an `internal` secret; a
 * secret in an external manager has its record here and its value there.
 */
export interface OrgSecretRepo {
  list(): Promise<OrgSecretRecord[]>;
  get(name: string): Promise<OrgSecretRecord | undefined>;
  /** Throws `OrgSecretExists` when the name (by its key) is taken. `value` is stored sealed when the location is internal. */
  create(record: OrgSecretRecord, value?: string): Promise<OrgSecretRecord>;
  /** Changes what is given and seals `value` when it is. `undefined` when there is no such secret. */
  update(
    name: string,
    patch: Partial<Pick<OrgSecretRecord, 'kind' | 'description' | 'location'>> & {
      by: string;
      at: string;
      value?: string;
    },
  ): Promise<OrgSecretRecord | undefined>;
  delete(name: string): Promise<boolean>;
  /** The record and, for an internal secret, its opened value. The only place a value leaves the store. */
  open(name: string): Promise<{ record: OrgSecretRecord; value?: string } | undefined>;
  /** Marks use, without touching anything else. */
  markUsed(name: string, at: string, runId?: string): Promise<void>;
  settings(): Promise<OrgSecretSettings>;
  /** The sealed token of the external manager is kept with the settings; `token` undefined leaves it as it was. */
  putSettings(settings: OrgSecretSettings, token?: string | null): Promise<void>;
  /** The external manager's token, opened. Only for the adapter that talks to it. */
  openToken(): Promise<string | undefined>;
}

export interface OrgSecretsStorage {
  forOrg(orgId: OrgId): OrgSecretRepo;
}

/**
 * An external secret manager, one per organisation setting. The adapter keeps values under a path the service chooses
 * (organisation and key), never listing, and never returning anything but a value to the one asking for it.
 */
export interface ExternalSecretBackend {
  readonly kind: 'vault';
  /** A short, safe description for administrators: where it points. Never a credential. */
  describe(): string;
  read(path: string): Promise<string | undefined>;
  write(path: string, value: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Whether something is there, without reading the value out of the adapter's own call result when it can be avoided. */
  exists(path: string): Promise<boolean>;
}
