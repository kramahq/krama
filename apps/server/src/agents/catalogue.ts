import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ActorRef,
  AgentDefinition,
  CatalogueAgent,
  CatalogueAgentDetail,
  CatalogueAgentOrigin,
  CatalogueAgentUse,
  OrgId,
  Tool,
  ToolStatus,
} from '@kramahq/contract';
import {
  canRun,
  canRunAgent,
  matchTool,
  rankAgents,
  riskFromTools,
  TOOL_BACKENDS,
  type ToolPlaceFacts,
} from '@kramahq/engine';
import type { CatalogueAgentWrite } from '@kramahq/builder';
import { parseGitSource } from '@kramahq/pack';
import type { ReviewedAgent } from './shipped.js';

/** Something asked of the agent catalogue that is refused, with the problem the API answers. */
export class AgentCatalogueError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict' | 'validation_failed',
    message: string,
  ) {
    super(message);
    this.name = 'AgentCatalogueError';
  }
}

/** What one organisation decided about an agent. The agents themselves are not stored here: git and Krama hold them. */
export interface AgentCatalogueRow {
  id: string;
  status: ToolStatus;
  /** The reviewed agent as it was when it was allowed: what is written into packs until a newer one is allowed. */
  pinned?: ReviewedAgent;
  allowedBy?: string;
  allowedAt?: string;
  updatedAt: string;
}

export interface AgentCatalogueState {
  list(orgId: OrgId): Promise<AgentCatalogueRow[]>;
  put(orgId: OrgId, row: AgentCatalogueRow): Promise<void>;
}

/** Kept in memory: for tests. Each organisation has its own rows. */
export class MemoryAgentCatalogueState implements AgentCatalogueState {
  private readonly orgs = new Map<string, Map<string, AgentCatalogueRow>>();
  async list(orgId: OrgId): Promise<AgentCatalogueRow[]> {
    return [...(this.orgs.get(orgId)?.values() ?? [])].map((r) => structuredClone(r));
  }
  async put(orgId: OrgId, row: AgentCatalogueRow): Promise<void> {
    let rows = this.orgs.get(orgId);
    if (!rows) this.orgs.set(orgId, (rows = new Map()));
    rows.set(row.id, structuredClone(row));
  }
}

/**
 * Kept beside the organisation's agent pool, in the same directory as its registry: one small file per organisation, so
 * the decisions live and move with the pool they are about.
 */
export class FileAgentCatalogueState implements AgentCatalogueState {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly dirOf: (orgId: OrgId) => string) {}

  async list(orgId: OrgId): Promise<AgentCatalogueRow[]> {
    try {
      const raw = JSON.parse(await readFile(join(this.dirOf(orgId), 'catalogue.json'), 'utf8')) as {
        agents?: AgentCatalogueRow[];
      };
      return Array.isArray(raw.agents) ? raw.agents : [];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
  }

  put(orgId: OrgId, row: AgentCatalogueRow): Promise<void> {
    const work = async () => {
      const dir = this.dirOf(orgId);
      await mkdir(dir, { recursive: true });
      const rows = (await this.list(orgId)).filter((r) => r.id !== row.id);
      rows.push(row);
      rows.sort((a, b) => a.id.localeCompare(b.id));
      const file = join(dir, 'catalogue.json');
      const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
      await writeFile(temp, `${JSON.stringify({ version: 1, agents: rows }, null, 2)}\n`, {
        mode: 0o600,
      });
      await rename(temp, file);
    };
    const run = this.tail.then(work, work);
    this.tail = run.catch(() => undefined);
    return run;
  }
}

/** An agent of a pack as the Studio reads it, for saying which teams have a catalogue agent. */
export interface PackAgentEntry {
  where: CatalogueAgentUse['where'];
  pack: string;
  agent: string;
  /** `repo@ref#dir` for an agent from git. */
  source?: string | undefined;
}

/** An agent the organisation installed in its pool, with the tool entries of its config. */
export interface InstalledAgent {
  definition: AgentDefinition;
  tools: { name: string; target: string }[];
}

export interface AgentCatalogueOptions {
  shipped: readonly ReviewedAgent[];
  state: AgentCatalogueState;
  /** The agents the organisation installed from git. */
  installed: (orgId: OrgId) => Promise<InstalledAgent[]>;
  /** The organisation's tool catalogue: every tool with its status. */
  tools: (orgId: OrgId) => Promise<Tool[]>;
  /** The backends this instance has, and whether each may be used. */
  backends: () => { id: string; label: string; allowed: boolean }[];
  /** Every agent of every team this organisation has, in its drafts and its packs in use. */
  uses?: (orgId: OrgId) => Promise<PackAgentEntry[]>;
  audit: (
    orgId: OrgId,
    kind: string,
    actor: ActorRef,
    subject: { type: string; id: string },
    detail: Record<string, unknown>,
  ) => Promise<void>;
  now?: () => Date;
}

type Entry =
  | { origin: 'reviewed'; latest: ReviewedAgent; row: AgentCatalogueRow | undefined }
  | { origin: 'installed'; agent: InstalledAgent; row: AgentCatalogueRow | undefined };

const idOf = (e: Entry): string => (e.origin === 'reviewed' ? e.latest.id : e.agent.definition.id);

const firstSentence = (text: string): string => {
  const m = /^(.{1,200}?[.!?])(\s|$)/s.exec(text.trim());
  return (m ? m[1]! : text.trim().slice(0, 200)) || 'No description.';
};

const sameRepo = (a: string, b: string): boolean => {
  const norm = (u: string) =>
    u
      .trim()
      .replace(/^[a-z+]+:\/\//i, '')
      .replace(/^git@([^:]+):/, '$1/')
      .replace(/\.git$/, '')
      .replace(/\/+$/, '')
      .toLowerCase();
  return norm(a) === norm(b);
};

/**
 * The agent catalogue of each organisation: the agent pool, described so an agent can be found by what it is for. It
 * holds the reviewed agents that ship with Krama together with the organisation's decision about each, and shows the
 * agents the organisation installed from git. It only describes: choosing an agent writes it into a pack, and a run reads
 * the pack, never this.
 */
export class AgentCatalogueService {
  private readonly now: () => Date;

  constructor(private readonly o: AgentCatalogueOptions) {
    this.now = o.now ?? (() => new Date());
  }

  private async entries(orgId: OrgId): Promise<Entry[]> {
    const rows = new Map((await this.o.state.list(orgId)).map((r) => [r.id, r]));
    return [
      ...this.o.shipped.map((latest): Entry => ({
        origin: 'reviewed',
        latest,
        row: rows.get(latest.id),
      })),
      ...(await this.o.installed(orgId)).map((agent): Entry => ({
        origin: 'installed',
        agent,
        row: rows.get(agent.definition.id),
      })),
    ];
  }

  private async entry(orgId: OrgId, id: string): Promise<Entry> {
    const e = (await this.entries(orgId)).find((x) => idOf(x) === id);
    if (!e) throw new AgentCatalogueError('not_found', `There is no agent ${id} in the catalogue`);
    return e;
  }

  /**
   * A reviewed agent is a candidate until a person allows it. An installed one was reviewed and consented to by the
   * administrator who installed it, so it is allowed until someone blocks it.
   */
  private statusOf(e: Entry): ToolStatus {
    return e.row?.status ?? (e.origin === 'installed' ? 'allowed' : 'candidate');
  }

  private usable(): string[] {
    return this.o
      .backends()
      .filter((b) => b.allowed)
      .map((b) => b.id);
  }

  private view(e: Entry, tools: readonly Tool[]): CatalogueAgent {
    const decided = {
      status: this.statusOf(e),
      ...(e.row?.allowedBy ? { allowedBy: e.row.allowedBy } : {}),
      ...(e.row?.allowedAt ? { allowedAt: e.row.allowedAt } : {}),
    };
    if (e.origin === 'reviewed') {
      const a = e.row?.pinned ?? e.latest;
      const carried = a.tools.map((id) => ({ id, tool: tools.find((t) => t.id === id) }));
      return {
        id: a.id,
        name: a.name,
        purpose: a.purpose,
        description: a.description,
        purposes: a.purposes,
        origin: 'reviewed',
        version: a.version,
        // Krama writes it for the backend chosen; with tools, for the backends it can write a tool for.
        backends: this.o
          .backends()
          .map((b) => b.id)
          .filter((b) => !a.tools.length || (TOOL_BACKENDS as readonly string[]).includes(b)),
        tools: carried.map(({ id, tool }) => ({
          name: id,
          label: tool?.name ?? id,
          ...(tool ? { tool: id, risk: tool.risk, status: tool.status } : {}),
        })),
        secrets: carried.flatMap(({ tool }) =>
          (tool?.needs.secrets ?? []).map((s) => ({
            variable: s.variable,
            description: s.description,
          })),
        ),
        cost: a.cost,
        risk: a.risk,
        riskNote: a.riskNote,
        source: { kind: 'embedded' },
        ...(e.row?.pinned && e.row.pinned.version !== e.latest.version
          ? { update: { version: e.latest.version } }
          : {}),
        ...decided,
      };
    }
    const d = e.agent.definition;
    const carried = e.agent.tools.map((t) => ({ entry: t, match: matchTool(tools, t) }));
    const found = (id: string) => tools.find((t) => t.id === id);
    const described = new Map<string, string | undefined>(
      Object.keys(d.backend.secrets ?? {}).map((v) => [v, undefined]),
    );
    for (const c of carried)
      for (const s of c.match?.tool.needs.secrets ?? []) described.set(s.variable, s.description);
    const perMillion = d.costHint?.perMillionTokens?.amount;
    return {
      id: d.id,
      name: d.name,
      purpose: firstSentence(d.description),
      description: d.description,
      purposes: d.capabilities,
      origin: 'installed',
      version: d.source.sha ?? '',
      backends: [d.backend.wrapper],
      tools: carried.map(({ entry, match }) => {
        const tool = match && found(match.tool.id);
        return {
          name: entry.name,
          label: tool?.name ?? entry.name,
          ...(tool ? { tool: tool.id, risk: tool.risk, status: tool.status } : {}),
        };
      }),
      secrets: [...described].map(([variable, description]) => ({
        variable,
        ...(description ? { description } : {}),
      })),
      cost:
        perMillion !== undefined
          ? {
              level: 'unknown',
              note: `Its author says about ${perMillion} USD for each million tokens${d.backend.model ? ` on ${d.backend.model}` : ''}.`,
            }
          : {
              level: 'unknown',
              note: d.backend.model
                ? `Its author gave no indication. It runs on the model ${d.backend.model}.`
                : 'Its author gave no indication.',
            },
      ...riskFromTools(carried.map((c) => ({ risk: c.match && found(c.match.tool.id)?.risk }))),
      source: {
        kind: 'git',
        git: `${d.source.url}@${d.source.sha}${d.source.path ? `#${d.source.path}` : ''}`,
      },
      ...decided,
    };
  }

  /**
   * The agents, or the ones a question asked in plain words fits, best first. With a question, an empty answer means
   * nothing fits.
   */
  async list(
    orgId: OrgId,
    q: {
      q?: string | undefined;
      status?: ToolStatus | undefined;
      origin?: CatalogueAgentOrigin | undefined;
    } = {},
  ): Promise<CatalogueAgent[]> {
    const tools = await this.o.tools(orgId);
    const all = (await this.entries(orgId))
      .map((e) => this.view(e, tools))
      .filter((a) => (!q.status || a.status === q.status) && (!q.origin || a.origin === q.origin));
    return rankAgents(all, q.q);
  }

  async get(
    orgId: OrgId,
    id: string,
    places: readonly ToolPlaceFacts[],
  ): Promise<CatalogueAgentDetail> {
    const e = await this.entry(orgId, id);
    const tools = await this.o.tools(orgId);
    const agent = this.view(e, tools);
    const all = this.o.backends();
    const backends = agent.backends.map((b) => ({
      id: b,
      label: all.find((x) => x.id === b)?.label ?? b,
    }));
    const known = agent.tools.flatMap((t) => {
      const def = t.tool ? tools.find((x) => x.id === t.tool) : undefined;
      return def ? [{ label: t.label, def }] : [];
    });
    return {
      ...agent,
      places: places.map((p) =>
        canRunAgent(
          { kind: p.kind, label: p.label, ...(p.kind === 'runner' ? { id: p.id } : {}) },
          {
            backends,
            usable: this.usable(),
            perTool: known.map((k) => ({ label: k.label, place: canRun(k.def, p) })),
            unknownTools: agent.tools.filter((t) => !t.tool).map((t) => t.name),
          },
        ),
      ),
      usedBy: e.origin === 'installed' ? await this.usedBy(orgId, e.agent.definition) : [],
      usesTracked: e.origin === 'installed',
      ...(e.origin === 'reviewed'
        ? { instructions: (e.row?.pinned ?? e.latest).instructions }
        : {}),
    };
  }

  /** The teams that refer to an installed agent, told from each team's own git reference. */
  private async usedBy(orgId: OrgId, d: AgentDefinition): Promise<CatalogueAgentUse[]> {
    if (!d.source.url) return [];
    const path = (d.source.path ?? '').replace(/^\/+|\/+$/g, '');
    const out: CatalogueAgentUse[] = [];
    for (const u of (await this.o.uses?.(orgId)) ?? []) {
      if (!u.source) continue;
      const s = parseGitSource(u.source);
      if ('error' in s || !sameRepo(s.url, d.source.url) || s.path !== path) continue;
      out.push({ where: u.where, pack: u.pack, agent: u.agent, ref: s.ref });
    }
    return out;
  }

  async update(
    orgId: OrgId,
    id: string,
    by: ActorRef,
    patch: { status: ToolStatus },
  ): Promise<CatalogueAgent> {
    const e = await this.entry(orgId, id);
    const at = this.now().toISOString();
    const row: AgentCatalogueRow = { id, status: patch.status, updatedAt: at };
    const tools = await this.o.tools(orgId);
    let kind: string;
    if (patch.status === 'allowed') {
      // Allowing is looking at the agent as it is now: that version is pinned.
      if (e.origin === 'reviewed') row.pinned = e.latest;
      row.allowedBy = by.id;
      row.allowedAt = at;
      kind = 'agent.allowed';
    } else if (patch.status === 'blocked') {
      if (e.origin === 'reviewed' && e.row?.pinned) row.pinned = e.row.pinned;
      kind = 'agent.blocked';
    } else kind = 'agent.unallowed';
    const after = this.view({ ...e, row } as Entry, tools);
    await this.o.state.put(orgId, row);
    await this.o.audit(
      orgId,
      kind,
      by,
      { type: 'catalogue_agent', id },
      {
        origin: after.origin,
        version: after.version,
        risk: after.risk,
        tools: after.tools.map((t) => t.tool ?? t.name),
        // Names only, never a value.
        secrets: after.secrets.map((s) => s.variable),
      },
    );
    return after;
  }

  /**
   * What choosing an agent writes into a pack, without waiting: for a change to a draft that is applied in one go. Only an
   * allowed agent is ever written out, and one that is not in the catalogue is refused in words a person can act on.
   */
  async writer(orgId: OrgId): Promise<(id: string) => CatalogueAgentWrite> {
    const all = await this.entries(orgId);
    return (id) => {
      const e = all.find((x) => idOf(x) === id);
      if (!e)
        throw new AgentCatalogueError(
          'not_found',
          `There is no agent ${id} in the catalogue. Search the agents and choose one that is listed, or make a new agent; do not write a reference by hand.`,
        );
      const status = this.statusOf(e);
      const name = e.origin === 'reviewed' ? e.latest.name : e.agent.definition.name;
      if (status !== 'allowed')
        throw new AgentCatalogueError(
          'conflict',
          status === 'blocked'
            ? `${name} is blocked in this organisation.`
            : `${name} is not allowed here yet. An administrator has to allow it first.`,
        );
      if (e.origin === 'installed') {
        const s = e.agent.definition.source;
        if (!s.url || !s.sha)
          throw new AgentCatalogueError(
            'conflict',
            `${name} has no git source to refer to, so it cannot be added to a team.`,
          );
        // The commit, not the branch or tag it was installed from: the pack says exactly which agent it means.
        return { kind: 'git', source: `${s.url}@${s.sha}${s.path ? `#${s.path}` : ''}` };
      }
      const a = e.row?.pinned ?? e.latest;
      return {
        kind: 'embedded',
        role: a.role,
        description: a.purpose,
        instructions: a.instructions,
        skills: a.skills,
        tools: a.tools,
        ...(e.latest.pin
          ? {
              pinned: (backend: string) =>
                this.o.backends().some((b) => b.id === backend)
                  ? `${e.latest.pin!.url}@${e.latest.pin!.sha}#${e.latest.pin!.dir}/${backend}`
                  : undefined,
            }
          : {}),
      };
    };
  }
}
