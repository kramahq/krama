import type {
  EditGitHomeAgent,
  GitHome as GitHomeView,
  SetGitHomeRepository,
  UpdateGitHomeAgentUses,
} from '@kramahq/contract';
import { GitHomeError } from '../git-home/service.js';
import { StudioError } from '../studio/service.js';
import type { ApiRequest, Handlers } from './context.js';
import { ApiProblem, notFound } from './problems.js';
import { isOrgAdmin } from './quotas.js';
import { actorOf } from './work.js';

const problem = (e: unknown): never => {
  if (e instanceof GitHomeError) throw new ApiProblem(e.code, e.message);
  if (e instanceof StudioError)
    throw new ApiProblem(
      e.code === 'invalid'
        ? 'validation_failed'
        : e.code === 'precondition'
          ? 'precondition_failed'
          : e.code,
      e.message,
    );
  throw e;
};

/** An id the agent catalogue made for an agent of the git home; anything else is simply not found. */
const agentParam = (id: string | undefined): string => {
  if (!id || !/^h-[0-9a-f]{12}$/.test(id)) throw notFound('Agent', id);
  return id;
};

/** A pack's name has the shape of one; anything else is simply not found. */
const packParam = (name: string | undefined): string => {
  if (!name || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw notFound('Pack', name);
  return name;
};

/** A repository's name has the shape of one; anything else is simply not found. */
const nameParam = (name: string | undefined): string => {
  if (!name || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw notFound('Repository', name);
  return name;
};

/**
 * The git home as an API: the repositories what is made in the app is kept in. An administrator names them; anyone who
 * authors sees whether what was committed reached the remote and may try the push again. No answer carries a credential,
 * and none is built from one.
 */
export function gitHomeHandlers(): Handlers {
  const home = (req: ApiRequest) => req.ctx.krama.gitHomeFor(req.orgId);
  const by = (req: ApiRequest) => ({
    actor: actorOf(req.principal, req.orgId),
    // Commits carry the person's name; the address only tells two people of the same name apart.
    person: {
      name: req.principal.name || req.principal.id,
      email: req.principal.email ?? `${req.principal.id}@krama.local`,
    },
  });
  return {
    getGitHome: async (req): Promise<GitHomeView> => ({
      repositories: await (await home(req)).list(),
      canEdit: isOrgAdmin(req.principal, req.orgId),
    }),
    setGitHomeRepository: async (req) =>
      (await home(req))
        .set(nameParam(req.params['name']), req.body as SetGitHomeRepository, by(req).actor)
        .catch(problem),
    removeGitHomeRepository: async (req, reply) => {
      await (await home(req)).remove(nameParam(req.params['name']), by(req).actor).catch(problem);
      reply.code(204);
      return undefined;
    },
    pushGitHomeRepository: async (req) =>
      (await home(req)).push(nameParam(req.params['name']), by(req)).catch(problem),
    getGitHomeContents: async (req) =>
      req.ctx.krama.homeAgents.contents(req.orgId, nameParam(req.params['name'])).catch(problem),
    removeGitHomePack: async (req) =>
      req.ctx.krama.homeAgents
        .removePack(
          req.orgId,
          nameParam(req.params['name']),
          packParam(req.params['pack']),
          by(req),
        )
        .catch(problem),
    getGitHomeAgent: async (req) =>
      req.ctx.krama.homeAgents.get(req.orgId, agentParam(req.params['id'])).catch(problem),
    editGitHomeAgent: async (req) =>
      req.ctx.krama.homeAgents
        .edit(req.orgId, agentParam(req.params['id']), req.body as EditGitHomeAgent, by(req))
        .catch(problem),
    updateGitHomeAgentUses: async (req) =>
      req.ctx.krama.homeAgents
        .update(
          req.orgId,
          agentParam(req.params['id']),
          req.body as UpdateGitHomeAgentUses,
          by(req),
        )
        .catch(problem),
    removeGitHomeAgent: async (req) =>
      req.ctx.krama.homeAgents
        .remove(req.orgId, agentParam(req.params['id']), by(req))
        .catch(problem),
  };
}
