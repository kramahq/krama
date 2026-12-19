import type { OrgId } from '@kramahq/contract';
import {
  DEFAULT_ORG_SECRET_SETTINGS,
  OrgSecretExists,
  orgSecretKey,
  requireOrgId,
  type OrgSecretKind,
  type OrgSecretLocation,
  type OrgSecretRecord,
  type OrgSecretRepo,
  type OrgSecretSettings,
  type OrgSecretsStorage,
} from '@kramahq/engine';
import { and, asc, eq } from 'drizzle-orm';
import type { Db } from './db.js';
import { orgSecretSettings, orgSecrets } from './schema.js';
import { OrgDb, type RlsAccess } from './scope.js';
import type { SecretBox } from './secret-box.js';

/**
 * What a sealed value is bound to: the table, the organisation and the secret's key. A value copied into another row, or
 * another organisation, fails to open (its key also differs: see `orgSecretBox`).
 */
export const secretContext = (orgId: string, key: string) => `org_secrets:${orgId}:${key}`;
export const tokenContext = (orgId: string) => `org_secret_settings:${orgId}:vault-token`;

const recordOf = (r: typeof orgSecrets.$inferSelect): OrgSecretRecord => ({
  orgId: r.orgId as OrgId,
  name: r.name,
  key: r.key,
  kind: r.kind as OrgSecretKind,
  description: r.description,
  ...(r.provider ? { provider: r.provider } : {}),
  ...(r.env ? { env: r.env } : {}),
  location: r.location as OrgSecretLocation,
  createdBy: r.createdBy,
  createdAt: r.createdAt,
  updatedBy: r.updatedBy,
  updatedAt: r.updatedAt,
  ...(r.lastUsedAt ? { lastUsedAt: r.lastUsedAt } : {}),
  ...(r.lastUsedRunId ? { lastUsedRunId: r.lastUsedRunId } : {}),
});

/**
 * An organisation's secrets in the database (ADR-0036). Read and written in the organisation's own transaction under
 * forced row-level security. A value is sealed with AES-256-GCM under `boxFor(orgId)` (a key derived for that
 * organisation from the deployment's key) and bound to its organisation and key, and is opened in one place only:
 * `open`. Nothing else here returns one.
 */
export class PgOrgSecretStore implements OrgSecretsStorage {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
    private readonly boxFor: (orgId: OrgId) => SecretBox,
  ) {}

  forOrg(orgId: OrgId): OrgSecretRepo {
    const org = requireOrgId(orgId);
    const scope = new OrgDb(this.db, org, this.access);
    const box = this.boxFor(org);
    const t = orgSecrets;
    const mine = (key: string) => and(eq(t.orgId, org), eq(t.key, key));
    return {
      list: () =>
        scope.run(async (db) =>
          (await db.select().from(t).where(eq(t.orgId, org)).orderBy(asc(t.key))).map(recordOf),
        ),
      get: (name) =>
        scope.run(async (db) => {
          const [row] = await db
            .select()
            .from(t)
            .where(mine(orgSecretKey(name)));
          return row && recordOf(row);
        }),
      create: (r, value) =>
        scope.run(async (db) => {
          if (r.orgId !== org) throw new Error(`Secret ${r.name} is not of organisation ${org}`);
          const key = orgSecretKey(r.name);
          const [row] = await db
            .insert(t)
            .values({
              orgId: org,
              key,
              name: r.name,
              kind: r.kind,
              description: r.description,
              provider: r.provider ?? null,
              env: r.env ?? null,
              location: r.location,
              sealed:
                r.location === 'internal' && value !== undefined
                  ? box.seal(value, secretContext(org, key))
                  : null,
              createdBy: r.createdBy,
              createdAt: r.createdAt,
              updatedBy: r.updatedBy,
              updatedAt: r.updatedAt,
            })
            .onConflictDoNothing()
            .returning();
          if (!row) throw new OrgSecretExists(r.name);
          return recordOf(row);
        }),
      update: (name, p) =>
        scope.run(async (db) => {
          const key = orgSecretKey(name);
          const [held] = await db.select().from(t).where(mine(key)).for('update');
          if (!held) return undefined;
          const location = p.location ?? (held.location as OrgSecretLocation);
          const set: Partial<typeof orgSecrets.$inferInsert> = {
            updatedBy: p.by,
            updatedAt: p.at,
            location,
          };
          if (p.kind) set.kind = p.kind;
          if (p.description !== undefined) set.description = p.description;
          if (location === 'vault') set.sealed = null;
          else if (p.value !== undefined) set.sealed = box.seal(p.value, secretContext(org, key));
          const [row] = await db.update(t).set(set).where(mine(key)).returning();
          return row && recordOf(row);
        }),
      delete: (name) =>
        scope.run(async (db) => {
          const gone = await db
            .delete(t)
            .where(mine(orgSecretKey(name)))
            .returning({ k: t.key });
          return gone.length > 0;
        }),
      open: (name) =>
        scope.run(async (db) => {
          const key = orgSecretKey(name);
          const [row] = await db.select().from(t).where(mine(key));
          if (!row) return undefined;
          return {
            record: recordOf(row),
            ...(row.sealed ? { value: box.open(row.sealed, secretContext(org, key)) } : {}),
          };
        }),
      markUsed: (name, at, runId) =>
        scope.run(async (db) => {
          await db
            .update(t)
            .set({ lastUsedAt: at, lastUsedRunId: runId ?? null })
            .where(mine(orgSecretKey(name)));
        }),
      settings: () =>
        scope.run(async (db) => {
          const [row] = await db
            .select()
            .from(orgSecretSettings)
            .where(eq(orgSecretSettings.orgId, org));
          return { ...DEFAULT_ORG_SECRET_SETTINGS, ...((row?.data as OrgSecretSettings) ?? {}) };
        }),
      putSettings: (s, token) =>
        scope.run(async (db) => {
          const data = s as unknown as Record<string, unknown>;
          const sealedToken =
            token === undefined
              ? undefined
              : token === null
                ? null
                : box.seal(token, tokenContext(org));
          await db
            .insert(orgSecretSettings)
            .values({ orgId: org, data, sealedToken: sealedToken ?? null })
            .onConflictDoUpdate({
              target: orgSecretSettings.orgId,
              set: { data, ...(sealedToken === undefined ? {} : { sealedToken }) },
            });
        }),
      openToken: () =>
        scope.run(async (db) => {
          const [row] = await db
            .select({ s: orgSecretSettings.sealedToken })
            .from(orgSecretSettings)
            .where(eq(orgSecretSettings.orgId, org));
          return row?.s ? box.open(row.s, tokenContext(org)) : undefined;
        }),
    };
  }
}
