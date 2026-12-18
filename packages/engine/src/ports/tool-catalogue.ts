import type { OrgId, ToolApproval, ToolDefinition, ToolStatus } from '@kramahq/contract';

// ---- The tool catalogue's storage ------------------------------------------------------------------------------------
//
// What one organisation decided about a tool, and the description of each tool it added itself. The tools that ship with
// Krama are not stored: they are the same for everyone, and a row here is only this organisation's decision about one.

export interface ToolCatalogueRow {
  id: string;
  /** The latest description of a tool this organisation added. Absent for a tool that ships with Krama. */
  definition?: ToolDefinition;
  status: ToolStatus;
  /** The description that was allowed: what is copied into agents until someone allows a newer one. */
  pinned?: ToolDefinition;
  /** `ask`: the organisation wants a person asked even for a tool that only reads. */
  approval?: ToolApproval;
  addedBy?: string;
  allowedBy?: string;
  allowedAt?: string;
  updatedAt: string;
}

/** One organisation's rows. */
export interface ToolCatalogueRepo {
  list(): Promise<ToolCatalogueRow[]>;
  get(id: string): Promise<ToolCatalogueRow | undefined>;
  /** Writes the row, replacing the one of that id. */
  put(row: ToolCatalogueRow): Promise<void>;
  delete(id: string): Promise<boolean>;
}

export interface ToolCatalogueStorage {
  forOrg(orgId: OrgId): ToolCatalogueRepo;
}

/** Kept in memory: for tests and for anything that needs no database. Each organisation has its own rows. */
export class MemoryToolCatalogueStorage implements ToolCatalogueStorage {
  private readonly orgs = new Map<string, Map<string, ToolCatalogueRow>>();

  forOrg(orgId: OrgId): ToolCatalogueRepo {
    let rows = this.orgs.get(orgId);
    if (!rows) this.orgs.set(orgId, (rows = new Map()));
    const mine = rows;
    return {
      list: async () =>
        [...mine.values()].map((r) => structuredClone(r)).sort((a, b) => a.id.localeCompare(b.id)),
      get: async (id) => {
        const r = mine.get(id);
        return r && structuredClone(r);
      },
      put: async (row) => {
        mine.set(row.id, structuredClone(row));
      },
      delete: async (id) => mine.delete(id),
    };
  }
}
