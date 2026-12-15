import type { OrgId } from '@kramahq/contract';
import { DomainError, type Engine, type Ports } from '@kramahq/engine';
import type { AgentDirectory } from './tools.js';

/** One organisation's use cases and ports: everything the orchestrator does for a run goes through the run's own. */
export interface OrgContext {
  orgId: OrgId;
  engine: Engine;
  ports: Ports;
  /** The agent definitions and pack files of the organisation. */
  directory: AgentDirectory;
}

/** The way to an organisation's engine and ports. Throws `org_unavailable` for one this server does not hold. */
export type OrgResolver = (orgId: OrgId) => OrgContext;

/** What the orchestrator parts take: either the way to every organisation, or the one engine and ports of a single organisation. */
export type OrgAccess =
  | { forOrg: OrgResolver; engine?: undefined; ports?: undefined; directory?: undefined }
  | { forOrg?: undefined; engine: Engine; ports: Ports; directory: AgentDirectory };

/** A resolver over a single organisation's engine and ports (tests, and a deployment with one organisation). */
export function singleOrgResolver(
  engine: Engine,
  ports: Ports,
  directory: AgentDirectory,
): OrgResolver {
  return (orgId) => {
    if (orgId !== ports.orgId)
      throw new DomainError(
        'org_unavailable',
        `This orchestrator acts for organisation ${ports.orgId}, not ${orgId}`,
        { orgId },
      );
    return { orgId, engine, ports, directory };
  };
}

/** The resolver an options object stands for. */
export function resolverOf(o: OrgAccess): OrgResolver {
  if (o.forOrg) return o.forOrg;
  return singleOrgResolver(o.engine, o.ports, o.directory);
}
