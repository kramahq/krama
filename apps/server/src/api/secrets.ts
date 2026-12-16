import type { z } from 'zod';
import type {
  createOrgSecret,
  OrgSecretView,
  updateOrgSecret,
  updateOrgSecretSettings,
} from '@kramahq/contract';
import type { Handlers } from './context.js';
import { ApiProblem, notFound } from './problems.js';
import { OrgSecretError, viewOf } from '../secrets/service.js';

const problem = (e: unknown): never => {
  if (e instanceof OrgSecretError) {
    const code = {
      not_found: 'not_found',
      conflict: 'conflict',
      validation_failed: 'validation_failed',
      backend_unavailable: 'unavailable',
    } as const;
    throw new ApiProblem(code[e.code], e.message);
  }
  throw e;
};

/** A secret's name has the shape of one; anything else is simply not found. */
const nameParam = (name: string | undefined): string => {
  if (!name || !/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name)) throw notFound('Secret', name);
  return name;
};

/**
 * The organisation's secrets as an API (ADR-0036). Operators may list and read names and notes; administrators add,
 * replace, delete and test. No answer carries a value, and none is built from one.
 */
export function secretHandlers(): Handlers {
  const view = (r: Parameters<typeof viewOf>[0]): OrgSecretView => viewOf(r);
  return {
    listOrgSecrets: async (req) => {
      const items = (await req.ctx.krama.orgSecrets.list(req.orgId)).map(view);
      return { items, total: items.length };
    },
    getOrgSecret: async (req) =>
      req.ctx.krama.orgSecrets.get(req.orgId, nameParam(req.params['name'])).then(view, problem),
    createOrgSecret: async (req) => {
      const b = req.body as z.output<typeof createOrgSecret>;
      return req.ctx.krama.orgSecrets.create(req.orgId, req.principal, b).then(view).catch(problem);
    },
    updateOrgSecret: async (req) =>
      req.ctx.krama.orgSecrets
        .update(
          req.orgId,
          nameParam(req.params['name']),
          req.principal,
          req.body as z.output<typeof updateOrgSecret>,
        )
        .then(view)
        .catch(problem),
    deleteOrgSecret: async (req) => {
      await req.ctx.krama.orgSecrets
        .remove(req.orgId, nameParam(req.params['name']), req.principal)
        .catch(problem);
      return undefined;
    },
    testOrgSecret: async (req) =>
      req.ctx.krama.orgSecrets
        .test(req.orgId, nameParam(req.params['name']), req.principal)
        .catch(problem),
    getOrgSecretSettings: async (req) => req.ctx.krama.orgSecrets.settings(req.orgId),
    updateOrgSecretSettings: async (req) =>
      req.ctx.krama.orgSecrets
        .updateSettings(
          req.orgId,
          req.principal,
          req.body as z.output<typeof updateOrgSecretSettings>,
        )
        .catch(problem),
  };
}
