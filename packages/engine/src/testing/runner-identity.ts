import type { OrgId } from '@kramahq/contract';
import { requireOrgId } from '../domain/organization.js';
import {
  DEFAULT_ROLLOUT_CONFIG,
  DEFAULT_RUNNER_SETTINGS,
  type EnrolmentToken,
  type OAuthArtifact,
  type OAuthStorage,
  type OrgRunnerStore,
  type RunnerKey,
  type RunnerRecord,
  type RolloutConfig,
  type RolloutStore,
  type RunnerSettings,
  type RunnerStore,
  type SigningKeyStorage,
  type StoredSigningKey,
} from '../ports/runners.js';

const clone = <T>(v: T): T => structuredClone(v);

/** The rollout held in memory (tests and embedding hosts). */
export class MemoryRolloutStore implements RolloutStore {
  private config: RolloutConfig = clone(DEFAULT_ROLLOUT_CONFIG);
  async get(): Promise<RolloutConfig> {
    return clone(this.config);
  }
  async put(config: RolloutConfig): Promise<void> {
    this.config = clone(config);
  }
}

/** Runners, enrolment tokens and settings held in memory (tests and embedding hosts; the server uses its database). */
export class MemoryRunnerStore implements RunnerStore {
  private readonly runners = new Map<string, RunnerRecord>();
  private readonly tokens = new Map<string, EnrolmentToken>();
  private readonly settings = new Map<OrgId, RunnerSettings>();

  forOrg(orgId: OrgId): OrgRunnerStore {
    const org = requireOrgId(orgId);
    const mine = (id: string) => {
      const r = this.runners.get(id);
      return r && r.orgId === org ? r : undefined;
    };
    return {
      list: async () =>
        [...this.runners.values()]
          .filter((r) => r.orgId === org)
          .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
          .map(clone),
      get: async (id) => {
        const r = mine(id);
        return r && clone(r);
      },
      put: async (r) => {
        if (r.orgId !== org) throw new Error(`Runner ${r.id} is not of organisation ${org}`);
        const held = this.runners.get(r.id);
        if (held && held.orgId !== org) throw new Error(`Runner ${r.id} is taken`);
        this.runners.set(r.id, clone(r));
      },
      activate: async (id, grantId, patch) => {
        const r = mine(id);
        if (!r || r.status !== 'pending' || r.grantId !== grantId) return undefined;
        const { grantId: _g, pendingUntil: _p, ...rest } = r;
        void [_g, _p];
        const next: RunnerRecord = { ...rest, ...clone(patch), status: 'active' };
        this.runners.set(id, next);
        return clone(next);
      },
      replaceKey: async (id, key: RunnerKey, at) => {
        const r = mine(id);
        if (!r || r.status !== 'active') return undefined;
        r.key = clone(key);
        r.keyRotatedAt = at;
        return clone(r);
      },
      revoke: async (id, by, at) => {
        const r = mine(id);
        if (!r) return undefined;
        if (r.status !== 'revoked') {
          r.status = 'revoked';
          r.revokedAt = at;
          r.revokedBy = by;
          delete r.grantId;
        }
        return clone(r);
      },
      touchToken: async (id, at) => {
        const r = mine(id);
        if (r) r.lastTokenAt = at;
      },
      markSeen: async (id, at) => {
        const r = mine(id);
        if (r && (!r.lastSeenAt || r.lastSeenAt < at)) r.lastSeenAt = at;
      },
      rename: async (id, name) => {
        const r = mine(id);
        if (!r || r.status === 'revoked') return undefined;
        r.name = name;
        return clone(r);
      },
      settings: async () => ({
        ...DEFAULT_RUNNER_SETTINGS,
        ...clone(this.settings.get(org) ?? {}),
      }),
      putSettings: async (s) => void this.settings.set(org, clone(s)),
      putEnrolment: async (t) => {
        if (t.orgId !== org)
          throw new Error(`Enrolment token ${t.id} is not of organisation ${org}`);
        this.tokens.set(t.digest, clone(t));
      },
      listEnrolments: async () =>
        [...this.tokens.values()]
          .filter((t) => t.orgId === org)
          .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
          .map(clone),
      revokeEnrolment: async (id, by, at) => {
        const t = [...this.tokens.values()].find((x) => x.orgId === org && x.id === id);
        if (!t) return undefined;
        if (!t.usedAt && !t.revokedAt) {
          t.revokedAt = at;
          t.revokedBy = by;
        }
        return clone(t);
      },
    };
  }

  async byId(id: string): Promise<RunnerRecord | undefined> {
    const r = this.runners.get(id);
    return r && clone(r);
  }

  async pendingByGrant(grantId: string): Promise<RunnerRecord | undefined> {
    for (const r of this.runners.values())
      if (r.status === 'pending' && r.grantId === grantId) return clone(r);
    return undefined;
  }

  async spendEnrolment(
    digest: string,
    now: string,
    runnerId: string,
  ): Promise<EnrolmentToken | undefined> {
    const t = this.tokens.get(digest);
    if (!t || t.usedAt || t.revokedAt || t.expiresAt <= now) return undefined;
    t.usedAt = now;
    t.runnerId = runnerId;
    return clone(t);
  }

  /** Test helper: the raw runner map (for assertions that nothing secret is kept). */
  dump(): { runners: RunnerRecord[]; tokens: EnrolmentToken[] } {
    return {
      runners: [...this.runners.values()].map(clone),
      tokens: [...this.tokens.values()].map(clone),
    };
  }
}

/** The authorization server's artifacts in memory. */
export class MemoryOAuthStorage implements OAuthStorage {
  private readonly items = new Map<string, OAuthArtifact & { consumed?: number }>();
  private readonly once = new Map<string, number>();
  private static key = (model: string, id: string) => `${model}:${id}`;

  private live(a: OAuthArtifact | undefined, now: number) {
    return a && (a.expiresAt === undefined || a.expiresAt > now) ? clone(a) : undefined;
  }

  async upsert(a: OAuthArtifact): Promise<void> {
    this.items.set(MemoryOAuthStorage.key(a.model, a.id), clone(a));
  }
  async find(model: string, id: string, now: number) {
    return this.live(this.items.get(MemoryOAuthStorage.key(model, id)), now);
  }
  async findByUid(model: string, uid: string, now: number) {
    return this.live(
      [...this.items.values()].find((a) => a.model === model && a.uid === uid),
      now,
    );
  }
  async findByUserCode(model: string, userCode: string, now: number) {
    return this.live(
      [...this.items.values()].find((a) => a.model === model && a.userCode === userCode),
      now,
    );
  }
  async consume(model: string, id: string, at: number): Promise<void> {
    const a = this.items.get(MemoryOAuthStorage.key(model, id));
    if (a) a.payload['consumed'] = Math.floor(at / 1000);
  }
  async destroy(model: string, id: string): Promise<void> {
    this.items.delete(MemoryOAuthStorage.key(model, id));
  }
  async revokeByGrantId(grantId: string): Promise<void> {
    for (const [k, a] of this.items) if (a.grantId === grantId) this.items.delete(k);
  }
  async claimOnce(key: string, now: number, ttlMs: number): Promise<boolean> {
    const until = this.once.get(key);
    if (until !== undefined && until > now) return false;
    this.once.set(key, now + ttlMs);
    return true;
  }
  async sweep(now: number): Promise<number> {
    let n = 0;
    for (const [k, a] of this.items)
      if (a.expiresAt !== undefined && a.expiresAt <= now) {
        this.items.delete(k);
        n++;
      }
    for (const [k, until] of this.once)
      if (until <= now) {
        this.once.delete(k);
        n++;
      }
    return n;
  }
  /** Test helper: every stored artifact. */
  dump(): OAuthArtifact[] {
    return [...this.items.values()].map(clone);
  }
}

export class MemorySigningKeys implements SigningKeyStorage {
  private readonly keys = new Map<string, StoredSigningKey>();
  async list() {
    return [...this.keys.values()].sort((a, b) => a.createdAt - b.createdAt).map(clone);
  }
  async add(key: StoredSigningKey) {
    this.keys.set(key.kid, clone(key));
  }
  async retire(kid: string, retireAt: number) {
    const k = this.keys.get(kid);
    if (k) k.retireAt = retireAt;
  }
  async remove(kid: string) {
    this.keys.delete(kid);
  }
}
