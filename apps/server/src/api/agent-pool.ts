import type { AgentPreviewRequest } from '@kramahq/contract';
import type { ApiRequest, Handlers } from './context.js';
import { toProblem } from './problems.js';
import { actorOf } from './work.js';

type Review = {
  previewId: string;
  manifestDigest: string;
  consent: { granted: string[]; declined: string[] };
};
/** The agent pool of the caller's organisation. */
const pool = (req: ApiRequest) => req.ctx.krama.agentPoolFor(req.orgId);
const id = (req: ApiRequest): string => decodeURIComponent(req.params['id']!);

export function agentPoolHandlers(): Handlers {
  return {
    previewAgentDefinition: (req) =>
      req.ctx.operations.start(
        {
          type: 'agent_definition.preview',
          owner: req.principal.id,
          orgId: req.orgId,
          message: 'Fetching and checking the agent',
        },
        async () => {
          try {
            return { ...(await (await pool(req)).preview(req.body as AgentPreviewRequest)) };
          } catch (e) {
            throw toProblem(e, req.requestId);
          }
        },
      ),
    previewAgentDefinitionUpdate: (req) =>
      req.ctx.operations.start(
        {
          type: 'agent_definition.update.preview',
          owner: req.principal.id,
          orgId: req.orgId,
          message: 'Checking the agent update',
        },
        async () => {
          try {
            return {
              ...(await (
                await pool(req)
              ).previewUpdate(
                id(req),
                (req.body ?? {}) as { ref?: string; secrets?: Record<string, string> },
              )),
            };
          } catch (e) {
            throw toProblem(e, req.requestId);
          }
        },
      ),
    installAgentDefinition: async (req) =>
      (await pool(req)).install(req.body as Review, actorOf(req.principal, req.orgId)),
    updateAgentDefinition: async (req) =>
      (await pool(req)).update(id(req), req.body as Review, actorOf(req.principal, req.orgId)),
    rollbackAgentDefinition: async (req) =>
      (await pool(req)).rollback(
        id(req),
        (req.body as { sha: string }).sha,
        actorOf(req.principal, req.orgId),
        (req.body as { digest?: string }).digest,
      ),
    listAgentDefinitionVersions: async (req) => ({ items: (await pool(req)).versions(id(req)) }),
    uninstallAgentDefinition: async (req, reply) => {
      await (await pool(req)).uninstall(id(req), actorOf(req.principal, req.orgId));
      reply.code(204);
      return undefined;
    },
  };
}
