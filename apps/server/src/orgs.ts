import { ORG_LOCAL, type OrgId, type Organization } from '@kramahq/contract';
import { LOCAL_ORGANIZATION, type OrganizationRepository } from '@kramahq/engine';

/** An organisation repository that can also add one (the database's). */
export interface WritableOrganizations extends OrganizationRepository {
  add(org: Organization): Promise<Organization>;
}

/**
 * The organisations this server holds, known without waiting for the database: the adapters outside it (files, mirrors,
 * packs, the transcript) make a place for an organisation the first time it is asked for, and only for one in here, so a
 * made-up organisation id can never make a directory or reach another's. `org_local` is always there.
 *
 * Whoever creates an organisation (identity, the first sign-in of its members) calls `add`; one created by another
 * process on the same database is picked up by `ensure`, which asks the database when the set does not have it.
 */
export class OrgRegistry {
  private readonly ids = new Set<OrgId>([ORG_LOCAL]);

  constructor(private readonly repo: WritableOrganizations) {}

  /** Reads the organisations the database holds. */
  async load(): Promise<void> {
    await this.repo.add(LOCAL_ORGANIZATION);
    for (const o of await this.repo.list()) this.ids.add(o.id);
  }

  /** The organisation with this id, as the database holds it. */
  get(orgId: OrgId): Promise<Organization | undefined> {
    return this.repo.get(orgId);
  }

  has(orgId: OrgId): boolean {
    return this.ids.has(orgId);
  }

  list(): OrgId[] {
    return [...this.ids];
  }

  /** Adds an organisation (or finds the one with that id) and makes it known. */
  async add(org: Organization): Promise<Organization> {
    const stored = await this.repo.add(org);
    this.ids.add(stored.id);
    return stored;
  }

  /** Whether the server holds this organisation, asking the database when it was not known yet. */
  async ensure(orgId: OrgId): Promise<boolean> {
    if (this.ids.has(orgId)) return true;
    if (!(await this.repo.get(orgId))) return false;
    this.ids.add(orgId);
    return true;
  }
}
