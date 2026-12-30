import type { CheckMachine } from '@kramahq/contract';
import { MachineHealthError, type Viewer } from '../agents/health.js';
import type { ApiRequest, Handlers } from './context.js';
import { ApiProblem } from './problems.js';
import { isOrgAdmin } from './quotas.js';

const viewer = (req: ApiRequest): Viewer => ({
  id: req.principal.id,
  admin: isOrgAdmin(req.principal, req.orgId),
});

const problem = (e: unknown): never => {
  if (e instanceof MachineHealthError)
    throw new ApiProblem(e.code === 'unavailable' ? 'conflict' : e.code, e.message);
  throw e;
};

/** Which agents each machine can run, and looking again after a person fixed something. */
export function systemHealthHandlers(): Handlers {
  return {
    getSystemHealth: (req) => req.ctx.krama.machineHealth.view(req.orgId, viewer(req)),
    checkSystemHealth: (req) =>
      req.ctx.krama.machineHealth
        .check(req.orgId, viewer(req), req.body as CheckMachine)
        .catch(problem),
    getBackendModels: (req) =>
      req.ctx.krama.machineHealth.models(req.orgId, viewer(req), req.params['id']!).catch(problem),
    refreshBackendModels: (req) =>
      req.ctx.krama.machineHealth
        .models(req.orgId, viewer(req), req.params['id']!, true)
        .catch(problem),
  };
}
