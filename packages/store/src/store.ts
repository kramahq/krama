import { ORG_LOCAL, type OrgId } from '@kramahq/contract';
import type { OrgScoped, Store, TenantStore } from '@kramahq/engine';
import type { PgAuditLedger, PgAuditLedgers } from './audit.js';
import type { Db } from './db.js';
import {
  PgArtifactCatalog,
  PgAudit,
  PgDecisions,
  PgJobs,
  PgJobsAcrossOrgs,
  PgMemory,
  PgCounters,
  PgOrganizations,
  PgProjects,
  PgQuotas,
  PgRuns,
  PgSchedules,
  PgSteps,
  PgUsage,
} from './repos.js';
import { OrgDb, type RlsAccess } from './scope.js';

/**
 * One organisation's `Store` over a Drizzle database (get it from `PgTenantStore.forOrg`). A transaction hands the
 * callback a `Store` bound to that transaction, still of the same organisation.
 */
export class PgStore implements Store {
  readonly orgId: OrgId;
  readonly runs: PgRuns;
  readonly decisions: PgDecisions;
  readonly steps: PgSteps;
  readonly artifacts: PgArtifactCatalog;
  readonly projects: PgProjects;
  readonly audit: PgAudit;
  readonly usage: PgUsage;
  readonly schedules: PgSchedules;
  readonly jobs: PgJobs;
  readonly quotas: PgQuotas;
  readonly counters: PgCounters;
  readonly ledger: PgAuditLedger | undefined;

  constructor(
    private readonly scope: OrgDb,
    ledger?: PgAuditLedger,
  ) {
    this.orgId = scope.orgId;
    this.ledger = ledger;
    this.runs = new PgRuns(scope);
    this.decisions = new PgDecisions(scope);
    this.steps = new PgSteps(scope);
    this.artifacts = new PgArtifactCatalog(scope);
    this.projects = new PgProjects(scope);
    this.audit = new PgAudit(scope);
    this.usage = new PgUsage(scope);
    this.schedules = new PgSchedules(scope);
    this.jobs = new PgJobs(scope);
    this.quotas = new PgQuotas(scope);
    this.counters = new PgCounters(scope);
  }

  /**
   * Nested calls become savepoints; an error anywhere rolls the whole transaction back. The store's ledger joins it:
   * records written inside commit or roll back with the change, and subscribers hear of them after the outermost commit.
   */
  async transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T> {
    const outer = this.ledger?.pending;
    // Each transaction (a savepoint when nested) holds its own notifications, so a nested one that rolls back takes
    // its announcements with it; a successful one hands them to the transaction around it.
    const mine: (() => void)[] = [];
    const out = await this.scope.transaction((_db, scope) =>
      fn(new PgStore(scope, this.ledger?.bind(scope, mine))),
    );
    if (outer) outer.push(...mine);
    else for (const notify of mine) notify();
    return out;
  }
}

/**
 * The root of storage on one database (ADR-0036): the organisations it holds and the store of each. `forOrg` hands out
 * a store that sees that organisation's rows only, enforced twice: each statement names the organisation, and row-level
 * security on the tables shows a transaction only the rows of the organisation it set (`app.org_id`).
 */
export class PgTenantStore implements TenantStore {
  readonly organizations: PgOrganizations;
  readonly allOrgJobs: PgJobsAcrossOrgs;

  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
    private readonly ledgers?: PgAuditLedgers,
  ) {
    this.organizations = new PgOrganizations(db);
    this.allOrgJobs = new PgJobsAcrossOrgs(db, access);
  }

  forOrg(orgId: OrgId): PgStore {
    const scope = new OrgDb(this.db, orgId, this.access);
    return new PgStore(scope, this.ledgers?.forOrg(scope.orgId));
  }

  /** The same stores without the audit ledger, for when the ledger lives in another database and cannot join a transaction. */
  withoutLedger(): PgTenantStore {
    return new PgTenantStore(this.db, this.access);
  }

  /** The store of the built-in organisation of a local install. */
  local(): PgStore {
    return this.forOrg(ORG_LOCAL);
  }
}

/** The memory records of every organisation; `forOrg` sees one organisation's. */
export class PgMemories implements OrgScoped<PgMemory> {
  constructor(
    private readonly db: Db,
    private readonly access: RlsAccess,
  ) {}
  forOrg(orgId: OrgId): PgMemory {
    return new PgMemory(new OrgDb(this.db, orgId, this.access));
  }
}
