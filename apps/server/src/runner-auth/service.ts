import { createHash, randomBytes } from 'node:crypto';
import {
  highestRole,
  roleRank,
  type ActorRef,
  type OrgId,
  type OrgRole,
  type Principal,
  type RunnerSummary,
  type RunnerUpdateState,
} from '@kramahq/contract';
import {
  DEFAULT_RUNNER_SETTINGS,
  DomainError,
  rolesIn,
  type EnrolmentToken,
  type IdGenerator,
  type RunnerAttachMethod,
  type RunnerKey,
  type RunnerRecord,
  type RunnerRecordKind,
  type RunnerSettings,
  type RunnerStore,
} from '@kramahq/engine';
import {
  compareVersions,
  isReleaseVersion,
  parseVersion,
  type RegistrationRequest,
} from '@kramahq/runner-protocol';

/** How long a person has, after approving, for the runner to register its key. */
export const PENDING_TTL_MS = 10 * 60_000;
/** How long an enrolment token is good for. */
export const ENROLMENT_TTL_MS = 60 * 60_000;
/** The lowest roles an organisation may set for approving an attach. A viewer or requester never may. */
export const ATTACH_ROLES: readonly OrgRole[] = ['author', 'operator', 'admin'];

/** Records what the server did on an organisation's control chain. Never carries a secret. */
export type RunnerAudit = (
  orgId: OrgId,
  kind: string,
  actor: ActorRef,
  subject: { type: string; id: string },
  detail: Record<string, unknown>,
) => Promise<void>;

/** A runner action that is refused, with the HTTP status the API answers. */
export class RunnerError extends Error {
  constructor(
    readonly code:
      | 'forbidden'
      | 'not_found'
      | 'enrolment_disabled'
      | 'invalid_token'
      | 'conflict'
      | 'validation_failed',
    message: string,
  ) {
    super(message);
    this.name = 'RunnerError';
  }
}

/** The latest of some ISO times, skipping the ones not known. */
const latest = (...times: (string | undefined)[]): string | undefined =>
  times.reduce<string | undefined>((a, t) => (t && (!a || t > a) ? t : a), undefined);

const digestOf = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

/** The prefix every enrolment token carries, so a leaked one is recognisable (and scanners can find it). */
export const ENROLMENT_PREFIX = 'kre_';

export interface RunnerServiceOptions {
  runners: RunnerStore;
  ids: IdGenerator;
  audit: RunnerAudit;
  now?: () => Date;
  /** Told after a runner is revoked: close its connection. Never throws into the caller. */
  onRevoked?: (r: RunnerRecord) => void | Promise<void>;
  /** Whether a runner is connected right now (the hub). */
  connected?: (runnerId: string) => boolean;
  /** What a connected runner last said about itself: unattended runs and keeping the machine awake (the hub). */
  said?: (runnerId: string) => Pick<RunnerSummary, 'acceptsUnattended' | 'keepAwake'> | undefined;
  /** Forgets what the authorization server holds for a runner (tokens, grants). */
  forget?: (r: RunnerRecord) => Promise<void>;
  /** What the hub knows of a connected runner: its version, update state and what it reported it can run. */
  live?: (runnerId: string) => RunnerLive | undefined;
  /** A runner that reaches the service only through the rescue channel (feature `rescue`), as the hub sees it. */
  fallback?: (runnerId: string) => RunnerSummary['fallback'];
  /** Told after an organisation's settings changed (the update policy may have): decide again for its runners. */
  onSettingsChanged?: (orgId: OrgId) => void | Promise<void>;
  /** What the hub's registry knows of a runner's link: its state, session and last contact. Structural, as `live`. */
  link?: (runnerId: string) => RunnerLinkState | undefined;
  /** The runs a runner holds agents of on this server, with its lease on each (the hub). */
  runs?: (runnerId: string) => RunnerSummary['runs'];
}

/** A runner's link as the registry holds it, in epoch milliseconds. */
export interface RunnerLinkState {
  state: 'connected' | 'disconnected' | 'reset';
  session?: 'active' | 'resumable' | 'ended';
  since: number;
  lastSeen: number;
  graceEndsAt?: number;
}

/** What the service shows of a connected runner beyond its record. Structural, so the hub is not imported here. */
export interface RunnerLive {
  version: string;
  update?: {
    state: RunnerUpdateState['state'];
    target?: string;
    notice: { channel: 'stable' | 'beta' };
  };
  draining: boolean;
  lastUpdate?: NonNullable<RunnerUpdateState['last']>;
  backends: readonly {
    id: string;
    installed: boolean;
    version?: string;
    signedIn: boolean | 'unknown';
    detail?: string;
    cli?: { name: string; version?: string; minimum?: string };
  }[];
}

/**
 * Runners as principals of an organisation (ADR-0038): attaching, enrolment tokens, listing and revoking, and the
 * organisation's settings. Every change is on the organisation's audit chain. Roles are checked here, from the
 * principal's memberships, and nowhere else.
 */
export class RunnerService {
  private readonly now: () => Date;

  constructor(private readonly o: RunnerServiceOptions) {
    this.now = o.now ?? (() => new Date());
  }

  private iso = (ms = this.now().getTime()) => new Date(ms).toISOString();

  // ---- Settings -------------------------------------------------------------------

  settings(orgId: OrgId): Promise<RunnerSettings> {
    return this.o.runners.forOrg(orgId).settings();
  }

  async updateSettings(
    orgId: OrgId,
    patch: Partial<
      Pick<RunnerSettings, 'enrolmentEnabled' | 'attachRole' | 'updatePolicy' | 'channel'>
    > & { pinnedVersion?: string | null; approvedVersion?: string | null },
    by: Principal,
  ): Promise<RunnerSettings> {
    if (patch.attachRole !== undefined && !ATTACH_ROLES.includes(patch.attachRole))
      throw new RunnerError(
        'validation_failed',
        `The role that may attach a machine is one of ${ATTACH_ROLES.join(', ')}`,
      );
    for (const [name, v] of [
      ['The pinned version', patch.pinnedVersion],
      ['The approved version', patch.approvedVersion],
    ] as const)
      if (typeof v === 'string' && !isReleaseVersion(v))
        throw new RunnerError('validation_failed', `${name} must look like 1.4.0 or 1.5.0-beta.2`);
    const store = this.o.runners.forOrg(orgId);
    const held = await store.settings();
    const next: RunnerSettings = {
      ...held,
      ...(patch.enrolmentEnabled !== undefined ? { enrolmentEnabled: patch.enrolmentEnabled } : {}),
      ...(patch.attachRole !== undefined ? { attachRole: patch.attachRole } : {}),
      ...(patch.updatePolicy !== undefined ? { updatePolicy: patch.updatePolicy } : {}),
      ...(patch.channel !== undefined ? { channel: patch.channel } : {}),
      updatedAt: this.iso(),
      updatedBy: by.id,
    };
    for (const key of ['pinnedVersion', 'approvedVersion'] as const) {
      if (patch[key] === null) delete next[key];
      else if (patch[key] !== undefined) next[key] = patch[key];
    }
    if (next.updatePolicy === 'pinned' && !next.pinnedVersion)
      throw new RunnerError('validation_failed', 'Pinning needs the version to stay on');
    // Approving never moves a runner back: an older approval than the one held is refused.
    if (
      typeof patch.approvedVersion === 'string' &&
      held.approvedVersion &&
      compareVersions(patch.approvedVersion, held.approvedVersion) < 0
    )
      throw new RunnerError(
        'validation_failed',
        `${held.approvedVersion} is already approved; an older version cannot be approved after it`,
      );
    await store.putSettings(next);
    await this.o.audit(
      orgId,
      'runner.settings.updated',
      this.actor(by, orgId),
      {
        type: 'organization',
        id: orgId,
      },
      {
        enrolmentEnabled: next.enrolmentEnabled,
        attachRole: next.attachRole,
        updatePolicy: next.updatePolicy,
        channel: next.channel,
        pinnedVersion: next.pinnedVersion ?? null,
        approvedVersion: next.approvedVersion ?? null,
        before: {
          enrolmentEnabled: held.enrolmentEnabled,
          attachRole: held.attachRole,
          updatePolicy: held.updatePolicy,
          channel: held.channel,
          pinnedVersion: held.pinnedVersion ?? null,
          approvedVersion: held.approvedVersion ?? null,
        },
      },
    );
    await Promise.resolve(this.o.onSettingsChanged?.(orgId)).catch(() => undefined);
    return next;
  }

  /** Whether this principal may approve attaching a machine to the organisation: the role the organisation requires. */
  async mayAttach(
    principal: Pick<Principal, 'memberships'>,
    orgId: OrgId,
  ): Promise<{ allowed: boolean; required: OrgRole; held: OrgRole | undefined }> {
    const required = (await this.settings(orgId)).attachRole ?? DEFAULT_RUNNER_SETTINGS.attachRole;
    const held = highestRole(rolesIn(principal, orgId));
    return { allowed: held !== undefined && roleRank(held) >= roleRank(required), required, held };
  }

  // ---- Attaching: a person approved --------------------------------------------------

  /**
   * Records that `owner` approved attaching a machine, waiting for the runner to register its key under `grantId`. Throws
   * `forbidden` when they lack the role.
   */
  async approveAttach(a: {
    orgId: OrgId;
    owner: Principal;
    grantId: string;
    machineName: string;
    os?: string | undefined;
    via: 'browser' | 'device';
  }): Promise<RunnerRecord> {
    const { allowed, required } = await this.mayAttach(a.owner, a.orgId);
    if (!allowed)
      throw new RunnerError(
        'forbidden',
        `Attaching a machine needs the ${required} role or higher`,
      );
    const at = this.now().getTime();
    const record: RunnerRecord = {
      id: this.o.ids.next('rnr'),
      orgId: a.orgId,
      name: a.machineName,
      kind: 'client',
      status: 'pending',
      attachedVia: a.via,
      ownerId: a.owner.id,
      ownerName: a.owner.name,
      ...(a.os ? { os: a.os } : {}),
      grantId: a.grantId,
      createdAt: this.iso(at),
      pendingUntil: this.iso(at + PENDING_TTL_MS),
    };
    await this.o.runners.forOrg(a.orgId).put(record);
    await this.o.audit(
      a.orgId,
      'runner.attach.approved',
      this.actor(a.owner, a.orgId),
      {
        type: 'runner',
        id: record.id,
      },
      { name: record.name, via: a.via, ...(a.os ? { os: a.os } : {}) },
    );
    return record;
  }

  /** The pending runner behind a grant, if it is still within its time. */
  async pendingForGrant(grantId: string): Promise<RunnerRecord | undefined> {
    const r = await this.o.runners.pendingByGrant(grantId);
    return r && r.pendingUntil && r.pendingUntil > this.iso() ? r : undefined;
  }

  /**
   * The runner registers its key under an approved attach: the pending record becomes active, once. `undefined` when the
   * grant was already used or has lapsed.
   */
  async completeAttach(
    pending: RunnerRecord,
    req: RegistrationRequest,
    key: RunnerKey,
  ): Promise<RunnerRecord | undefined> {
    const at = this.iso();
    const done = await this.o.runners.forOrg(pending.orgId).activate(pending.id, pending.grantId!, {
      // The name is the one the person approved, not whatever the runner says now.
      name: pending.name,
      key,
      attachedAt: at,
      ...(pending.os ? { os: pending.os } : req.os ? { os: req.os } : {}),
      ...(req.software_version ? { version: req.software_version } : {}),
    });
    if (done)
      await this.o.audit(
        done.orgId,
        'runner.attached',
        { type: 'user', id: done.ownerId, ...(done.ownerName ? { name: done.ownerName } : {}) },
        { type: 'runner', id: done.id },
        { name: done.name, via: done.attachedVia, keyThumbprint: key.thumbprint, alg: key.alg },
      );
    return done;
  }

  // ---- Enrolment tokens ---------------------------------------------------------------

  /**
   * Makes a one-time enrolment token for an organisation that has turned enrolment on. The value is returned here and
   * never again; only its digest is kept.
   */
  async createEnrolment(
    orgId: OrgId,
    by: Principal,
    o: { label?: string | undefined; kind?: RunnerRecordKind } = {},
  ): Promise<{ record: EnrolmentToken; token: string }> {
    const store = this.o.runners.forOrg(orgId);
    if (!(await store.settings()).enrolmentEnabled)
      throw new RunnerError(
        'enrolment_disabled',
        'Enrolment tokens are off for this organisation. An administrator can turn them on in the runner settings.',
      );
    const token = `${ENROLMENT_PREFIX}${randomBytes(32).toString('base64url')}`;
    const at = this.now().getTime();
    const record: EnrolmentToken = {
      id: this.o.ids.next('ret'),
      orgId,
      digest: digestOf(token),
      createdBy: by.id,
      createdByName: by.name,
      ...(o.label ? { label: o.label } : {}),
      kind: o.kind ?? 'client',
      createdAt: this.iso(at),
      expiresAt: this.iso(at + ENROLMENT_TTL_MS),
    };
    await store.putEnrolment(record);
    await this.o.audit(
      orgId,
      'runner.enrolment.created',
      this.actor(by, orgId),
      {
        type: 'enrolment',
        id: record.id,
      },
      { expiresAt: record.expiresAt, kind: record.kind, ...(o.label ? { label: o.label } : {}) },
    );
    return { record, token };
  }

  async listEnrolments(orgId: OrgId) {
    return (await this.o.runners.forOrg(orgId).listEnrolments()).map((t) => this.enrolmentView(t));
  }

  private enrolmentView(t: EnrolmentToken) {
    return {
      ...t,
      state: t.usedAt
        ? ('used' as const)
        : t.revokedAt
          ? ('revoked' as const)
          : t.expiresAt <= this.iso()
            ? ('expired' as const)
            : ('unused' as const),
    };
  }

  /**
   * Spends an enrolment token for the runner that presents it together with its new public key. The token works once
   * and only while its organisation still allows enrolment; whoever comes second, or too late, gets `invalid_token`.
   */
  async enrol(token: string, req: RegistrationRequest, key: RunnerKey): Promise<RunnerRecord> {
    const refuse = () => new RunnerError('invalid_token', 'The enrolment token is not valid');
    if (!token.startsWith(ENROLMENT_PREFIX) || token.length > 200) throw refuse();
    const id = this.o.ids.next('rnr');
    const spent = await this.o.runners.spendEnrolment(digestOf(token), this.iso(), id);
    if (!spent) throw refuse();
    // A token spent while enrolment is off stays spent: switching enrolment off ends every token still in the wild.
    if (!(await this.settings(spent.orgId)).enrolmentEnabled) {
      await this.o.audit(
        spent.orgId,
        'runner.enrolment.refused',
        { type: 'system', id: 'runner-auth' },
        { type: 'enrolment', id: spent.id },
        { reason: 'enrolment is off' },
      );
      throw refuse();
    }
    const at = this.iso();
    const record: RunnerRecord = {
      id,
      orgId: spent.orgId,
      name: req.client_name || spent.label || 'runner',
      kind: spent.kind,
      status: 'active',
      attachedVia: 'enrolment',
      ownerId: spent.createdBy,
      ...(spent.createdByName ? { ownerName: spent.createdByName } : {}),
      ...(req.os ? { os: req.os } : {}),
      ...(req.software_version ? { version: req.software_version } : {}),
      key,
      createdAt: at,
      attachedAt: at,
    };
    await this.o.runners.forOrg(spent.orgId).put(record);
    await this.o.audit(
      spent.orgId,
      'runner.attached',
      {
        type: 'user',
        id: spent.createdBy,
        ...(spent.createdByName ? { name: spent.createdByName } : {}),
      },
      { type: 'runner', id: record.id },
      {
        name: record.name,
        via: 'enrolment',
        enrolmentId: spent.id,
        keyThumbprint: key.thumbprint,
        alg: key.alg,
      },
    );
    return record;
  }

  // ---- Listing and revoking ----------------------------------------------------------------

  private canSee(p: Principal, orgId: OrgId, r: RunnerRecord): boolean {
    return this.isAdmin(p, orgId) || r.ownerId === p.id;
  }

  private isAdmin = (p: Pick<Principal, 'memberships'>, orgId: OrgId) =>
    rolesIn(p, orgId).includes('admin');

  summary(r: RunnerRecord): RunnerSummary {
    const connected = r.status === 'active' && (this.o.connected?.(r.id) ?? false);
    const said = connected ? this.o.said?.(r.id) : undefined;
    const fallback = !connected && r.status === 'active' ? this.o.fallback?.(r.id) : undefined;
    const live = connected ? this.o.live?.(r.id) : undefined;
    const link = r.status === 'active' ? this.o.link?.(r.id) : undefined;
    const runs = r.status === 'active' ? (this.o.runs?.(r.id) ?? []) : [];
    const lastSeenAt = connected
      ? this.iso()
      : latest(link ? this.iso(link.lastSeen) : undefined, r.lastSeenAt, r.lastTokenAt);
    const version = live?.version ?? r.version;
    const update: RunnerUpdateState | undefined = live?.update
      ? {
          state:
            live.draining ||
            (live.lastUpdate &&
              (live.lastUpdate.state === 'downloading' || live.lastUpdate.state === 'draining') &&
              live.update.state !== 'current')
              ? 'updating'
              : live.update.state,
          current: live.version,
          ...(live.update.target ? { target: live.update.target } : {}),
          channel: live.update.notice.channel,
          ...(live.lastUpdate ? { last: live.lastUpdate } : {}),
        }
      : undefined;
    return {
      id: r.id as RunnerSummary['id'],
      orgId: r.orgId,
      name: r.name,
      kind: r.kind,
      status: r.status,
      attachedVia: r.attachedVia,
      ownerId: r.ownerId,
      ...(r.shared ? { shared: true } : {}),
      ...(r.ownerName ? { ownerName: r.ownerName } : {}),
      ...(r.os ? { os: r.os } : {}),
      ...(version ? { version } : {}),
      connected,
      ...(said?.acceptsUnattended !== undefined
        ? { acceptsUnattended: said.acceptsUnattended }
        : {}),
      ...(said?.keepAwake ? { keepAwake: said.keepAwake } : {}),
      ...(fallback ? { fallback } : {}),
      ...(lastSeenAt ? { lastSeenAt } : {}),
      ...(link
        ? {
            link: {
              state: link.state,
              ...(link.session ? { session: link.session } : {}),
              since: this.iso(link.since),
              ...(link.graceEndsAt !== undefined && link.state === 'disconnected'
                ? { graceEndsAt: this.iso(link.graceEndsAt) }
                : {}),
            },
          }
        : {}),
      ...(runs.length ? { runs } : {}),
      ...(update ? { update } : {}),
      ...(live
        ? {
            backends: live.backends.map((b) => ({
              id: b.id,
              installed: b.installed,
              ...(b.version ? { version: b.version } : {}),
              signedIn: b.signedIn,
              ...(b.detail ? { detail: b.detail } : {}),
              ...(b.cli
                ? {
                    cli: {
                      name: b.cli.name,
                      ...(b.cli.version ? { version: b.cli.version } : {}),
                      ...(b.cli.minimum ? { minimum: b.cli.minimum } : {}),
                      tooOld:
                        !!b.cli.version &&
                        !!b.cli.minimum &&
                        !!parseVersion(b.cli.version) &&
                        !!parseVersion(b.cli.minimum) &&
                        compareVersions(b.cli.version, b.cli.minimum) < 0,
                    },
                  }
                : {}),
            })),
          }
        : {}),
      ...(r.key ? { keyThumbprint: r.key.thumbprint, keyAlg: r.key.alg } : {}),
      createdAt: r.createdAt,
      ...(r.attachedAt ? { attachedAt: r.attachedAt } : {}),
      ...(r.keyRotatedAt ? { keyRotatedAt: r.keyRotatedAt } : {}),
      ...(r.lastTokenAt ? { lastTokenAt: r.lastTokenAt } : {}),
      ...(r.revokedAt ? { revokedAt: r.revokedAt } : {}),
      ...(r.revokedBy ? { revokedBy: r.revokedBy } : {}),
    };
  }

  /** Administrators see every runner of the organisation; anyone else the ones they attached. */
  async list(orgId: OrgId, p: Principal, status?: RunnerRecord['status']): Promise<RunnerRecord[]> {
    const now = this.iso();
    return (await this.o.runners.forOrg(orgId).list()).filter(
      (r) =>
        this.canSee(p, orgId, r) &&
        // An approval nobody registered under is not a runner: it is hidden once its time has run out.
        (r.status !== 'pending' || (r.pendingUntil ?? '') > now) &&
        (!status || r.status === status),
    );
  }

  async get(orgId: OrgId, id: string, p: Principal): Promise<RunnerRecord> {
    const r = await this.o.runners.forOrg(orgId).get(id);
    // A runner someone else owns looks the same as one that does not exist.
    if (!r || !this.canSee(p, orgId, r)) throw new RunnerError('not_found', `No runner ${id}`);
    return r;
  }

  /**
   * Revokes a runner for good: it can no longer authenticate, what the authorization server holds for it is dropped, and
   * its connection is closed. By its owner or an administrator. Revoking again changes nothing.
   */
  async revoke(orgId: OrgId, id: string, by: Principal): Promise<RunnerRecord> {
    const held = await this.get(orgId, id, by);
    const done = await this.o.runners.forOrg(orgId).revoke(held.id, by.id, this.iso());
    if (!done) throw new RunnerError('not_found', `No runner ${id}`);
    if (held.status !== 'revoked') {
      await this.o.audit(
        orgId,
        'runner.revoked',
        this.actor(by, orgId),
        { type: 'runner', id },
        {
          name: done.name,
          owner: done.ownerId,
          wasConnected: this.o.connected?.(id) ?? false,
        },
      );
    }
    // Whatever happens next, the record already says revoked: the verifier and the token endpoint refuse it.
    await Promise.resolve(this.o.forget?.(held)).catch(() => undefined);
    await Promise.resolve(this.o.onRevoked?.(done)).catch(() => undefined);
    return done;
  }

  /**
   * Renames a runner: what people see in lists, never what a decision is made on. By its owner or an administrator; a
   * revoked runner keeps the name it had.
   */
  async rename(orgId: OrgId, id: string, name: string, by: Principal): Promise<RunnerRecord> {
    const held = await this.get(orgId, id, by);
    if (held.status === 'revoked')
      throw new RunnerError('conflict', 'A revoked machine cannot be renamed');
    const next = name.trim();
    if (!next || next.length > 64)
      throw new RunnerError('validation_failed', 'A name is 1 to 64 characters');
    if (next === held.name) return held;
    const done = await this.o.runners.forOrg(orgId).rename(held.id, next);
    if (!done) throw new RunnerError('conflict', 'A revoked machine cannot be renamed');
    await this.o.audit(
      orgId,
      'runner.renamed',
      this.actor(by, orgId),
      { type: 'runner', id },
      { from: held.name, to: next },
    );
    return done;
  }

  /**
   * Revokes an enrolment token before anyone uses it. Administrators only (the route says so). A token already used is
   * refused: the runner it attached is what to revoke. Revoking again, or an expired token, changes nothing.
   */
  async revokeEnrolment(orgId: OrgId, id: string, by: Principal) {
    if (!this.isAdmin(by, orgId))
      throw new RunnerError('forbidden', 'Only an administrator can revoke an enrolment token');
    const store = this.o.runners.forOrg(orgId);
    const held = (await store.listEnrolments()).find((t) => t.id === id);
    if (!held) throw new RunnerError('not_found', `No enrolment token ${id}`);
    if (held.usedAt)
      throw new RunnerError(
        'conflict',
        'This token was already used. Revoke the machine it attached instead.',
      );
    const done = await store.revokeEnrolment(id, by.id, this.iso());
    if (!done) throw new RunnerError('not_found', `No enrolment token ${id}`);
    if (!held.revokedAt)
      await this.o.audit(
        orgId,
        'runner.enrolment.revoked',
        this.actor(by, orgId),
        { type: 'enrolment', id },
        { ...(held.label ? { label: held.label } : {}) },
      );
    return this.enrolmentView(done);
  }

  /** Records that the hub last heard from a runner at `at` (its link went quiet). Never throws into the caller. */
  async markSeen(runnerId: string, at: number): Promise<void> {
    const r = await this.o.runners.byId(runnerId);
    if (r) await this.o.runners.forOrg(r.orgId).markSeen(runnerId, this.iso(at));
  }

  /** Writes a token or access failure of a known runner to its organisation's audit chain. Never carries a credential. */
  async denied(
    runnerId: string | undefined,
    kind: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    if (!runnerId) return;
    const r = await this.o.runners.byId(runnerId);
    if (!r) return;
    await this.o.audit(
      r.orgId,
      kind,
      { type: 'system', id: 'runner-auth' },
      { type: 'runner', id: r.id },
      detail,
    );
  }

  async touchToken(runnerId: string): Promise<void> {
    const r = await this.o.runners.byId(runnerId);
    if (r) await this.o.runners.forOrg(r.orgId).touchToken(runnerId, this.iso());
  }

  private actor(p: Principal, orgId: OrgId): ActorRef {
    const role = highestRole(rolesIn(p, orgId));
    return { type: 'user', id: p.id, name: p.name, ...(role ? { role } : {}) };
  }

  /** Re-exported for handlers that must tell a domain refusal from a runner one. */
  static isRefusal(e: unknown): e is RunnerError | DomainError {
    return e instanceof RunnerError || e instanceof DomainError;
  }
}

export type { RunnerAttachMethod };
