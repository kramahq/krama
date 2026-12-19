import type { z } from 'zod';
import type {
  createEnrolmentToken,
  updateRunner,
  updateRunnerRollout,
  updateRunnerSettings,
} from '@kramahq/contract';
import type { Handlers } from './context.js';
import { ApiProblem, notFound } from './problems.js';
import { RunnerError, type RunnerService } from '../runner-auth/service.js';
import { isPlatformAdmin } from './quotas.js';
import { actorOf } from './work.js';

const problem = (e: unknown): never => {
  if (e instanceof RunnerError) {
    const code = {
      forbidden: 'forbidden',
      not_found: 'not_found',
      enrolment_disabled: 'conflict',
      conflict: 'conflict',
      validation_failed: 'validation_failed',
      invalid_token: 'bad_request',
    } as const;
    throw new ApiProblem(code[e.code], e.message);
  }
  throw e;
};

/**
 * The runners of an organisation as an API (ADR-0038): who attached which machine, when it last got a token, and the ways
 * to end it. Administrators see and revoke every runner; anyone else with the `operator` role only their own, and a runner
 * someone else attached looks like one that does not exist. Enrolment tokens and settings are administrators' only.
 */
/** A runner's id has the shape of one; anything else (`connect`, say, the connect endpoint's own address) is simply not found. */
const runnerIdParam = (id: string | undefined): string => {
  if (!id || !/^rnr_[A-Za-z0-9_-]{1,100}$/.test(id)) throw notFound('Runner', id);
  return id;
};

/** What the API shows of an enrolment token: never its digest. */
const enrolmentSummary = (t: Awaited<ReturnType<RunnerService['listEnrolments']>>[number]) => ({
  id: t.id,
  ...(t.label ? { label: t.label } : {}),
  createdBy: t.createdBy,
  ...(t.createdByName ? { createdByName: t.createdByName } : {}),
  createdAt: t.createdAt,
  expiresAt: t.expiresAt,
  ...(t.usedAt ? { usedAt: t.usedAt } : {}),
  ...(t.runnerId ? { runnerId: t.runnerId } : {}),
  ...(t.revokedAt ? { revokedAt: t.revokedAt } : {}),
  ...(t.revokedBy ? { revokedBy: t.revokedBy } : {}),
  state: t.state,
});

export function runnerHandlers(): Handlers {
  const svc = (req: {
    ctx: { runnerAuth?: { service: RunnerService } | undefined };
  }): RunnerService => {
    const a = req.ctx.runnerAuth;
    if (!a)
      throw new ApiProblem(
        'not_implemented',
        'Runners need this server to know its public URL (--public-url or KRAMA_PUBLIC_URL)',
      );
    return a.service;
  };
  return {
    listRunners: async (req) => {
      const s = svc(req);
      const q = req.query as { status?: 'pending' | 'active' | 'revoked' };
      const items = (await s.list(req.orgId, req.principal, q.status)).map((r) => s.summary(r));
      return { items };
    },
    getRunner: async (req) => {
      const id = runnerIdParam(req.params['id']);
      const s = svc(req);
      return s.get(req.orgId, id, req.principal).then((r) => s.summary(r), problem);
    },
    updateRunner: async (req) => {
      const id = runnerIdParam(req.params['id']);
      const s = svc(req);
      const b = req.body as z.output<typeof updateRunner>;
      return s.rename(req.orgId, id, b.name, req.principal).then((r) => s.summary(r), problem);
    },
    revokeRunner: async (req) => {
      const id = runnerIdParam(req.params['id']);
      const s = svc(req);
      return s.revoke(req.orgId, id, req.principal).then((r) => s.summary(r), problem);
    },
    getRunnerSettings: async (req) => svc(req).settings(req.orgId),
    getRunnerRollout: async (req) =>
      req.ctx.krama.runnerUpdates.view(
        req.orgId,
        isPlatformAdmin(req.principal, req.ctx.config.policy.platformAdmins),
      ),
    updateRunnerRollout: async (req) => {
      if (!isPlatformAdmin(req.principal, req.ctx.config.policy.platformAdmins))
        throw new ApiProblem(
          'forbidden',
          'Only a platform administrator can change which runner versions are rolled out',
        );
      await req.ctx.krama.runnerUpdates
        .update(
          req.body as z.output<typeof updateRunnerRollout>,
          req.principal,
          actorOf(req.principal, req.orgId),
          req.orgId,
        )
        .catch(problem);
      return req.ctx.krama.runnerUpdates.view(req.orgId, true);
    },
    updateRunnerSettings: async (req) =>
      svc(req)
        .updateSettings(req.orgId, req.body as z.output<typeof updateRunnerSettings>, req.principal)
        .catch(problem),
    listEnrolmentTokens: async (req) => ({
      items: (await svc(req).listEnrolments(req.orgId)).map(enrolmentSummary),
    }),
    revokeEnrolmentToken: async (req) => {
      const id = req.params['id'];
      if (!id || !/^ret_[A-Za-z0-9_-]{1,100}$/.test(id)) throw notFound('Enrolment token', id);
      return svc(req).revokeEnrolment(req.orgId, id, req.principal).then(enrolmentSummary, problem);
    },
    createEnrolmentToken: async (req) => {
      const b = req.body as z.output<typeof createEnrolmentToken>;
      const { record, token } = await svc(req)
        .createEnrolment(req.orgId, req.principal, { label: b.label })
        .catch(problem);
      return {
        id: record.id,
        token,
        ...(record.label ? { label: record.label } : {}),
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
      };
    },
  };
}
