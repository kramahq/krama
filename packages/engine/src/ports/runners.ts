import type { OrgId, OrgRole, PackSandboxSetting } from '@kramahq/contract';

// ---- Runner identity (ADR-0038, ADR-0035) -----------------------------------------
//
// A runner is a principal of one organisation, owned by the person who attached it (or by the administrator who made the
// enrolment token). It has one public key; the server never holds the private half. Its records, enrolment tokens and the
// organisation's attach settings live here; what the authorization server keeps for itself (codes, grants, signing keys)
// is `OAuthStorage` and `SigningKeyStorage` below.

/** Where a runner runs. `client` is a person's machine; `hosted` a sandbox the control plane started. */
export type RunnerRecordKind = 'client' | 'hosted';

/**
 * `pending`: a person approved the attach and the runner has not registered its key yet (a few minutes at most).
 * `active`: it may authenticate. `revoked`: it may not, ever; the record stays as history.
 */
export type RunnerRecordStatus = 'pending' | 'active' | 'revoked';

/** How the runner came to exist. */
export type RunnerAttachMethod = 'browser' | 'device' | 'enrolment';

/** The runner's public key. The private half never leaves the runner. */
export interface RunnerKey {
  /** RFC 7638 SHA-256 thumbprint, base64url: the key's identity. */
  thumbprint: string;
  /** The public JWK as registered. */
  jwk: Record<string, unknown>;
  alg: 'EdDSA' | 'ES256';
  /** ISO time the key was registered. */
  addedAt: string;
}

export interface RunnerRecord {
  /** `rnr_` and a ULID. It is the OAuth `client_id` of the runner. */
  id: string;
  orgId: OrgId;
  /** What the person (or the enrolment) called the machine. Shown in lists; never trusted for a decision. */
  name: string;
  kind: RunnerRecordKind;
  status: RunnerRecordStatus;
  attachedVia: RunnerAttachMethod;
  /** The person who attached it (a `usr_` id), or who made the enrolment token. The runner acts for no one else. */
  ownerId: string;
  ownerName?: string;
  /** Other people of the organisation may start agents on it (placement). Absent: only the owner's runs. */
  shared?: boolean;
  /** Reported by the runner, for the Runners list: `windows`, `macos` or `linux`. */
  os?: string;
  version?: string;
  /** The OAuth grant a pending runner waits to register under. */
  grantId?: string;
  /** Absent while pending. */
  key?: RunnerKey;
  createdAt: string;
  /** When a pending attach lapses (ISO). */
  pendingUntil?: string;
  attachedAt?: string;
  keyRotatedAt?: string;
  /** The last time an access token was issued to it. */
  lastTokenAt?: string;
  /** The last time the hub heard from it, written when its link goes quiet (so it outlives the hub's memory). */
  lastSeenAt?: string;
  revokedAt?: string;
  revokedBy?: string;
}

/** An organisation's runner settings. Everything is off, or at its safest, until an administrator changes it. */
export interface RunnerSettings {
  /** Whether one-time enrolment tokens (unattended machines, fleets) may be made and used. Off by default. */
  enrolmentEnabled: boolean;
  /** The lowest role that may approve attaching a machine. Default `operator`. */
  attachRole: OrgRole;
  /** How the organisation's runners update (M13.3i): by themselves, with an administrator's approval, or not at all. */
  updatePolicy: 'auto' | 'approve' | 'pinned';
  /** With `pinned`: the version they are kept on. */
  pinnedVersion?: string;
  /** With `approve`: the newest version an administrator approved. */
  approvedVersion?: string;
  /** The release channel of the organisation's runners. */
  channel: 'stable' | 'beta';
  /**
   * How the organisation's hosted runs get their sandboxes (M13.6c). Absent: a sandbox per run, the deployment's default class.
   * `dense` takes effect only where the platform offers the tier.
   */
  sandbox?: {
    tier: 'run' | 'dense';
    sandboxClass?: string;
    updatedAt?: string;
    updatedBy?: string;
  };
  /**
   * The sandbox setting of each pack an administrator chose one for, by pack id. `source` is where the pack came from
   * when the choice was made: a different pack that takes the same id later does not inherit it. A pack that is not
   * here is on `auto`.
   */
  packSandbox?: Record<
    string,
    { setting: PackSandboxSetting; source: string; updatedAt: string; updatedBy: string }
  >;
  updatedAt?: string;
  updatedBy?: string;
}

export const DEFAULT_RUNNER_SETTINGS: RunnerSettings = {
  enrolmentEnabled: false,
  attachRole: 'operator',
  updatePolicy: 'auto',
  channel: 'stable',
};

/**
 * The deployment's rollout of runner versions (M13.3i): one for the whole server, set by a platform administrator. `minimum`:
 * below it a runner may connect only to update. `recommended`: per channel, where runners are steered. `percentage`: how many
 * of them may take it now. `stopped`: nobody is moved until it is lifted (the minimum still applies).
 */
export interface RolloutConfig {
  minimum?: string;
  recommended: { stable?: string; beta?: string };
  percentage: number;
  stopped: boolean;
  updatedAt?: string;
  updatedBy?: string;
}

export const DEFAULT_ROLLOUT_CONFIG: RolloutConfig = {
  recommended: {},
  percentage: 100,
  stopped: false,
};

/** Where the rollout is kept. One document for the deployment. */
export interface RolloutStore {
  get(): Promise<RolloutConfig>;
  put(config: RolloutConfig): Promise<void>;
}

/** A one-time initial access token for dynamic registration. Only its digest is kept. */
export interface EnrolmentToken {
  /** `ret_` and a ULID: names the token in lists and the audit trail, never usable as the token. */
  id: string;
  orgId: OrgId;
  /** SHA-256 of the token, hex. */
  digest: string;
  /** The administrator who made it; the runner it enrols is owned by them. */
  createdBy: string;
  createdByName?: string;
  /** A note for administrators ("build farm, row 3"). Becomes the runner's name when the runner gives none. */
  label?: string;
  /** What the runner it enrols will be. The API makes `client` ones; the sandbox provisioner (M13.4) makes `hosted` ones. */
  kind: RunnerRecordKind;
  createdAt: string;
  expiresAt: string;
  usedAt?: string;
  /** The runner it enrolled. */
  runnerId?: string;
  /** Revoked by an administrator before it was used: it can never be spent. */
  revokedAt?: string;
  revokedBy?: string;
}

/** One organisation's runners, enrolment tokens and settings. Another organisation's are neither seen nor changed. */
export interface OrgRunnerStore {
  list(): Promise<RunnerRecord[]>;
  get(id: string): Promise<RunnerRecord | undefined>;
  /** Creates or replaces. Throws when the id belongs to another organisation. */
  put(record: RunnerRecord): Promise<void>;
  /**
   * Turns the pending runner `id` waiting under `grantId` into an active one, once: the first caller gets the new record,
   * any other (a replay, a race) gets `undefined`. `patch` is applied in the same step.
   */
  activate(
    id: string,
    grantId: string,
    patch: Pick<RunnerRecord, 'key' | 'name' | 'attachedAt'> & Partial<RunnerRecord>,
  ): Promise<RunnerRecord | undefined>;
  /** Changes the key of an active runner. `undefined` when it is not active. */
  replaceKey(id: string, key: RunnerKey, at: string): Promise<RunnerRecord | undefined>;
  /** Ends a runner for good. `undefined` when there is no such runner; the record unchanged when already revoked. */
  revoke(id: string, by: string, at: string): Promise<RunnerRecord | undefined>;
  touchToken(id: string, at: string): Promise<void>;
  /** Records when the hub last heard from it. An earlier time than the one held changes nothing. */
  markSeen(id: string, at: string): Promise<void>;
  /** Renames a runner that is not revoked. `undefined` when there is none, or it is revoked. */
  rename(id: string, name: string): Promise<RunnerRecord | undefined>;
  settings(): Promise<RunnerSettings>;
  putSettings(settings: RunnerSettings): Promise<void>;
  putEnrolment(token: EnrolmentToken): Promise<void>;
  listEnrolments(): Promise<EnrolmentToken[]>;
  /**
   * Revokes an enrolment token that was not used, so it can never be spent. `undefined` when the organisation has no such
   * token; the token unchanged when it was already used or revoked.
   */
  revokeEnrolment(id: string, by: string, at: string): Promise<EnrolmentToken | undefined>;
}

/**
 * The runners of every organisation. The authorization server finds a runner by id (the `client_id` of a request, before
 * any organisation is known) and an enrolment token by digest; everything else goes through one organisation.
 */
export interface RunnerStore {
  forOrg(orgId: OrgId): OrgRunnerStore;
  byId(id: string): Promise<RunnerRecord | undefined>;
  /** The pending runner waiting under this grant. */
  pendingByGrant(grantId: string): Promise<RunnerRecord | undefined>;
  /**
   * Spends the unused, unexpired, unrevoked token with this digest: the first caller gets it (marked used), anyone after gets
   * `undefined`. Nothing else is read or changed.
   */
  spendEnrolment(
    digest: string,
    now: string,
    runnerId: string,
  ): Promise<EnrolmentToken | undefined>;
}

// ---- The authorization server's own storage -----------------------------------------

/** What `oidc-provider` keeps as one artifact (a code, a grant, an interaction, a session...). */
export interface OAuthArtifact {
  model: string;
  id: string;
  /** The model's payload as the library gave it. Storage keeps it encrypted. */
  payload: Record<string, unknown>;
  grantId?: string;
  uid?: string;
  userCode?: string;
  /** Epoch milliseconds; absent: until destroyed. */
  expiresAt?: number;
}

/** Where the authorization server keeps its artifacts. Shared by every replica; sealed at rest. */
export interface OAuthStorage {
  upsert(artifact: OAuthArtifact): Promise<void>;
  find(model: string, id: string, now: number): Promise<OAuthArtifact | undefined>;
  findByUid(model: string, uid: string, now: number): Promise<OAuthArtifact | undefined>;
  findByUserCode(model: string, userCode: string, now: number): Promise<OAuthArtifact | undefined>;
  /** Marks consumed (`payload.consumed`). */
  consume(model: string, id: string, at: number): Promise<void>;
  destroy(model: string, id: string): Promise<void>;
  /** Removes every artifact of a grant (its codes and tokens). */
  revokeByGrantId(grantId: string): Promise<void>;
  /**
   * Remembers `key` for `ttlMs` and says whether it was new: the first caller gets `true`, anyone after it (a replayed
   * DPoP proof or assertion) `false`. Atomic across replicas.
   */
  claimOnce(key: string, now: number, ttlMs: number): Promise<boolean>;
  /** Removes what has expired; how many went. */
  sweep(now: number): Promise<number>;
}

/** A signing key of the authorization server. The private half is kept encrypted by the identity key. */
export interface StoredSigningKey {
  kid: string;
  alg: 'ES256';
  /** Private JWK, with `kid`, `alg` and `use`. */
  privateJwk: Record<string, unknown>;
  /** Epoch milliseconds. */
  createdAt: number;
  /** When the key stops being published for verification (epoch ms); absent while it is the current one. */
  retireAt?: number;
}

export interface SigningKeyStorage {
  list(): Promise<StoredSigningKey[]>;
  add(key: StoredSigningKey): Promise<void>;
  /** Marks a key retiring. */
  retire(kid: string, retireAt: number): Promise<void>;
  remove(kid: string): Promise<void>;
}
