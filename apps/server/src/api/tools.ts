import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { AddTool, ToolOrigin, ToolStatus, UpdateTool } from '@kramahq/contract';
import type { ToolPlaceFacts } from '@kramahq/engine';
import type { ApiRequest, Handlers } from './context.js';
import { paginate } from './helpers.js';
import { ApiProblem, notFound } from './problems.js';
import { ToolCatalogueError } from '../tools/service.js';
import { actorOf } from './work.js';

const problem = (e: unknown): never => {
  if (e instanceof ToolCatalogueError) throw new ApiProblem(e.code, e.message);
  throw e;
};

/** A tool's id has the shape of one; anything else is simply not found. */
const idParam = (id: string | undefined): string => {
  if (!id || !/^[a-z][a-z0-9-]{0,62}$/.test(id)) throw notFound('Tool', id);
  return id;
};

const found = new Map<string, boolean>();
/** Whether a program is on this machine's path. Looked up once: a path does not change under a running server. */
export function onPath(binary: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const key = `${binary}\0${env['PATH'] ?? env['Path'] ?? ''}`;
  const known = found.get(key);
  if (known !== undefined) return known;
  const exts =
    process.platform === 'win32' ? ['', ...(env['PATHEXT'] ?? '.EXE;.CMD;.BAT').split(';')] : [''];
  const has = (env['PATH'] ?? env['Path'] ?? '')
    .split(delimiter)
    .filter(Boolean)
    .some((dir) => exts.some((x) => existsSync(join(dir, binary + x))));
  found.set(key, has);
  return has;
}

const OS: Record<string, 'linux' | 'macos' | 'windows'> = {
  linux: 'linux',
  darwin: 'macos',
  win32: 'windows',
};

/** This server's own machine, where agents run in a local install. */
export const serverPlace = (): ToolPlaceFacts => ({
  kind: 'server',
  label: 'This server',
  node: Number(process.versions.node.split('.')[0]),
  os: OS[process.platform],
  has: (b) => onPath(b),
});

/**
 * The places agents run for the caller: this server, each of the organisation's machines the caller may see, and the
 * hosted sandbox where the deployment has one. Only what is already known is used; nothing is started or probed.
 */
export async function placesOf(req: ApiRequest): Promise<ToolPlaceFacts[]> {
  const out: ToolPlaceFacts[] = [serverPlace()];
  const runners = req.ctx.runnerAuth?.service;
  if (runners)
    for (const r of await runners.list(req.orgId, req.principal, 'active').catch(() => []))
      if (r.kind === 'client') out.push({ kind: 'runner', id: r.id, label: r.name, os: r.os });
  if (req.ctx.krama.runners.hosted) out.push({ kind: 'sandbox', label: 'Hosted sandbox' });
  return out;
}

/**
 * The tool catalogue as an API. Anyone in the organisation may look; an author may ask what to put on an agent; only an
 * administrator adds, allows, blocks, changes or removes. The Studio's builder agent uses these same routes, and has no
 * way to the administrator's ones: those are rights of people.
 */
export function toolHandlers(): Handlers {
  const tools = (req: ApiRequest) => req.ctx.krama.tools;
  const actor = (req: ApiRequest) => actorOf(req.principal, req.orgId);
  return {
    listTools: async (req) => {
      const q = req.query as {
        q?: string;
        status?: ToolStatus;
        origin?: ToolOrigin;
        limit?: number;
        cursor?: string;
      };
      return paginate(await tools(req).list(req.orgId, q), q);
    },
    getTool: async (req) =>
      tools(req)
        .get(req.orgId, idParam(req.params['id']), await placesOf(req))
        .catch(problem),
    addTool: async (req, reply) => {
      const made = await tools(req)
        .add(req.orgId, actor(req), req.body as AddTool)
        .catch(problem);
      reply.header('location', `/api/v1/tools/${(made as { id: string }).id}`);
      return made;
    },
    updateTool: async (req) =>
      tools(req)
        .update(req.orgId, idParam(req.params['id']), actor(req), req.body as UpdateTool)
        .catch(problem),
    removeTool: async (req) => {
      await tools(req).remove(req.orgId, idParam(req.params['id']), actor(req)).catch(problem);
      return undefined;
    },
    renderTool: async (req) => {
      const b = req.body as { backend: string; os?: 'linux' | 'macos' | 'windows' };
      return tools(req)
        .render(req.orgId, idParam(req.params['id']), b.backend, undefined, b.os)
        .catch(problem);
    },
  };
}
