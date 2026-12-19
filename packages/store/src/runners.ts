import type { OrgId } from '@kramahq/contract';
import {
  DEFAULT_RUNNER_SETTINGS,
  requireOrgId,
  type EnrolmentToken,
  type OAuthArtifact,
  type OAuthStorage,
  type OrgRunnerStore,
  type RunnerKey,
  type RunnerRecord,
  type RunnerSettings,
  type RunnerStore,
  type SigningKeyStorage,
  type StoredSigningKey,
} from '@kramahq/engine';
import { and, asc, eq, isNotNull, lte, sql } from 'drizzle-orm';
import type { Db } from './db.js';
import {
  oauthArtifacts,
  oauthSigningKeys,
  runnerEnrolments,
  runnerRecords,
  runnerSettings,
} from './schema.js';
import { OrgDb, withLookup, type RlsAccess } from './scope.js';
import type { SecretBox } from './secret-box.js';

const rowOf = (r: RunnerRecord) => ({
  orgId: r.orgId,
  id: r.id,
  status: r.status,
  ownerId: r.ownerId,
  grantId: r.grantId ?? null,
  createdAt: r.createdAt,
  data: r as unknown as Record<string, unknown>,
});
const recordOf = (row: typeof runnerRecords.$inferSelect): RunnerRecord => ({
  ...(row.data as unknown as RunnerRecord),
  // The promoted columns are the ones every statement filters on; they win if the document ever disagreed.
  status: row.status as RunnerRecord['status'],
  orgId: row.orgId as OrgId,
});

/**
 * Runners, enrolment tokens and runner settings in the database (ADR-0038). A runner is read and written in its
 * organisation's transaction, under row-level security; the two lookups the authorization server makes before it knows
 * the organisation (a runner by id or by pending grant, an enrolment token by digest) each open one narrow exception of
 * migration 0006 and nothing more. Nothing here is secret: a runner keeps its public key, a token only its digest.
 */
export class PgRunnerStore implements RunnerStore {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
  ) {}

  forOrg(orgId: OrgId): OrgRunnerStore {
    const org = requireOrgId(orgId);
    const scope = new OrgDb(this.db, org, this.access);
    const t = runnerRecords;
    const e = runnerEnrolments;
    const mine = (id: string) => and(eq(t.orgId, org), eq(t.id, id));
    const change = async (
      id: string,
      fn: (r: RunnerRecord) => RunnerRecord | undefined,
    ): Promise<RunnerRecord | undefined> =>
      scope.run(async (db) => {
        const [row] = await db.select().from(t).where(mine(id)).for('update');
        if (!row) return undefined;
        const next = fn(recordOf(row));
        if (!next) return undefined;
        await db.update(t).set(rowOf(next)).where(mine(id));
        return next;
      });
    return {
      list: () =>
        scope.run(async (db) =>
          (
            await db.select().from(t).where(eq(t.orgId, org)).orderBy(asc(t.createdAt), asc(t.seq))
          ).map(recordOf),
        ),
      get: (id) =>
        scope.run(async (db) => {
          const [row] = await db.select().from(t).where(mine(id));
          return row && recordOf(row);
        }),
      put: (r) =>
        scope.run(async (db) => {
          if (r.orgId !== org) throw new Error(`Runner ${r.id} is not of organisation ${org}`);
          const row = rowOf(r);
          // The id is unique across organisations: another organisation's row is neither visible nor updatable here.
          const done = await db
            .insert(t)
            .values(row)
            .onConflictDoUpdate({
              target: t.id,
              set: {
                status: row.status,
                ownerId: row.ownerId,
                grantId: row.grantId,
                createdAt: row.createdAt,
                data: row.data,
              },
              setWhere: eq(t.orgId, org),
            })
            .returning({ id: t.id });
          if (!done.length) throw new Error(`Runner ${r.id} is taken`);
        }),
      activate: (id, grantId, patch) =>
        change(id, (r) => {
          if (r.status !== 'pending' || r.grantId !== grantId) return undefined;
          const { grantId: _g, pendingUntil: _p, ...rest } = r;
          void [_g, _p];
          return { ...rest, ...patch, status: 'active' };
        }),
      replaceKey: (id: string, key: RunnerKey, at: string) =>
        change(id, (r) => (r.status === 'active' ? { ...r, key, keyRotatedAt: at } : undefined)),
      revoke: (id, by, at) =>
        change(id, (r) => {
          if (r.status === 'revoked') return r;
          const { grantId: _g, ...rest } = r;
          void _g;
          return { ...rest, status: 'revoked', revokedAt: at, revokedBy: by };
        }),
      touchToken: async (id, at) => {
        await change(id, (r) => ({ ...r, lastTokenAt: at }));
      },
      markSeen: async (id, at) => {
        await change(id, (r) =>
          r.lastSeenAt && r.lastSeenAt >= at ? undefined : { ...r, lastSeenAt: at },
        );
      },
      rename: (id, name) =>
        change(id, (r) => (r.status === 'revoked' ? undefined : { ...r, name })),
      settings: () =>
        scope.run(async (db) => {
          const [row] = await db.select().from(runnerSettings).where(eq(runnerSettings.orgId, org));
          return {
            ...DEFAULT_RUNNER_SETTINGS,
            ...((row?.data as RunnerSettings | undefined) ?? {}),
          };
        }),
      putSettings: (s) =>
        scope.run(async (db) => {
          await db
            .insert(runnerSettings)
            .values({ orgId: org, data: s as unknown as Record<string, unknown> })
            .onConflictDoUpdate({
              target: runnerSettings.orgId,
              set: { data: s as unknown as Record<string, unknown> },
            });
        }),
      putEnrolment: (tok) =>
        scope.run(async (db) => {
          if (tok.orgId !== org)
            throw new Error(`Enrolment token ${tok.id} is not of organisation ${org}`);
          await db.insert(e).values({
            orgId: org,
            id: tok.id,
            digest: tok.digest,
            createdAt: tok.createdAt,
            expiresAt: tok.expiresAt,
            usedAt: tok.usedAt ?? null,
            data: tok as unknown as Record<string, unknown>,
          });
        }),
      listEnrolments: () =>
        scope.run(async (db) =>
          (await db.select().from(e).where(eq(e.orgId, org)).orderBy(asc(e.createdAt))).map(
            (r) => ({ ...(r.data as unknown as EnrolmentToken), usedAt: r.usedAt ?? undefined }),
          ),
        ),
      revokeEnrolment: (id, by, at) =>
        scope.run(async (db) => {
          const where = and(eq(e.orgId, org), eq(e.id, id));
          const [row] = await db.select().from(e).where(where).for('update');
          if (!row) return undefined;
          const held: EnrolmentToken = {
            ...(row.data as unknown as EnrolmentToken),
            ...(row.usedAt ? { usedAt: row.usedAt } : {}),
          };
          if (held.usedAt || held.revokedAt) return held;
          const next: EnrolmentToken = { ...held, revokedAt: at, revokedBy: by };
          await db
            .update(e)
            .set({ data: next as unknown as Record<string, unknown> })
            .where(where);
          return next;
        }),
    };
  }

  async byId(id: string): Promise<RunnerRecord | undefined> {
    const [row] = await withLookup(this.db, this.access, { 'app.runner_id': id }, (db) =>
      db.select().from(runnerRecords).where(eq(runnerRecords.id, id)),
    );
    return row && recordOf(row);
  }

  async pendingByGrant(grantId: string): Promise<RunnerRecord | undefined> {
    const t = runnerRecords;
    const [row] = await withLookup(this.db, this.access, { 'app.runner_grant': grantId }, (db) =>
      db
        .select()
        .from(t)
        .where(and(eq(t.grantId, grantId), eq(t.status, 'pending'), isNotNull(t.grantId))),
    );
    return row && recordOf(row);
  }

  async spendEnrolment(
    digest: string,
    now: string,
    runnerId: string,
  ): Promise<EnrolmentToken | undefined> {
    const e = runnerEnrolments;
    // One statement: whichever caller's UPDATE finds `used_at` empty wins; the other finds no row.
    const [row] = await withLookup(this.db, this.access, { 'app.enrol_digest': digest }, (db) =>
      db
        .update(e)
        .set({
          usedAt: now,
          data: sql`${e.data} || ${JSON.stringify({ usedAt: now, runnerId })}::jsonb`,
        })
        .where(
          and(
            eq(e.digest, digest),
            sql`${e.usedAt} is null`,
            sql`${e.expiresAt} > ${now}`,
            // Revoked by an administrator: never spent, whoever holds the value.
            sql`${e.data}->>'revokedAt' is null`,
          ),
        )
        .returning(),
    );
    return row && { ...(row.data as unknown as EnrolmentToken), usedAt: now, runnerId };
  }
}

const artifactKey = (model: string, id: string) => `${model}:${id}`;
const sealedFor = (key: string) => `oauth_artifacts/${key}`;

/**
 * The authorization server's artifacts (authorization codes, grants, interactions, device codes, replay marks), sealed
 * under the identity key, shared by every replica. A replay mark is a row of its own made by one atomic statement.
 */
export class PgOAuthStorage implements OAuthStorage {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
    private readonly box: SecretBox,
  ) {}

  private open(row: typeof oauthArtifacts.$inferSelect): OAuthArtifact | undefined {
    try {
      const payload = JSON.parse(this.box.open(row.sealed, sealedFor(row.id))) as Record<
        string,
        unknown
      >;
      return {
        model: row.model,
        id: row.id.slice(row.model.length + 1),
        payload,
        ...(row.grantId ? { grantId: row.grantId } : {}),
        ...(row.uid ? { uid: row.uid } : {}),
        ...(row.userCode ? { userCode: row.userCode } : {}),
        ...(row.expiresAt !== null ? { expiresAt: row.expiresAt } : {}),
      };
    } catch {
      return undefined; // sealed with another key, or damaged: it is as if it were not there
    }
  }

  async upsert(a: OAuthArtifact): Promise<void> {
    const key = artifactKey(a.model, a.id);
    const t = oauthArtifacts;
    const row = {
      id: key,
      model: a.model,
      grantId: a.grantId ?? null,
      uid: a.uid ?? null,
      userCode: a.userCode ?? null,
      sealed: this.box.seal(JSON.stringify(a.payload), sealedFor(key)),
      expiresAt: a.expiresAt ?? null,
    };
    await withLookup(this.db, this.access, { 'app.oauth_key': key }, (db) =>
      db
        .insert(t)
        .values(row)
        .onConflictDoUpdate({
          target: t.id,
          set: {
            grantId: row.grantId,
            uid: row.uid,
            userCode: row.userCode,
            sealed: row.sealed,
            expiresAt: row.expiresAt,
          },
        }),
    );
  }

  private live(row: typeof oauthArtifacts.$inferSelect | undefined, now: number) {
    return row && (row.expiresAt === null || row.expiresAt > now) ? this.open(row) : undefined;
  }

  async find(model: string, id: string, now: number): Promise<OAuthArtifact | undefined> {
    const key = artifactKey(model, id);
    const [row] = await withLookup(this.db, this.access, { 'app.oauth_key': key }, (db) =>
      db.select().from(oauthArtifacts).where(eq(oauthArtifacts.id, key)),
    );
    return this.live(row, now);
  }

  async findByUid(model: string, uid: string, now: number): Promise<OAuthArtifact | undefined> {
    const t = oauthArtifacts;
    const [row] = await withLookup(this.db, this.access, { 'app.oauth_uid': uid }, (db) =>
      db
        .select()
        .from(t)
        .where(and(eq(t.model, model), eq(t.uid, uid))),
    );
    return this.live(row, now);
  }

  async findByUserCode(
    model: string,
    userCode: string,
    now: number,
  ): Promise<OAuthArtifact | undefined> {
    const t = oauthArtifacts;
    const [row] = await withLookup(
      this.db,
      this.access,
      { 'app.oauth_user_code': userCode },
      (db) =>
        db
          .select()
          .from(t)
          .where(and(eq(t.model, model), eq(t.userCode, userCode))),
    );
    return this.live(row, now);
  }

  async consume(model: string, id: string, at: number): Promise<void> {
    const key = artifactKey(model, id);
    const t = oauthArtifacts;
    await withLookup(this.db, this.access, { 'app.oauth_key': key }, async (db) => {
      const [row] = await db.select().from(t).where(eq(t.id, key)).for('update');
      const a = row && this.open(row);
      if (!row || !a) return;
      a.payload['consumed'] = Math.floor(at / 1000);
      await db
        .update(t)
        .set({ sealed: this.box.seal(JSON.stringify(a.payload), sealedFor(key)) })
        .where(eq(t.id, key));
    });
  }

  async destroy(model: string, id: string): Promise<void> {
    const key = artifactKey(model, id);
    await withLookup(this.db, this.access, { 'app.oauth_key': key }, (db) =>
      db.delete(oauthArtifacts).where(eq(oauthArtifacts.id, key)),
    );
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    await withLookup(this.db, this.access, { 'app.oauth_grant': grantId }, (db) =>
      db.delete(oauthArtifacts).where(eq(oauthArtifacts.grantId, grantId)),
    );
  }

  async claimOnce(key: string, now: number, ttlMs: number): Promise<boolean> {
    const id = artifactKey('Once', key);
    const t = oauthArtifacts;
    const done = await withLookup(this.db, this.access, { 'app.oauth_key': id }, (db) =>
      db
        .insert(t)
        .values({ id, model: 'Once', sealed: '', expiresAt: now + ttlMs })
        // A mark that has run out may be claimed again; a live one makes no row, which says "seen".
        .onConflictDoUpdate({
          target: t.id,
          set: { expiresAt: now + ttlMs },
          setWhere: lte(t.expiresAt, now),
        })
        .returning({ id: t.id }),
    );
    return done.length > 0;
  }

  async sweep(now: number): Promise<number> {
    const t = oauthArtifacts;
    return withLookup(
      this.db,
      this.access,
      { 'app.oauth_sweep': String(Math.floor(now)) },
      async (db) =>
        (await db.delete(t).where(lte(t.expiresAt, now)).returning({ id: t.id })).length,
    );
  }
}

/** The authorization server's signing keys, the private half sealed under the identity key. */
export class PgSigningKeys implements SigningKeyStorage {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
    private readonly box: SecretBox,
  ) {}

  private all<T>(fn: (db: Db) => Promise<T>) {
    return withLookup(this.db, this.access, { 'app.oauth_keys': 'all' }, fn);
  }

  async list(): Promise<StoredSigningKey[]> {
    const rows = await this.all((db) =>
      db.select().from(oauthSigningKeys).orderBy(asc(oauthSigningKeys.createdAt)),
    );
    const out: StoredSigningKey[] = [];
    for (const r of rows)
      try {
        out.push({
          kid: r.kid,
          alg: r.alg as 'ES256',
          privateJwk: JSON.parse(this.box.open(r.sealed, `oauth_signing_keys/${r.kid}`)),
          createdAt: r.createdAt,
          ...(r.retireAt !== null ? { retireAt: r.retireAt } : {}),
        });
      } catch {
        // Sealed with another key: this server cannot use it, and must not pretend to.
      }
    return out;
  }

  async add(key: StoredSigningKey): Promise<void> {
    await this.all((db) =>
      db.insert(oauthSigningKeys).values({
        kid: key.kid,
        alg: key.alg,
        sealed: this.box.seal(JSON.stringify(key.privateJwk), `oauth_signing_keys/${key.kid}`),
        createdAt: key.createdAt,
        retireAt: key.retireAt ?? null,
      }),
    );
  }

  async retire(kid: string, retireAt: number): Promise<void> {
    await this.all((db) =>
      db.update(oauthSigningKeys).set({ retireAt }).where(eq(oauthSigningKeys.kid, kid)),
    );
  }

  async remove(kid: string): Promise<void> {
    await this.all((db) => db.delete(oauthSigningKeys).where(eq(oauthSigningKeys.kid, kid)));
  }
}

/** Everything runner identity keeps in one database. */
export interface PgRunnerIdentity {
  runners: PgRunnerStore;
  oauth: PgOAuthStorage;
  signingKeys: PgSigningKeys;
}

export function pgRunnerIdentity(db: Db, access: RlsAccess, box: SecretBox): PgRunnerIdentity {
  return {
    runners: new PgRunnerStore(db, access),
    oauth: new PgOAuthStorage(db, access, box),
    signingKeys: new PgSigningKeys(db, access, box),
  };
}
