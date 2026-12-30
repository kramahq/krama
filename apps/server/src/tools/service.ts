import {
  toolDefinition,
  type ActorRef,
  type AddTool,
  type OrgId,
  type RenderedTool,
  type Tool,
  type ToolDefinition,
  type ToolDetail,
  type ToolOrigin,
  type ToolStatus,
  type ToolUse,
  type UpdateTool,
} from '@kramahq/contract';
import {
  approvalOf,
  canRun,
  matchTool,
  newAccess,
  renderTool,
  toolMatches,
  ToolRenderError,
  withKey,
  type ToolCatalogueRow,
  type ToolCatalogueStorage,
  type ToolOs,
  type ToolPlaceFacts,
} from '@kramahq/engine';
import type { ShippedTool } from './shipped.js';

/** Something asked of the catalogue that is refused, with the problem the API answers. */
export class ToolCatalogueError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict' | 'validation_failed',
    message: string,
  ) {
    super(message);
    this.name = 'ToolCatalogueError';
  }
}

/** Writes what a person did to the organisation's control chain. */
export type ToolAudit = (
  orgId: OrgId,
  kind: string,
  actor: ActorRef,
  subject: { type: string; id: string },
  detail: Record<string, unknown>,
) => Promise<void>;

/** An entry in an agent's config, as the Studio reads it. */
export interface AgentToolEntry {
  where: ToolUse['where'];
  pack: string;
  agent: string;
  /** The entry's name in the agent's `mcp` block. */
  name: string;
  /** Its command line or its address. */
  target: string;
}

export interface ToolCatalogueOptions {
  store: ToolCatalogueStorage;
  shipped: readonly ShippedTool[];
  audit: ToolAudit;
  /** Every tool entry of every agent this organisation has, in its drafts and its packs in use. */
  uses?: (orgId: OrgId) => Promise<AgentToolEntry[]>;
  now?: () => Date;
}

/** The description the organisation's people wrote when they added a tool, as one definition. */
function definitionOf(id: string, input: Omit<AddTool, 'id' | 'allow'>): ToolDefinition {
  const src = input.source;
  const needs = input.needs ?? {};
  const base = {
    id,
    name: input.name,
    purpose: input.purpose,
    description: input.description ?? '',
    purposes: input.purposes ?? [],
    risk: input.risk,
    ...(input.riskNote ? { riskNote: input.riskNote } : {}),
    ...(input.homepage ? { homepage: input.homepage } : {}),
  };
  if (src.kind === 'package') {
    // A package is downloaded from the registry and started on the agent's machine: both are said, whatever was typed.
    const secrets = needs.secrets ?? [];
    return toolDefinition.parse({
      ...base,
      version: src.version,
      runs: 'agent',
      server: {
        kind: 'stdio',
        command: 'npx',
        args: ['-y', `${src.package}@${src.version}`, ...(src.args ?? [])],
        ...(secrets.length
          ? { env: Object.fromEntries(secrets.map((s) => [s.variable, `\${${s.variable}}`])) }
          : {}),
      },
      needs: {
        ...needs,
        hosts: [...new Set([...(needs.hosts ?? []), 'registry.npmjs.org'])],
        runtime: {
          ...needs.runtime,
          binaries: [...new Set([...(needs.runtime?.binaries ?? []), 'npx'])],
        },
      },
    });
  }
  const url = new URL(src.url);
  if (url.username || url.password || url.search)
    throw new ToolCatalogueError(
      'validation_failed',
      'Give the address without a user name, a password or a query: a credential is never part of a tool. Name the variable that holds its token instead.',
    );
  const token = src.tokenVariable;
  const secrets = [
    ...(needs.secrets ?? []).filter((s) => s.variable !== token),
    ...(token
      ? [{ variable: token, description: 'The key this server asks for.', required: true }]
      : []),
  ];
  return toolDefinition.parse({
    ...base,
    version: src.version,
    runs: 'remote',
    server: {
      kind: 'http',
      ...(token ? withKey(src.url, token, src.keyAs) : { url: src.url }),
      ...(src.transport ? { transport: src.transport } : {}),
    },
    needs: {
      ...needs,
      secrets,
      hosts: [...new Set([...(needs.hosts ?? []), url.hostname])],
    },
  });
}

interface Entry {
  origin: ToolOrigin;
  required: boolean;
  /** The newest description there is. */
  latest: ToolDefinition;
  row: ToolCatalogueRow | undefined;
}

/**
 * The tool catalogue of each organisation: what ships with Krama (the same for all) together with what the organisation
 * added and decided. It only describes. It starts no tool, calls none and passes none's traffic: an agent that has a tool
 * calls it itself, from its own copy of the description (ADR-0039).
 */
export class ToolCatalogueService {
  private readonly now: () => Date;

  constructor(private readonly o: ToolCatalogueOptions) {
    this.now = o.now ?? (() => new Date());
  }

  private async entries(orgId: OrgId): Promise<Entry[]> {
    const rows = await this.o.store.forOrg(orgId).list();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out: Entry[] = this.o.shipped.map((s) => ({
      origin: s.origin,
      required: s.required,
      latest: s.definition,
      row: byId.get(s.definition.id),
    }));
    const shipped = new Set(out.map((e) => e.latest.id));
    for (const r of rows)
      if (!shipped.has(r.id) && r.definition)
        out.push({ origin: 'org', required: false, latest: r.definition, row: r });
    return out;
  }

  private async entry(orgId: OrgId, id: string): Promise<Entry> {
    const e = (await this.entries(orgId)).find((x) => x.latest.id === id);
    if (!e) throw new ToolCatalogueError('not_found', `There is no tool ${id} in the catalogue`);
    return e;
  }

  /** Krama's own tools are allowed by being Krama's. Everything else is a candidate until a person allows it. */
  private statusOf(e: Entry): ToolStatus {
    if (e.required) return 'allowed';
    return e.row?.status ?? 'candidate';
  }

  /** What is copied into agents: the description that was allowed, never a newer one nobody looked at. */
  private current(e: Entry): ToolDefinition {
    return e.required ? e.latest : (e.row?.pinned ?? e.latest);
  }

  private view(e: Entry): Tool {
    const def = this.current(e);
    const pinned = e.required ? undefined : e.row?.pinned;
    const changed =
      pinned && canonical(pinned) !== canonical(e.latest)
        ? { version: e.latest.version, ...newAccess(pinned, e.latest) }
        : undefined;
    return {
      ...def,
      origin: e.origin,
      status: this.statusOf(e),
      approval: approvalOf(def.risk, e.origin, e.row?.approval),
      required: e.required,
      ...(changed ? { update: changed } : {}),
      ...(e.row?.allowedBy ? { allowedBy: e.row.allowedBy } : {}),
      ...(e.row?.allowedAt ? { allowedAt: e.row.allowedAt } : {}),
      ...(e.row?.addedBy ? { addedBy: e.row.addedBy } : {}),
      ...(e.row?.updatedAt ? { updatedAt: e.row.updatedAt } : {}),
    };
  }

  async list(
    orgId: OrgId,
    q: { q?: string | undefined; status?: ToolStatus | undefined; origin?: ToolOrigin | undefined },
  ): Promise<Tool[]> {
    return (await this.entries(orgId))
      .map((e) => this.view(e))
      .filter(
        (t) =>
          toolMatches(t, q.q) &&
          (!q.status || t.status === q.status) &&
          (!q.origin || t.origin === q.origin),
      );
  }

  async get(orgId: OrgId, id: string, places: readonly ToolPlaceFacts[]): Promise<ToolDetail> {
    const e = await this.entry(orgId, id);
    const tool = this.view(e);
    return {
      ...tool,
      places: places.map((p) => canRun(tool, p)),
      usedBy: await this.usedBy(orgId, id),
    };
  }

  /** The agents that have a tool, told from each agent's own entry. */
  async usedBy(orgId: OrgId, id: string): Promise<ToolUse[]> {
    const defs = (await this.entries(orgId)).map((e) => this.current(e));
    const out: ToolUse[] = [];
    for (const u of (await this.o.uses?.(orgId)) ?? []) {
      const m = matchTool(defs, u);
      if (m?.tool.id !== id) continue;
      out.push({
        where: u.where,
        pack: u.pack,
        agent: u.agent,
        entry: u.name,
        ...(m.version ? { version: m.version } : {}),
      });
    }
    return out;
  }

  /**
   * The tools among some agents' entries that this organisation blocked, for the Studio to say what is now wrong. An
   * entry that is no catalogue tool is not this method's business: the pack's own consent covers it.
   */
  async blockedAmong(
    orgId: OrgId,
    entries: readonly { agent: string; name: string; target: string }[],
  ): Promise<{ agent: string; name: string; tool: Tool }[]> {
    const all = await this.entries(orgId);
    const blocked = all.filter((e) => this.statusOf(e) === 'blocked');
    if (!blocked.length) return [];
    const defs = all.map((e) => this.current(e));
    const out: { agent: string; name: string; tool: Tool }[] = [];
    for (const u of entries) {
      const m = matchTool(defs, u);
      const e = m && blocked.find((b) => b.latest.id === m.tool.id);
      if (e) out.push({ agent: u.agent, name: u.name, tool: this.view(e) });
    }
    return out;
  }

  async add(orgId: OrgId, by: ActorRef, input: AddTool): Promise<Tool> {
    if ((await this.entries(orgId)).some((e) => e.latest.id === input.id))
      throw new ToolCatalogueError('conflict', `There is already a tool called ${input.id}`);
    const { id, allow, ...rest } = input;
    const definition = definitionOf(id, rest);
    const at = this.now().toISOString();
    const row: ToolCatalogueRow = {
      id,
      definition,
      status: 'candidate',
      addedBy: by.id,
      updatedAt: at,
      // Whoever adds a tool may allow one too (the route is an administrator's), and has just described what it reaches.
      ...(allow
        ? { status: 'allowed' as const, pinned: definition, allowedBy: by.id, allowedAt: at }
        : {}),
    };
    await this.o.store.forOrg(orgId).put(row);
    // Two decisions, so two entries, even when they are made in one step.
    for (const kind of allow ? ['tool.added', 'tool.allowed'] : ['tool.added'])
      await this.o.audit(orgId, kind, by, { type: 'tool', id }, access(definition));
    return this.view({ origin: 'org', required: false, latest: definition, row });
  }

  async update(orgId: OrgId, id: string, by: ActorRef, patch: UpdateTool): Promise<Tool> {
    const e = await this.entry(orgId, id);
    if (e.required)
      throw new ToolCatalogueError(
        'conflict',
        `${e.latest.name} is one of Krama's own tools. Agents need it to work, so it cannot be blocked or changed here.`,
      );
    const at = this.now().toISOString();
    const row: ToolCatalogueRow = { ...(e.row ?? { id, status: 'candidate' }), updatedAt: at };
    const did: [string, Record<string, unknown>][] = [];

    if (patch.definition) {
      if (e.origin !== 'org')
        throw new ToolCatalogueError(
          'conflict',
          `${e.latest.name} ships with Krama. Its description changes with Krama; add a tool of your own to describe one differently.`,
        );
      const next = definitionOf(id, patch.definition);
      row.definition = next;
      e.latest = next;
      did.push([
        'tool.updated',
        { ...access(next), ...(row.pinned ? { asks: newAccess(row.pinned, next) } : {}) },
      ]);
    }
    if (patch.approval) {
      if (patch.approval === 'ask') row.approval = 'ask';
      else delete row.approval;
      // The stricter wins: a tool that changes things asks whatever is set here.
      did.push([
        'tool.approval_set',
        { approval: approvalOf(e.latest.risk, e.origin, row.approval) },
      ]);
    }
    if (patch.status) {
      row.status = patch.status;
      if (patch.status === 'allowed') {
        // Allowing is looking at the description as it is now: that one is pinned, with its hosts and secrets.
        row.pinned = e.latest;
        row.allowedBy = by.id;
        row.allowedAt = at;
        did.push(['tool.allowed', access(e.latest)]);
      } else if (patch.status === 'blocked') {
        did.push(['tool.blocked', { usedBy: (await this.usedBy(orgId, id)).length }]);
      } else {
        delete row.pinned;
        delete row.allowedBy;
        delete row.allowedAt;
        did.push(['tool.unallowed', {}]);
      }
    }
    await this.o.store.forOrg(orgId).put(row);
    for (const [kind, detail] of did)
      await this.o.audit(orgId, kind, by, { type: 'tool', id }, detail);
    return this.view({ ...e, row });
  }

  async remove(orgId: OrgId, id: string, by: ActorRef): Promise<void> {
    const e = await this.entry(orgId, id);
    if (e.origin !== 'org')
      throw new ToolCatalogueError(
        'conflict',
        e.required
          ? `${e.latest.name} is one of Krama's own tools and cannot be removed.`
          : `${e.latest.name} ships with Krama and cannot be removed. Block it to stop it being used here.`,
      );
    const usedBy = (await this.usedBy(orgId, id)).length;
    await this.o.store.forOrg(orgId).delete(id);
    await this.o.audit(orgId, 'tool.removed', by, { type: 'tool', id }, { usedBy });
  }

  /** What to put on an agent for a tool, for the backend it runs on. Only an allowed tool is ever written out. */
  async render(
    orgId: OrgId,
    id: string,
    backend: string,
    name?: string,
    os?: ToolOs,
  ): Promise<RenderedTool> {
    return this.renderFrom(await this.entries(orgId), id, backend, name, os);
  }

  /** The same, without waiting: for a change to a draft that is applied in one go. */
  async renderer(
    orgId: OrgId,
  ): Promise<(id: string, backend: string, name?: string) => RenderedTool> {
    const all = await this.entries(orgId);
    return (id, backend, name) => this.renderFrom(all, id, backend, name);
  }

  private renderFrom(
    all: Entry[],
    id: string,
    backend: string,
    name?: string,
    os?: ToolOs,
  ): RenderedTool {
    const e = all.find((x) => x.latest.id === id);
    if (!e)
      throw new ToolCatalogueError(
        'not_found',
        `There is no tool ${id} in the catalogue. Look at the list of tools; do not write one by hand.`,
      );
    if (e.required)
      throw new ToolCatalogueError(
        'conflict',
        `${e.latest.name} is one of Krama's own tools. Krama gives it to the agents that need it when it starts them; it is not added by hand.`,
      );
    const status = this.statusOf(e);
    if (status !== 'allowed')
      throw new ToolCatalogueError(
        'conflict',
        status === 'blocked'
          ? `${e.latest.name} is blocked in this organisation.`
          : `${e.latest.name} is not allowed here yet. It has to be allowed under Tools first, which an administrator can do.`,
      );
    const def = this.current(e);
    try {
      return renderTool(def, backend, approvalOf(def.risk, e.origin, e.row?.approval), name, os);
    } catch (err) {
      if (err instanceof ToolRenderError)
        throw new ToolCatalogueError('validation_failed', err.message);
      throw err;
    }
  }
}

/** A value as text whatever order its keys are in: the database does not keep the order a description was written in. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );

/** What a tool reaches and reads, for the record of who allowed what. Names only. */
const access = (d: ToolDefinition): Record<string, unknown> => ({
  version: d.version,
  risk: d.risk,
  runs: d.runs,
  hosts: [...d.needs.hosts, ...(d.needs.anyHost ? ['*'] : [])],
  secrets: d.needs.secrets.map((s) => s.variable),
});
