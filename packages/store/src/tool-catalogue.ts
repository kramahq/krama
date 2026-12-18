import type { OrgId } from '@kramahq/contract';
import {
  requireOrgId,
  type ToolCatalogueRepo,
  type ToolCatalogueRow,
  type ToolCatalogueStorage,
} from '@kramahq/engine';
import { and, asc, eq } from 'drizzle-orm';
import type { Db } from './db.js';
import { toolCatalogue } from './schema.js';
import { OrgDb, type RlsAccess } from './scope.js';

/**
 * An organisation's tool catalogue in the database: read and written in the organisation's own transaction under forced
 * row-level security, like every tenant table.
 */
export class PgToolCatalogueStore implements ToolCatalogueStorage {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
  ) {}

  forOrg(orgId: OrgId): ToolCatalogueRepo {
    const org = requireOrgId(orgId);
    const scope = new OrgDb(this.db, org, this.access);
    const t = toolCatalogue;
    const mine = (id: string) => and(eq(t.orgId, org), eq(t.id, id));
    const rowOf = (r: typeof toolCatalogue.$inferSelect): ToolCatalogueRow => ({
      ...(r.data as Omit<ToolCatalogueRow, 'id' | 'updatedAt'>),
      id: r.id,
      updatedAt: r.updatedAt,
    });
    return {
      list: () =>
        scope.run(async (db) =>
          (await db.select().from(t).where(eq(t.orgId, org)).orderBy(asc(t.id))).map(rowOf),
        ),
      get: (id) =>
        scope.run(async (db) => {
          const [row] = await db.select().from(t).where(mine(id));
          return row && rowOf(row);
        }),
      put: (row) =>
        scope.run(async (db) => {
          const { id, updatedAt, ...data } = row;
          await db
            .insert(t)
            .values({ orgId: org, id, data, updatedAt })
            .onConflictDoUpdate({ target: [t.orgId, t.id], set: { data, updatedAt } });
        }),
      delete: (id) =>
        scope.run(async (db) => {
          const gone = await db.delete(t).where(mine(id)).returning({ id: t.id });
          return gone.length > 0;
        }),
    };
  }
}
