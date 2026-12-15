import { ORG_LOCAL, type OrgId, type Organization } from '@kramahq/contract';
import { DomainError } from '../domain/errors.js';
import { LOCAL_ORGANIZATION, requireOrgId } from '../domain/organization.js';
import type {
  Job,
  JobQueue,
  OrgScoped,
  OrganizationRepository,
  Ports,
  Store,
  TenantPorts,
  TenantStore,
} from '../ports/index.js';

/** The ports of `TenantPorts` that hold no tenant data: one organisation's `Ports` shares them with every other. */
const SHARED = [
  'clock',
  'ids',
  'notifier',
  'secrets',
  'gateway',
  'executor',
  'workItems',
  'backends',
  'graphs',
  'agents',
  'fireTimes',
] as const satisfies readonly (keyof TenantPorts)[];

/**
 * One organisation's ports: each tenant-data port is the root's view of that organisation. The shared ports are read
 * from (and set on) the root, so one wired after this is called (the executor, say) is seen here too.
 */
export function portsForOrg(root: TenantPorts, orgId: OrgId): Ports {
  const id = requireOrgId(orgId);
  const scoped: Record<string, unknown> = {
    orgId: id,
    store: root.store.forOrg(id),
    events: root.events.forOrg(id),
    artifacts: root.artifacts.forOrg(id),
    packs: root.packs.forOrg(id),
    ...(root.memory ? { memory: root.memory.forOrg(id) } : {}),
    ...(root.ledger ? { ledger: root.ledger.forOrg(id) } : {}),
    ...(root.auditBlobs ? { auditBlobs: root.auditBlobs.forOrg(id) } : {}),
    ...(root.transcript ? { transcript: root.transcript.forOrg(id) } : {}),
  };
  const shared = root as unknown as Record<string, unknown>;
  for (const key of SHARED)
    Object.defineProperty(scoped, key, {
      enumerable: true,
      // A test may take a shared port away from one organisation's view (`delete ports.fireTimes`).
      configurable: true,
      get: () => shared[key],
      set: (v: unknown) => {
        shared[key] = v;
      },
    });
  return scoped as unknown as Ports;
}

/**
 * The root of a port whose adapter holds the data of one organisation only. It hands out `value` for that organisation
 * and refuses every other, so it can never show one organisation's data to another. Used for the adapters that do not yet
 * keep an organisation on their rows (the next step after M13.0a); a local install has only `org_local`.
 */
export function singleOrg<T>(value: T, orgId: OrgId = ORG_LOCAL): OrgScoped<T> {
  const only = requireOrgId(orgId);
  return {
    forOrg(asked: OrgId): T {
      const id = requireOrgId(asked);
      if (id !== only)
        throw new DomainError(
          'org_unavailable',
          `This deployment holds only organisation ${only}, not ${id}`,
          { orgId: id },
        );
      return value;
    },
  };
}

/** An organisation repository that holds the given organisations and nothing else (by default, `org_local`). */
export function fixedOrganizations(
  orgs: readonly Organization[] = [LOCAL_ORGANIZATION],
): OrganizationRepository {
  return {
    get: async (id) => orgs.find((o) => o.id === id),
    list: async () => [...orgs],
  };
}

/** A `TenantStore` over a store that holds one organisation's data (see `singleOrg`). */
export function singleOrgStore(store: Store, org: Organization = LOCAL_ORGANIZATION): TenantStore {
  return { ...singleOrg(store, org.id), organizations: fixedOrganizations([org]) };
}

/**
 * The timer loop's view of every organisation's job queue. A claimed job carries the organisation it came from
 * (`job.orgId`), so its handler acts there; completing or failing it goes back to that organisation's queue. Nothing
 * here reads a queue without naming its organisation.
 */
export function jobsAcrossOrgs(
  store: TenantStore,
): Pick<JobQueue, 'claimDue' | 'complete' | 'fail'> {
  const owner = new Map<string, OrgId>();
  const queueOf = (id: string): JobQueue | undefined => {
    const org = owner.get(id);
    if (!org) return undefined;
    owner.delete(id);
    return store.forOrg(org).jobs;
  };
  return {
    async claimDue(now, limit, leaseMs) {
      const out: Job[] = [];
      for (const org of await store.organizations.list()) {
        if (out.length >= limit) break;
        const jobs = store.forOrg(org.id).jobs;
        if (!jobs) continue;
        for (const job of await jobs.claimDue(now, limit - out.length, leaseMs)) {
          owner.set(job.id, org.id);
          out.push({ ...job, orgId: org.id });
        }
      }
      return out;
    },
    async complete(id) {
      await queueOf(id)?.complete(id);
    },
    async fail(id, error, retryAt) {
      await queueOf(id)?.fail(id, error, retryAt);
    },
  };
}
