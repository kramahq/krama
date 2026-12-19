import {
  isConnectionId,
  type ConnectionId,
  type OrgId,
  type OrgMembership,
  type OrgRole,
} from '@kramahq/contract';
import {
  requireOrgId,
  sessionEnded,
  type ConnectionRepository,
  type CredentialRef,
  type IdentityDirectory,
  type IdentityUser,
  type OrgMember,
  type SessionStorage,
  type SignInAttemptStorage,
  type StoredConnection,
  type StoredSession,
  type StoredSignInAttempt,
} from '@kramahq/engine';
import { and, asc, eq, gt, lt, notInArray, or, sql } from 'drizzle-orm';
import type { Db } from './db.js';
import {
  identityConnectionDomains,
  identityConnections,
  identityMemberships,
  identitySessions,
  identitySignInAttempts,
  identityUsers,
} from './schema.js';
import { OrgDb, withLookup, type RlsAccess } from './scope.js';
import type { SecretBox } from './secret-box.js';

/** Reads a credential through its reference (an environment variable, a file); `undefined` when it cannot. */
export type CredentialResolver = (ref: CredentialRef) => string | undefined;

export interface PgIdentityOptions {
  /** Encrypts credentials, ID tokens and sign-in attempts. */
  box: SecretBox;
  /** Reads credentials kept as references (connections from the identity file). Absent: such credentials are unset. */
  resolveRef?: CredentialResolver;
}

/** The part of a connection stored in `data`: everything but the credential and the promoted columns. */
type ConnectionData = Pick<
  StoredConnection,
  | 'name'
  | 'issuer'
  | 'clientId'
  | 'clientAuth'
  | 'scopes'
  | 'allowedDomains'
  | 'defaultRole'
  | 'roleMapping'
  | 'trustUnverifiedEmail'
>;

const credentialContext = (orgId: string, id: string, method: string) =>
  `identity_connections/${orgId}/${id}/${method}`;

/**
 * People, memberships and provider connections in the database (ADR-0036, ADR-0038). Connections and memberships are
 * read and written in their organisation's transaction, under row-level security; the lookups sign-in makes before it
 * knows an organisation (connections by email domain, a person by id or by issuer and subject, a person's memberships)
 * each open one narrow exception of migration 0005 and nothing more.
 */
export class PgIdentityDirectory implements IdentityDirectory {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
    private readonly o: PgIdentityOptions,
  ) {}

  private lookup<T>(settings: Record<`app.${string}`, string>, fn: (db: Db) => Promise<T>) {
    return withLookup(this.db, this.access, settings, fn);
  }

  private toConnection(r: typeof identityConnections.$inferSelect): StoredConnection {
    const data = r.data as ConnectionData;
    const c: StoredConnection = {
      id: r.id as ConnectionId,
      orgId: r.orgId as OrgId,
      ...data,
      enabled: r.enabled,
      source: r.source as StoredConnection['source'],
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
    let secret: string | undefined;
    if (r.credentialRef) {
      c.credentialRef = r.credentialRef as CredentialRef;
      secret = this.o.resolveRef?.(c.credentialRef);
    } else if (r.credentialSealed) {
      try {
        secret = this.o.box.open(
          r.credentialSealed,
          credentialContext(r.orgId, r.id, c.clientAuth),
        );
      } catch {
        // Sealed with another key, or damaged: the connection shows as having no credential.
        secret = undefined;
      }
    }
    if (secret !== undefined) {
      if (c.clientAuth === 'client_secret_basic') c.clientSecret = secret;
      else
        try {
          c.privateKeyJwk = JSON.parse(secret) as Record<string, unknown>;
        } catch {
          // Not a JSON Web Key: no credential.
        }
    }
    return c;
  }

  connections(orgId: OrgId): ConnectionRepository {
    const org = requireOrgId(orgId);
    const scope = new OrgDb(this.db, org, this.access);
    const t = identityConnections;
    return {
      list: () =>
        scope.run(async (db) =>
          (
            await db.select().from(t).where(eq(t.orgId, org)).orderBy(asc(t.createdAt), asc(t.seq))
          ).map((r) => this.toConnection(r)),
        ),
      get: (id) =>
        scope.run(async (db) => {
          const [r] = await db
            .select()
            .from(t)
            .where(and(eq(t.orgId, org), eq(t.id, id)));
          return r && this.toConnection(r);
        }),
      put: (c) =>
        scope.run(async (db) => {
          if (c.orgId !== org) throw new Error(`Connection ${c.id} is not of organisation ${org}`);
          if (!isConnectionId(c.id)) throw new Error(`Not a connection id: ${c.id}`);
          const data: ConnectionData = {
            name: c.name,
            issuer: c.issuer,
            clientId: c.clientId,
            clientAuth: c.clientAuth,
            scopes: c.scopes,
            allowedDomains: c.allowedDomains,
            ...(c.defaultRole ? { defaultRole: c.defaultRole } : {}),
            ...(c.roleMapping ? { roleMapping: c.roleMapping } : {}),
            ...(c.trustUnverifiedEmail ? { trustUnverifiedEmail: true } : {}),
          };
          // A credential held by reference is stored as the reference only; any other is stored encrypted.
          let credentialSealed: string | null = null;
          let credentialRef: CredentialRef | null = null;
          if (c.credentialRef) credentialRef = c.credentialRef;
          else {
            const secret =
              c.clientAuth === 'client_secret_basic'
                ? c.clientSecret
                : c.privateKeyJwk && JSON.stringify(c.privateKeyJwk);
            if (secret)
              credentialSealed = this.o.box.seal(
                secret,
                credentialContext(org, c.id, c.clientAuth),
              );
          }
          const row = {
            orgId: org,
            id: c.id,
            source: c.source,
            enabled: c.enabled,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
            data,
            credentialSealed,
            credentialRef,
          };
          // The id is unique across organisations: another organisation's row is neither visible nor updatable here, so
          // the write fails (row-level security on the conflicting row, or the guard below), and nothing is created.
          const done = await db
            .insert(t)
            .values(row)
            .onConflictDoUpdate({
              target: t.id,
              set: {
                source: row.source,
                enabled: row.enabled,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                data: row.data,
                credentialSealed: row.credentialSealed,
                credentialRef: row.credentialRef,
              },
              setWhere: eq(t.orgId, org),
            })
            .returning({ id: t.id });
          if (!done.length) throw new Error(`Connection ${c.id} is taken`);
          const d = identityConnectionDomains;
          await db.delete(d).where(and(eq(d.orgId, org), eq(d.connectionId, c.id)));
          if (c.enabled && c.allowedDomains.length)
            await db.insert(d).values(
              [...new Set(c.allowedDomains.map((x) => x.toLowerCase()))].map((domain) => ({
                domain,
                orgId: org,
                connectionId: c.id,
              })),
            );
        }),
      delete: (id) =>
        scope.run(
          async (db) =>
            (
              await db
                .delete(t)
                .where(and(eq(t.orgId, org), eq(t.id, id)))
                .returning({ id: t.id })
            ).length > 0,
        ),
    };
  }

  async connectionsForDomain(domain: string): Promise<StoredConnection[]> {
    const d = domain.toLowerCase();
    // The one cross-organisation read: which (organisation, connection) pairs take this domain. Each connection is then
    // read in its own organisation's transaction.
    const pairs = await this.lookup({ 'app.identity_domain': d }, (db) =>
      db
        .select({
          orgId: identityConnectionDomains.orgId,
          connectionId: identityConnectionDomains.connectionId,
        })
        .from(identityConnectionDomains)
        .where(eq(identityConnectionDomains.domain, d)),
    );
    const found: StoredConnection[] = [];
    for (const p of pairs) {
      const c = await this.connections(p.orgId as OrgId).get(p.connectionId as ConnectionId);
      if (c?.enabled && c.allowedDomains.includes(d)) found.push(c);
    }
    return found.sort((a, b) =>
      a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1,
    );
  }

  async hasConnections(): Promise<boolean> {
    const rows = await this.lookup({ 'app.identity_domain': '*' }, (db) =>
      db
        .select({ one: sql<number>`1` })
        .from(identityConnectionDomains)
        .limit(1),
    );
    return rows.length > 0;
  }

  /**
   * Removes the connections that came from the server's identity file and are not among `keep`, in every organisation.
   * The identity file is the operator's, so it alone decides which of its connections exist. Returns the ids removed.
   */
  async pruneConfigConnections(keep: readonly string[]): Promise<string[]> {
    const t = identityConnections;
    return this.lookup({ 'app.identity_config': 'prune' }, async (db) =>
      (
        await db
          .delete(t)
          .where(and(eq(t.source, 'config'), keep.length ? notInArray(t.id, [...keep]) : undefined))
          .returning({ id: t.id })
      ).map((r) => r.id),
    );
  }

  static toUser(r: typeof identityUsers.$inferSelect): IdentityUser {
    return {
      id: r.id,
      issuer: r.issuer,
      subject: r.subject,
      name: r.name,
      ...(r.email ? { email: r.email } : {}),
      createdAt: r.createdAt,
      ...(r.lastSignInAt ? { lastSignInAt: r.lastSignInAt } : {}),
    };
  }

  async getUser(id: string): Promise<IdentityUser | undefined> {
    const [r] = await this.lookup({ 'app.user_id': id }, (db) =>
      db.select().from(identityUsers).where(eq(identityUsers.id, id)),
    );
    return r && PgIdentityDirectory.toUser(r);
  }

  async findUser(issuer: string, subject: string): Promise<IdentityUser | undefined> {
    const u = identityUsers;
    const [r] = await this.lookup(
      { 'app.user_issuer': issuer, 'app.user_subject': subject },
      (db) =>
        db
          .select()
          .from(u)
          .where(and(eq(u.issuer, issuer), eq(u.subject, subject))),
    );
    return r && PgIdentityDirectory.toUser(r);
  }

  async putUser(user: IdentityUser): Promise<void> {
    const u = identityUsers;
    const row = {
      id: user.id,
      issuer: user.issuer,
      subject: user.subject,
      name: user.name,
      email: user.email ?? null,
      createdAt: user.createdAt,
      lastSignInAt: user.lastSignInAt ?? null,
    };
    await this.lookup(
      { 'app.user_id': user.id, 'app.user_issuer': user.issuer, 'app.user_subject': user.subject },
      (db) =>
        db
          .insert(u)
          .values(row)
          .onConflictDoUpdate({
            target: u.id,
            set: {
              issuer: row.issuer,
              subject: row.subject,
              name: row.name,
              email: row.email,
              createdAt: row.createdAt,
              lastSignInAt: row.lastSignInAt,
            },
          }),
    );
  }

  async memberships(userId: string): Promise<OrgMembership[]> {
    const m = identityMemberships;
    const rows = await this.lookup({ 'app.user_id': userId }, (db) =>
      db
        .select({ orgId: m.orgId, roles: m.roles })
        .from(m)
        .where(eq(m.userId, userId))
        .orderBy(asc(m.seq)),
    );
    return rows.map((r) => ({ orgId: r.orgId as OrgId, roles: r.roles as OrgRole[] }));
  }

  async setMembership(userId: string, orgId: OrgId, roles: readonly OrgRole[]): Promise<void> {
    const org = requireOrgId(orgId);
    const m = identityMemberships;
    await new OrgDb(this.db, org, this.access).run(async (db) => {
      if (!roles.length) {
        await db.delete(m).where(and(eq(m.orgId, org), eq(m.userId, userId)));
        return;
      }
      await db
        .insert(m)
        .values({ orgId: org, userId, roles: [...roles] })
        .onConflictDoUpdate({ target: [m.orgId, m.userId], set: { roles: [...roles] } });
    });
  }

  async members(orgId: OrgId): Promise<OrgMember[]> {
    const org = requireOrgId(orgId);
    const m = identityMemberships;
    const rows = await new OrgDb(this.db, org, this.access).run((db) =>
      db
        .select({ userId: m.userId, roles: m.roles })
        .from(m)
        .where(eq(m.orgId, org))
        .orderBy(asc(m.seq)),
    );
    // A person's record is read by id, the one lookup the users table allows.
    const found: OrgMember[] = [];
    for (const r of rows) {
      const user = await this.getUser(r.userId);
      if (user) found.push({ user, roles: r.roles as OrgRole[] });
    }
    return found;
  }
}

/** A session use moves `last_seen_at` only once it is this far behind: a tenth of the idle time, at most 30 seconds. */
const touchAfter = (idleMs: number) => Math.min(30_000, Math.floor(idleMs / 10));

/**
 * Sign-in sessions in the database, shared by every replica of the server and kept across restarts. A session is stored
 * under the digest of its cookie value; the provider's ID token is encrypted.
 */
export class PgSessionStorage implements SessionStorage {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
    private readonly box: SecretBox,
  ) {}

  private byKey<T>(key: string, fn: (db: Db) => Promise<T>) {
    return withLookup(this.db, this.access, { 'app.session_key': key }, fn);
  }

  async create(s: StoredSession): Promise<void> {
    await this.byKey(s.key, (db) =>
      db.insert(identitySessions).values({
        key: s.key,
        userId: s.userId,
        orgId: s.orgId,
        connectionId: s.connectionId,
        idTokenSealed: s.idToken ? this.box.seal(s.idToken, `identity_sessions/${s.key}`) : null,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        lastSeenAt: s.lastSeenAt,
        idleMs: s.idleMs,
      }),
    );
  }

  async use(key: string, now: number): Promise<StoredSession | undefined> {
    const r = await this.byKey(key, (db) => this.touch(db, key, now));
    return r && this.toStored(r);
  }

  /**
   * The session, and the person it is for with their memberships, in one transaction (issue #91): a request made with
   * a session cookie needs all three, and asking for each in a transaction of its own took three. Reading the session
   * names its person for the rest of the transaction (`app.user_id`, as `getUser` and `memberships` would), so the
   * person's row and memberships are visible to the next statement and nothing else is.
   */
  async useWithPerson(
    key: string,
    now: number,
  ): Promise<
    { session: StoredSession; user?: IdentityUser; memberships: OrgMembership[] } | undefined
  > {
    const r = await this.byKey(key, async (db) => {
      const row = await this.touch(db, key, now, true);
      if (!row) return undefined;
      const u = identityUsers;
      const m = identityMemberships;
      const rows = await db
        .select({ user: u, orgId: m.orgId, roles: m.roles })
        .from(u)
        .leftJoin(m, eq(m.userId, u.id))
        .where(eq(u.id, row.userId))
        .orderBy(asc(m.seq));
      return { row, rows };
    });
    if (!r) return undefined;
    const first = r.rows[0];
    return {
      session: this.toStored(r.row),
      ...(first ? { user: PgIdentityDirectory.toUser(first.user) } : {}),
      memberships: r.rows.flatMap((x) =>
        x.orgId ? [{ orgId: x.orgId as OrgId, roles: x.roles as OrgRole[] }] : [],
      ),
    };
  }

  /**
   * Reads the live session under `key` and records its use; an ended one is removed. With `person`, the read also names
   * the session's person for the rest of the transaction.
   */
  private async touch(
    db: Db,
    key: string,
    now: number,
    person = false,
  ): Promise<typeof identitySessions.$inferSelect | undefined> {
    const t = identitySessions;
    const [found] = person
      ? (
          await db
            .select({ row: t, named: sql<string>`set_config('app.user_id', ${t.userId}, true)` })
            .from(t)
            .where(eq(t.key, key))
        ).map((x) => x.row)
      : await db.select().from(t).where(eq(t.key, key));
    const row = found;
    if (!row) return undefined;
    if (sessionEnded(row, now)) {
      await db.delete(t).where(eq(t.key, key));
      return undefined;
    }
    if (now - row.lastSeenAt >= touchAfter(row.idleMs)) {
      // Never backwards: another replica may have recorded a later use.
      await db
        .update(t)
        .set({ lastSeenAt: now })
        .where(and(eq(t.key, key), lt(t.lastSeenAt, now)));
      row.lastSeenAt = Math.max(row.lastSeenAt, now);
    }
    return row;
  }

  private toStored(r: typeof identitySessions.$inferSelect): StoredSession {
    let idToken: string | undefined;
    if (r.idTokenSealed)
      try {
        idToken = this.box.open(r.idTokenSealed, `identity_sessions/${r.key}`);
      } catch {
        idToken = undefined; // the session stands; only logout at the provider loses its hint
      }
    return {
      key: r.key,
      userId: r.userId,
      orgId: r.orgId as OrgId,
      connectionId: r.connectionId as ConnectionId,
      ...(idToken ? { idToken } : {}),
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      lastSeenAt: r.lastSeenAt,
      idleMs: r.idleMs,
    };
  }

  async delete(key: string): Promise<void> {
    await this.byKey(key, (db) => db.delete(identitySessions).where(eq(identitySessions.key, key)));
  }

  async deleteForUser(userId: string): Promise<void> {
    await withLookup(this.db, this.access, { 'app.user_id': userId }, (db) =>
      db.delete(identitySessions).where(eq(identitySessions.userId, userId)),
    );
  }

  async sweep(now: number): Promise<number> {
    const t = identitySessions;
    return withLookup(
      this.db,
      this.access,
      { 'app.identity_sweep': String(Math.floor(now)) },
      async (db) =>
        (
          await db
            .delete(t)
            .where(or(sql`${t.expiresAt} <= ${now}`, sql`${t.lastSeenAt} + ${t.idleMs} <= ${now}`))
            .returning({ key: t.key })
        ).length,
    );
  }
}

/** Sign-in attempts in the database: an attempt started on one replica is finished on whichever the provider returns to. */
export class PgSignInAttemptStorage implements SignInAttemptStorage {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
    private readonly box: SecretBox,
  ) {}

  async put(key: string, a: StoredSignInAttempt, now: number, max: number): Promise<boolean> {
    const t = identitySignInAttempts;
    const { expiresAt, ...held } = a;
    return withLookup(
      this.db,
      this.access,
      { 'app.attempt_key': key, 'app.identity_attempts': 'count' },
      async (db) => {
        const [open] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(t)
          .where(gt(t.expiresAt, now));
        if (Number(open?.n ?? 0) >= max) return false;
        await db.insert(t).values({
          key,
          sealed: this.box.seal(JSON.stringify(held), `identity_sign_in_attempts/${key}`),
          expiresAt,
        });
        return true;
      },
    );
  }

  async take(key: string, now: number): Promise<StoredSignInAttempt | undefined> {
    const t = identitySignInAttempts;
    // Deleting is the taking: two replicas racing for one attempt cannot both get it.
    const [row] = await withLookup(this.db, this.access, { 'app.attempt_key': key }, (db) =>
      db.delete(t).where(eq(t.key, key)).returning(),
    );
    if (!row || now >= row.expiresAt) return undefined;
    try {
      const held = JSON.parse(this.box.open(row.sealed, `identity_sign_in_attempts/${key}`));
      return { ...held, expiresAt: row.expiresAt } as StoredSignInAttempt;
    } catch {
      return undefined;
    }
  }

  async sweep(now: number): Promise<number> {
    const t = identitySignInAttempts;
    return withLookup(
      this.db,
      this.access,
      { 'app.identity_sweep': String(Math.floor(now)) },
      async (db) =>
        (
          await db
            .delete(t)
            .where(sql`${t.expiresAt} <= ${now}`)
            .returning({ key: t.key })
        ).length,
    );
  }
}

/** Everything identity keeps in one database. */
export interface PgIdentity {
  directory: PgIdentityDirectory;
  sessions: PgSessionStorage;
  attempts: PgSignInAttemptStorage;
}

export function pgIdentity(db: Db, access: RlsAccess, o: PgIdentityOptions): PgIdentity {
  return {
    directory: new PgIdentityDirectory(db, access, o),
    sessions: new PgSessionStorage(db, access, o.box),
    attempts: new PgSignInAttemptStorage(db, access, o.box),
  };
}
