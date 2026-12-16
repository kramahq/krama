import { isOrgId, type OrgId, type OrgSandboxes, type SetOrgSandboxes } from '@kramahq/contract';
import { actorOf } from './work.js';
import type { ApiRequest, Handlers } from './context.js';
import { ApiProblem } from './problems.js';
import { isOrgAdmin, isPlatformAdmin } from './quotas.js';
import { SandboxChoiceError } from '../sandboxes.js';

/** The organisation a path names: one this server holds, or a plain not-found (so it cannot be probed for). */
async function orgOfPath(req: ApiRequest): Promise<OrgId> {
  const id = req.params['orgId'];
  if (!isOrgId(id) || !(await req.ctx.krama.orgs.ensure(id)))
    throw new ApiProblem('not_found', 'That organisation does not exist');
  return id;
}

function caller(req: ApiRequest, orgId: OrgId): { platform: boolean; admin: boolean } {
  return {
    platform: isPlatformAdmin(req.principal, req.ctx.config.policy.platformAdmins),
    admin: isOrgAdmin(req.principal, orgId),
  };
}

/**
 * The sandboxes of an organisation (ADR-0035, M13.6c): its administrators see where its pool stands and may choose the dense
 * tier where the platform offers it; platform administrators may also set the class. End users never meet this: a run simply
 * starts sooner.
 */
export function sandboxHandlers(): Handlers {
  const present = async (req: ApiRequest, orgId: OrgId): Promise<OrgSandboxes> =>
    req.ctx.krama.sandboxes.view(orgId, caller(req, orgId));
  return {
    getOrgSandboxes: async (req) => {
      const orgId = await orgOfPath(req);
      const who = caller(req, orgId);
      if (!who.platform && !who.admin)
        throw new ApiProblem(
          'forbidden',
          'Only an administrator of the organisation can see its sandboxes',
        );
      return present(req, orgId);
    },
    setOrgSandboxes: async (req) => {
      const orgId = await orgOfPath(req);
      const who = caller(req, orgId);
      if (!who.platform && !who.admin)
        throw new ApiProblem(
          'forbidden',
          'Only an administrator of the organisation can change its sandboxes',
        );
      const body = req.body as SetOrgSandboxes;
      try {
        await req.ctx.krama.sandboxes.update(
          orgId,
          { tier: body.tier, sandboxClass: body.sandboxClass },
          { actor: actorOf(req.principal, req.orgId), platform: who.platform },
        );
      } catch (e) {
        if (e instanceof SandboxChoiceError)
          throw new ApiProblem(
            /Only a platform/.test(e.message) ? 'forbidden' : 'validation_failed',
            e.message,
          );
        throw e;
      }
      return present(req, orgId);
    },
  };
}
