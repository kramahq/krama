import type {
  ActorRef,
  CreateStudioPack,
  FindStudioSkills,
  PublishStudioPack,
  StudioChangeRequest,
  StudioTrial,
  TryStudioPack,
} from '@kramahq/contract';
import type { May, Who } from '../studio/service.js';
import { satisfies } from './auth.js';
import { orgOf, type ApiRequest, type Handlers } from './context.js';
import { toProblem } from './problems.js';
import { isOrgAdmin } from './quotas.js';
import { RawBody } from './raw.js';
import { actorOf, presentRun } from './work.js';

/** The label a run carries when it was started to try a pack from the Studio. */
export const TRIAL_LABEL = 'studio-trial';

/**
 * The Studio's routes (ADR-0022). Each one is a thin translation: who is asking and what they may do, then the service.
 * Nothing a person can do in the Studio is decided here or in the web app, so an agent calling the same routes makes the
 * same packs.
 */
export function studioHandlers(): Handlers {
  const studio = (req: ApiRequest) => req.ctx.krama.studioFor(req.orgId);
  const actor = (req: ApiRequest): ActorRef => actorOf(req.principal, req.orgId);
  const who = (req: ApiRequest): Who => ({
    actor: actor(req),
    // Saves and versions carry the person's name; the address only tells two people of the same name apart.
    person: {
      name: req.principal.name || req.principal.id,
      email: req.principal.email ?? `${req.principal.id}@krama.local`,
    },
  });
  const may = (req: ApiRequest): May => ({
    edit: satisfies(req.principal, 'author', req.orgId),
    publish: satisfies(req.principal, 'operator', req.orgId),
    allow: isOrgAdmin(req.principal, req.orgId),
  });
  const name = (req: ApiRequest): string => req.params['name']!;
  const at = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;

  return {
    getStudioOptions: async (req) => (await studio(req)).options(may(req)),
    findStudioSkills: async (req) => (await studio(req)).findSkills(req.body as FindStudioSkills),
    listStudioPacks: async (req) => {
      const items = await (await studio(req)).list();
      return { items, total: items.length };
    },
    createStudioPack: async (req, reply) => {
      const pack = await (await studio(req)).create(req.body as CreateStudioPack, who(req));
      reply.header('location', `/api/v1/studio/packs/${pack.name}`);
      return pack;
    },
    getStudioPack: async (req) => (await studio(req)).get(name(req)),
    deleteStudioPack: async (req, reply) => {
      await (await studio(req)).remove(name(req), who(req));
      reply.code(204);
      return undefined;
    },
    getStudioDocument: async (req) =>
      (await studio(req)).document(name(req), at((req.query as { at?: string }).at)),
    getStudioFile: async (req) => {
      const q = req.query as { path: string; at?: string };
      return (await studio(req)).file(name(req), q.path, at(q.at));
    },
    changeStudioPack: async (req) =>
      (await studio(req)).change(name(req), req.body as StudioChangeRequest, who(req)),
    undoStudioChanges: async (req) =>
      (await studio(req)).undo(name(req), (req.body as { to: string }).to, who(req)),
    discardStudioDraft: async (req) => (await studio(req)).discard(name(req), who(req)),
    getStudioDiff: async (req) => {
      const q = req.query as { from?: string; to?: string };
      return (await studio(req)).diff(name(req), at(q.from), at(q.to));
    },
    getStudioHistory: async (req) => (await studio(req)).history(name(req)),
    previewStudioPublish: async (req) => (await studio(req)).publishPreview(name(req), may(req)),
    publishStudioPack: async (req) =>
      (await studio(req)).publish(name(req), req.body as PublishStudioPack, who(req), may(req)),
    useStudioVersion: async (req) => {
      const b = req.body as { version: number; consent?: { granted: string[] } };
      return (await studio(req)).use(
        name(req),
        b.version,
        b.consent?.granted ?? [],
        who(req),
        may(req),
      );
    },
    rollbackStudioPack: async (req) => {
      const b = req.body as { to: number; note?: string };
      return (await studio(req)).rollback(name(req), b.to, b.note, who(req), may(req));
    },
    // Looking at the machine and starting agents takes a while: an operation, like a pack preview.
    checkStudioPack: async (req) => {
      const body = (req.body ?? {}) as { start?: boolean; version?: number };
      const service = await studio(req);
      await service.get(name(req));
      return req.ctx.operations.start(
        {
          type: 'studio.check',
          owner: req.principal.id,
          orgId: req.orgId,
          message: body.start ? 'Starting each agent once' : 'Looking at what this pack needs',
        },
        async () => {
          try {
            return { ...(await service.check(name(req), body)) } as Record<string, unknown>;
          } catch (e) {
            throw toProblem(e, req.requestId);
          }
        },
      );
    },
    tryStudioPack: async (req) => {
      const body = req.body as TryStudioPack;
      const prepared = await (
        await studio(req)
      ).prepareTrial(
        name(req),
        {
          ...(body.version !== undefined ? { version: body.version } : {}),
          granted: body.consent?.granted ?? [],
        },
        who(req),
        may(req),
      );
      if (prepared.needs.length > 0)
        return { needs: { permissions: prepared.needs, mayAllow: may(req).allow } };
      const run = await orgOf(req).runs.create(
        {
          packId: prepared.packId as `pack_${string}`,
          title: `Try ${name(req)}: ${body.text.replace(/\s+/g, ' ').slice(0, 60)}`,
          input: {
            text: body.text,
            ...(body.params ? { params: body.params } : {}),
            ...(body.attachments ? { attachments: body.attachments as `art_${string}`[] } : {}),
          },
          ...(body.budget ? { budget: body.budget } : {}),
          ...(body.mode ? { mode: body.mode } : {}),
          labels: [TRIAL_LABEL],
        },
        actor(req),
        { packSha: prepared.sha },
      );
      if (run.status === 'planning') void req.ctx.krama.startRun(run, req.orgId);
      return { run: presentRun(run, true) };
    },
    listStudioTrials: async (req) => {
      const service = await studio(req);
      await service.get(name(req));
      const page = await orgOf(req).ports.store.runs.list({
        packId: `pack_${name(req)}`,
        limit: 100,
      });
      const items: StudioTrial[] = [];
      for (const { value } of page.items) {
        const run = value.run;
        if (!run.labels.includes(TRIAL_LABEL)) continue;
        const of = await service.describe(name(req), run.pack.sha).catch(() => undefined);
        items.push({
          runId: run.id,
          ...(run.title ? { title: run.title } : {}),
          status: run.status,
          startedAt: run.createdAt,
          of: of?.label ?? 'An earlier state',
          current: of?.current ?? false,
        });
      }
      return { items, total: items.length };
    },
    setStudioRemote: async (req) =>
      (await studio(req)).setRemote(name(req), (req.body as { url: string }).url, who(req)),
    pushStudioPack: async (req) => (await studio(req)).push(name(req), who(req)),
    exportStudioPack: async (req) => {
      const bytes = await (
        await studio(req)
      ).archive(name(req), at((req.query as { at?: string }).at));
      return new RawBody(bytes, {
        mediaType: 'application/zip',
        headers: { 'content-disposition': `attachment; filename="${name(req)}.zip"` },
      });
    },
    getCatalogPackDocument: async (req) => (await studio(req)).installedDocument(req.params['id']!),
  };
}
