import type {
  CatalogueAgentKind,
  CatalogueAgentOrigin,
  ToolStatus,
  UpdateCatalogueAgent,
} from '@kramahq/contract';
import { searchWords } from '@kramahq/engine';
import { AgentCatalogueError } from '../agents/catalogue.js';
import type { ApiRequest, Handlers } from './context.js';
import { paginate } from './helpers.js';
import { ApiProblem, notFound } from './problems.js';
import { placesOf } from './tools.js';
import { actorOf } from './work.js';

const problem = (e: unknown): never => {
  if (e instanceof AgentCatalogueError) throw new ApiProblem(e.code, e.message);
  throw e;
};

/** A reviewed agent's name, or an installed agent's `role/variant` sent encoded; anything else is simply not found. */
const idParam = (raw: string | undefined): string => {
  let id = raw ?? '';
  try {
    id = decodeURIComponent(id);
  } catch {
    // Not an encoded id: it is looked up as it came and not found.
  }
  if (!/^[a-z][a-z0-9-]{0,62}(\/[a-z][a-z0-9-]{0,62})?$/.test(id)) throw notFound('Agent', raw);
  return id;
};

/**
 * The agent catalogue as an API. Anyone in the organisation may look and search; only an administrator allows or blocks.
 * The Studio's builder agent uses these same routes to look for an agent before it makes one, and has no way to the
 * administrator's one: allowing is a right of people.
 */
export function agentCatalogueHandlers(): Handlers {
  const agents = (req: ApiRequest) => req.ctx.krama.agentCatalogue;
  return {
    listCatalogueAgents: async (req) => {
      const q = req.query as {
        q?: string;
        status?: ToolStatus;
        origin?: CatalogueAgentOrigin;
        kind?: CatalogueAgentKind;
        limit?: number;
        cursor?: string;
      };
      const page = paginate(await agents(req).list(req.orgId, q), q);
      // Told plainly, so a person or the builder knows to have one made and does not make one up.
      return page.items.length === 0 && !q.cursor && searchWords(q.q).length > 0
        ? {
            ...page,
            note: `No agent in the catalogue fits "${q.q!.trim().slice(0, 200)}". Try other words for the work, or make a new agent for it.`,
          }
        : page;
    },
    getCatalogueAgent: async (req) =>
      agents(req)
        .get(req.orgId, idParam(req.params['id']), await placesOf(req))
        .catch(problem),
    updateCatalogueAgent: async (req) =>
      agents(req)
        .update(
          req.orgId,
          idParam(req.params['id']),
          actorOf(req.principal, req.orgId),
          req.body as UpdateCatalogueAgent,
        )
        .catch(problem),
  };
}
