import {
  isOrgId,
  roleIncludes,
  type OrgId,
  type OrgUsage,
  type SetQuotas,
} from '@kramahq/contract';
import { rolesIn } from '@kramahq/engine';
import { actorOf } from './work.js';
import type { ApiContext, ApiRequest, Handlers } from './context.js';
import type { Principal } from './auth.js';
import { ApiProblem } from './problems.js';

/**
 * Whether a principal may set organisations' limits: the local token (it stands for the person who runs this server), or
 * someone the operator named (`platformAdmins` in the policy, by id or email address).
 */
export function isPlatformAdmin(p: Principal, named: readonly string[]): boolean {
  if (p.permissions.includes('*')) return true;
  return named.includes(p.id) || (p.email !== undefined && named.includes(p.email));
}

export const isOrgAdmin = (p: Principal, orgId: OrgId): boolean =>
  rolesIn(p, orgId).some((r) => roleIncludes(r, 'admin'));

/** The organisation a path names: one this server holds, or a plain not-found (so it cannot be probed for). */
async function orgOfPath(req: ApiRequest): Promise<OrgId> {
  const id = req.params['orgId'];
  if (!isOrgId(id) || !(await req.ctx.krama.orgs.ensure(id)))
    throw new ApiProblem('not_found', 'That organisation does not exist');
  return id;
}

async function present(ctx: ApiContext, orgId: OrgId, canEdit: boolean): Promise<OrgUsage> {
  const { krama } = ctx;
  const usage = await krama.forOrg(orgId).quotas.usage(krama.runners.hub.connectedCount(orgId));
  return { ...usage, canEdit };
}

/** The usage and limits of an organisation (ADR-0036): its administrators read them, platform administrators set them. */
export function quotaHandlers(): Handlers {
  return {
    getOrgUsage: async (req) => {
      const orgId = await orgOfPath(req);
      const platform = isPlatformAdmin(req.principal, req.ctx.config.policy.platformAdmins);
      if (!platform && !isOrgAdmin(req.principal, orgId))
        throw new ApiProblem(
          'forbidden',
          'Only an administrator of the organisation can see its usage',
        );
      return present(req.ctx, orgId, platform);
    },
    setOrgQuotas: async (req) => {
      const orgId = await orgOfPath(req);
      if (!isPlatformAdmin(req.principal, req.ctx.config.policy.platformAdmins))
        throw new ApiProblem(
          'forbidden',
          "Only a platform administrator can change an organisation's limits",
        );
      const { limits } = req.body as SetQuotas;
      await req.ctx.krama.forOrg(orgId).quotas.set(limits, actorOf(req.principal, req.orgId));
      return present(req.ctx, orgId, true);
    },
  };
}
