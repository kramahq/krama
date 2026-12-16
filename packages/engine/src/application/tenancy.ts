import { ORG_LOCAL, type OrgId, type Organization } from '@kramahq/contract';
import { DomainError } from '../domain/errors.js';
import { LOCAL_ORGANIZATION, requireOrgId } from '../domain/organization.js';
import type {
  Job,
  JobQueue,
  JobsAcrossOrgs,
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
  'placement',
  'packSandbox',
  'agents',
  // Where the runners are: one registry for the whole server, read by every organisation's engine (each hears only its own).
  'runners',
  // Whether a hosted sandbox may stand in for a person's machine; asked with the organisation it is for.
  'hostedFallback',
  // Holds no files itself: it asks the runner that does, for the organisation it was built for (and fails closed for others).
  'workspaces',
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
    ...(root.sandboxes ? { sandboxes: root.sandboxes.forOrg(id) } : {}),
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

/**
 * The root of a port whose adapter keeps each organisation's data in a place of its own (a directory, a key prefix, a
 * mirror): `make` builds the view of one organisation, once, the first time it is asked for. The organisation id is
 * checked before anything is made, so it can name no path outside its own. With `known`, an organisation the server does
 * not hold is refused with `org_unavailable` instead of getting a place made for it.
 */
export function perOrg<T>(
  make: (orgId: OrgId) => T,
  options: { known?: (orgId: OrgId) => boolean } = {},
): OrgScoped<T> {
  const views = new Map<OrgId, T>();
  return {
    forOrg(asked: OrgId): T {
      const id = requireOrgId(asked);
      let view = views.get(id);
      if (view === undefined) {
        if (options.known && !options.known(id))
          throw new DomainError('org_unavailable', `This server does not know organisation ${id}`, {
            orgId: id,
          });
        view = make(id);
        views.set(id, view);
      }
      return view;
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
 * here reads a queue without naming its organisation. A store that can claim across organisations itself
 * (`TenantStore.allOrgJobs`) does so; otherwise each organisation's queue is asked in turn, starting with a different
 * one each time so that none is always last.
 */
export function jobsAcrossOrgs(store: TenantStore): JobsAcrossOrgs {
  if (store.allOrgJobs) return store.allOrgJobs;
  // Which organisation holds a claimed job, until it is completed or failed. An entry whose lease has lapsed is dropped:
  // the job may have been claimed again elsewhere, and finishing a lapsed claim changes nothing.
  const owner = new Map<string, { orgId: OrgId; leaseUntil: string }>();
  let start = 0;
  const queueOf = (id: string): JobQueue | undefined => {
    const held = owner.get(id);
    if (!held) return undefined;
    owner.delete(id);
    return store.forOrg(held.orgId).jobs;
  };
  return {
    async claimDue(now, limit, leaseMs) {
      const t = now.toISOString();
      for (const [id, held] of owner) if (held.leaseUntil <= t) owner.delete(id);
      const out: Job[] = [];
      const orgs = await store.organizations.list();
      const first = orgs.length ? start++ % orgs.length : 0;
      for (const org of [...orgs.slice(first), ...orgs.slice(0, first)]) {
        if (out.length >= limit) break;
        const jobs = store.forOrg(org.id).jobs;
        if (!jobs) continue;
        for (const job of await jobs.claimDue(now, limit - out.length, leaseMs)) {
          owner.set(job.id, {
            orgId: org.id,
            leaseUntil: job.leaseUntil ?? new Date(now.getTime() + leaseMs).toISOString(),
          });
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
