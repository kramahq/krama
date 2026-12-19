import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ActorRef,
  AgentDefinition,
  CatalogueAgent,
  CatalogueAgentDetail,
  CatalogueAgentKind,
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

/** An agent of a pack as the Studio reads it: where it is, and what its pack says of it. Names only, never a secret. */
export interface PackAgentEntry {
  where: CatalogueAgentUse['where'];
  pack: string;
  agent: string;
  /**
   * `own`: written inside the pack's file. `git`: a directory in a repository. `external`: run by someone else. Absent:
   * told from `source` (an agent from git when there is one).
   */
  kind?: 'own' | 'git' | 'external' | undefined;
  /** `repo@ref#dir` for an agent from git. */
  source?: string | undefined;
  role?: string | undefined;
  description?: string | undefined;
  /** The backend its config is written for, when that could be read. */
  backend?: string | undefined;
  model?: string | undefined;
  tools?: readonly { name: string; target: string }[] | undefined;
  /** The variables its pack binds a secret to. */
  secrets?: readonly string[] | undefined;
  /** For an external agent: its address, how it is called, and the name of the secret its pack gives it. */
  external?:
    | { agentCardUrl: string; auth?: string | undefined; tokenSecret?: string | undefined }
    | undefined;
}

/** An agent the organisation installed in its pool, with the tool entries of its config. */
export interface InstalledAgent {
  definition: AgentDefinition;
  tools: { name: string; target: string }[];
}

/** An agent made here and kept in the organisation's git home: one directory of one repository, at a commit. */
export interface HomeAgent {
  /** The name the repository has in the organisation's settings. */
  repository: string;
  /** The repository's address, with no credential in it. */
  url: string;
  /** Its directory in the repository: `agents/<name>/<backend>`. */
  dir: string;
  /** The newest commit that changed that directory. */
  sha: string;
  name: string;
  backend: string;
  description: string;
  /** Words it is found by: the skills and tags of its agent card. */
  purposes: string[];
  model?: string | undefined;
  tools: { name: string; target: string }[];
  /** The variables its config reads. */
  secrets: string[];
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
  /** The agents kept in the organisation's git home. Absent: there is no git home here. */
  home?: (orgId: OrgId) => Promise<HomeAgent[]>;
  audit: (
    orgId: OrgId,
    kind: string,
    actor: ActorRef,
    subject: { type: string; id: string },
    detail: Record<string, unknown>,
  ) => Promise<void>;
  now?: () => Date;
}

type Row = AgentCatalogueRow | undefined;
type Entry =
  | { origin: 'reviewed'; latest: ReviewedAgent; row: Row }
  | { origin: 'installed'; agent: InstalledAgent; row: Row }
  | { origin: 'home'; id: string; agent: HomeAgent; row: Row }
  /** An agent with a place of its own that no list above has: found in packs, by the reference each pack holds. */
  | {
      origin: 'pack';
      id: string;
      found: 'git' | 'external';
      uses: PackAgentEntry[];
      row: Row;
    }
  /** An agent written inside one pack. */
  | { origin: 'pack'; id: string; found: 'own'; uses: [PackAgentEntry]; row: Row };

const idOf = (e: Entry): string =>
  e.origin === 'reviewed' ? e.latest.id : e.origin === 'installed' ? e.agent.definition.id : e.id;

const firstSentence = (text: string): string => {
  const m = /^(.{1,200}?[.!?])(\s|$)/s.exec(text.trim());
  return (m ? m[1]! : text.trim().slice(0, 200)) || 'No description.';
};

const normRepo = (u: string): string =>
  u
    .trim()
    .replace(/^[a-z+]+:\/\//i, '')
    .replace(/^git@([^:]+):/, '$1/')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
/** Whether two addresses name the same repository, however each is written. */
export const sameRepo = (a: string, b: string): boolean => normRepo(a) === normRepo(b);
export const cleanPath = (p: string | undefined): string => (p ?? '').replace(/^\/+|\/+$/g, '');

/** An id the catalogue makes for an agent it found: a letter for what it is, and twelve characters of what names it. */
const madeId = (letter: 'h' | 'g' | 'x' | 'p', ...parts: string[]): string =>
  `${letter}-${createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 12)}`;

/** The catalogue's id for an agent of the git home: the same wherever it is asked for. */
export const homeAgentId = (url: string, dir: string): string =>
  madeId('h', normRepo(url), cleanPath(dir));

const title = (id: string): string =>
  id.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const packWords = (u: Pick<PackAgentEntry, 'where' | 'pack'>): string =>
  u.where === 'studio' ? `the pack ${u.pack}` : `the installed pack ${u.pack}`;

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
    const installed = await this.o.installed(orgId);
    const home = (await this.o.home?.(orgId).catch(() => [])) ?? [];
    const out: Entry[] = [
      ...this.o.shipped.map((latest): Entry => ({
        origin: 'reviewed',
        latest,
        row: rows.get(latest.id),
      })),
      ...installed.map((agent): Entry => ({
        origin: 'installed',
        agent,
        row: rows.get(agent.definition.id),
      })),
      ...home.map((agent): Entry => {
        const id = homeAgentId(agent.url, agent.dir);
        return { origin: 'home', id, agent, row: rows.get(id) };
      }),
    ];
    // What the packs hold. An agent a list above already has is that agent, and is not listed a second time.
    const grouped = new Map<string, Entry & { origin: 'pack' }>();
    for (const u of (await this.o.uses?.(orgId).catch(() => [])) ?? []) {
      const kind = u.kind ?? (u.source ? 'git' : undefined);
      if (kind === 'own') {
        const id = madeId('p', u.where, u.pack, u.agent);
        grouped.set(id, { origin: 'pack', id, found: 'own', uses: [u], row: undefined });
      } else if (kind === 'external' && u.external?.agentCardUrl) {
        const id = madeId('x', u.external.agentCardUrl.trim());
        const have = grouped.get(id);
        if (have) have.uses.push(u);
        else
          grouped.set(id, { origin: 'pack', id, found: 'external', uses: [u], row: rows.get(id) });
      } else if (kind === 'git' && u.source) {
        const s = parseGitSource(u.source);
        if ('error' in s || out.some((e) => this.refersTo(e, s))) continue;
        const id = madeId('g', normRepo(s.url), s.path);
        const have = grouped.get(id);
        if (have) have.uses.push(u);
        else grouped.set(id, { origin: 'pack', id, found: 'git', uses: [u], row: rows.get(id) });
      }
    }
    return [...out, ...grouped.values()];
  }

  /** Whether a git reference a pack holds names this agent, whatever commit it pins. */
  private refersTo(e: Entry, s: { url: string; path: string }): boolean {
    if (e.origin === 'installed') {
      const d = e.agent.definition.source;
      return !!d.url && sameRepo(s.url, d.url) && s.path === cleanPath(d.path);
    }
    if (e.origin === 'home')
      return sameRepo(s.url, e.agent.url) && s.path === cleanPath(e.agent.dir);
    if (e.origin === 'reviewed') {
      const pin = e.latest.pin;
      // One directory for each backend under the agent's own.
      return !!pin && sameRepo(s.url, pin.url) && s.path.startsWith(`${cleanPath(pin.dir)}/`);
    }
    if (e.found !== 'git') return false;
    const own = parseGitSource(e.uses[0]!.source ?? '');
    return !('error' in own) && sameRepo(s.url, own.url) && s.path === own.path;
  }

  private async entry(orgId: OrgId, id: string): Promise<Entry> {
    const e = (await this.entries(orgId)).find((x) => idOf(x) === id);
    if (!e) throw new AgentCatalogueError('not_found', `There is no agent ${id} in the catalogue`);
    return e;
  }

  /**
   * A reviewed agent is a candidate until a person allows it, and so is an agent only known from a reference in a pack:
   * nobody here looked at it. An installed one was reviewed and consented to by the administrator who installed it, and one
   * in the git home was made by the organisation's own people, so each is allowed until someone blocks it. An agent that
   * is part of a pack is never offered to another pack, so there is nothing to allow: it stays a candidate.
   */
  private statusOf(e: Entry): ToolStatus {
    if (e.origin === 'pack' && e.found === 'own') return 'candidate';
    return (
      e.row?.status ?? (e.origin === 'installed' || e.origin === 'home' ? 'allowed' : 'candidate')
    );
  }

  private usable(): string[] {
    return this.o
      .backends()
      .filter((b) => b.allowed)
      .map((b) => b.id);
  }

  /** An agent told from its config: the tools it carries matched to the tool catalogue, and what follows from them. */
  private described(
    tools: readonly Tool[],
    a: {
      entries: readonly { name: string; target: string }[];
      secrets: readonly string[];
      model?: string | undefined;
      costHint?: number | undefined;
      /** Its config could not be read (a repository that was not fetched), so its tools are not known. */
      unread?: boolean;
    },
  ): Pick<CatalogueAgent, 'tools' | 'secrets' | 'cost' | 'risk' | 'riskNote'> {
    const carried = a.entries.map((t) => ({ entry: t, match: matchTool(tools, t) }));
    const found = (id: string) => tools.find((t) => t.id === id);
    const described = new Map<string, string | undefined>(a.secrets.map((v) => [v, undefined]));
    for (const c of carried)
      for (const s of c.match?.tool.needs.secrets ?? []) described.set(s.variable, s.description);
    return {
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
        a.costHint !== undefined
          ? {
              level: 'unknown',
              note: `Its author says about ${a.costHint} USD for each million tokens${a.model ? ` on ${a.model}` : ''}.`,
            }
          : {
              level: 'unknown',
              note: a.model
                ? `Its author gave no indication. It runs on the model ${a.model}.`
                : 'Its author gave no indication.',
            },
      ...(a.unread
        ? {
            risk: 'unknown' as const,
            riskNote:
              'Its files could not be read from here, so Krama cannot tell which tools it carries or what it can change.',
          }
        : riskFromTools(carried.map((c) => ({ risk: c.match && found(c.match.tool.id)?.risk })))),
    };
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
      const pin = e.latest.pin;
      return {
        id: a.id,
        name: a.name,
        purpose: a.purpose,
        description: a.description,
        purposes: a.purposes,
        origin: 'reviewed',
        kind: 'independent',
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
        // What a pack is given is the pinned directory for its backend, so that is what is shown; the whole agent is
        // written only where there is no such directory.
        source: pin
          ? { kind: 'git', git: `${pin.url}@${pin.sha}#${pin.dir}`, perBackend: true }
          : { kind: 'embedded' },
        ...(e.row?.pinned && e.row.pinned.version !== e.latest.version
          ? { update: { version: e.latest.version } }
          : {}),
        ...decided,
      };
    }
    if (e.origin === 'installed') {
      const d = e.agent.definition;
      return {
        id: d.id,
        name: d.name,
        purpose: firstSentence(d.description),
        description: d.description,
        purposes: d.capabilities,
        origin: 'installed',
        kind: 'independent',
        version: d.source.sha ?? '',
        backends: [d.backend.wrapper],
        ...this.described(tools, {
          entries: e.agent.tools,
          secrets: Object.keys(d.backend.secrets ?? {}),
          model: d.backend.model,
          costHint: d.costHint?.perMillionTokens?.amount,
        }),
        source: {
          kind: 'git',
          git: `${d.source.url}@${d.source.sha}${d.source.path ? `#${d.source.path}` : ''}`,
        },
        ...decided,
      };
    }
    if (e.origin === 'home') {
      const a = e.agent;
      return {
        id: e.id,
        name: a.name,
        purpose: firstSentence(a.description),
        description: a.description || 'No description.',
        purposes: a.purposes,
        origin: 'home',
        kind: 'independent',
        version: a.sha,
        backends: [a.backend],
        ...this.described(tools, { entries: a.tools, secrets: a.secrets, model: a.model }),
        source: { kind: 'git', git: `${a.url}@${a.sha}#${cleanPath(a.dir)}` },
        ...decided,
      };
    }
    const u = e.uses[0]!;
    const description = u.description?.trim() ?? '';
    const base = {
      id: e.id,
      name: u.role?.trim() || title(u.agent),
      purpose: description ? firstSentence(description) : 'No description.',
      purposes: [] as string[],
      origin: 'pack' as const,
      ...decided,
    };
    if (e.found === 'own')
      return {
        ...base,
        description:
          description || `An agent written inside ${packWords(u)}. It has no description there.`,
        kind: 'part_of_pack',
        partOf: { where: u.where, pack: u.pack, agent: u.agent },
        version: '',
        backends: u.backend ? [u.backend] : [],
        ...this.described(tools, {
          entries: u.tools ?? [],
          secrets: u.secrets ?? [],
          model: u.model,
        }),
        source: { kind: 'config' },
      };
    const foundIn = e.uses.map((x) => {
      const s = x.source ? parseGitSource(x.source) : undefined;
      return {
        where: x.where,
        pack: x.pack,
        agent: x.agent,
        ...(s && !('error' in s) ? { ref: s.ref } : {}),
      };
    });
    if (e.found === 'external')
      return {
        ...base,
        description:
          description || 'An agent someone else runs. The pack that has it did not describe it.',
        kind: 'independent',
        foundIn,
        version: '',
        backends: [],
        tools: [],
        secrets: [],
        cost: { level: 'unknown', note: 'Whoever runs it decides what it costs.' },
        risk: 'unknown',
        riskNote:
          'Someone else runs it, at an address outside Krama. What is sent to it leaves this instance, and Krama cannot tell what it does with it or what it can change.',
        source: { kind: 'external', agentCardUrl: u.external!.agentCardUrl.trim() },
      };
    const s = parseGitSource(u.source!) as { url: string; ref: string; path: string };
    return {
      ...base,
      description:
        description || `An agent kept in a git repository. ${packWords(u)} did not describe it.`,
      kind: 'independent',
      foundIn,
      version: s.ref,
      backends: u.backend ? [u.backend] : [],
      ...this.described(tools, {
        entries: u.tools ?? [],
        secrets: u.secrets ?? [],
        model: u.model,
        unread: !u.backend,
      }),
      source: { kind: 'git', git: `${s.url}@${s.ref}${s.path ? `#${s.path}` : ''}` },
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
      kind?: CatalogueAgentKind | undefined;
    } = {},
  ): Promise<CatalogueAgent[]> {
    const tools = await this.o.tools(orgId);
    const all = (await this.entries(orgId))
      .map((e) => this.view(e, tools))
      .filter(
        (a) =>
          (!q.status || a.status === q.status) &&
          (!q.origin || a.origin === q.origin) &&
          (!q.kind || a.kind === q.kind),
      );
    return rankAgents(all, q.q);
  }

  async get(
    orgId: OrgId,
    id: string,
    places: readonly ToolPlaceFacts[],
  ): Promise<CatalogueAgentDetail> {
    const all = await this.entries(orgId);
    const e = all.find((x) => idOf(x) === id);
    if (!e) throw new AgentCatalogueError('not_found', `There is no agent ${id} in the catalogue`);
    const tools = await this.o.tools(orgId);
    const agent = this.view(e, tools);
    const backendList = this.o.backends();
    const backends = agent.backends.map((b) => ({
      id: b,
      label: backendList.find((x) => x.id === b)?.label ?? b,
    }));
    const known = agent.tools.flatMap((t) => {
      const def = t.tool ? tools.find((x) => x.id === t.tool) : undefined;
      return def ? [{ label: t.label, def }] : [];
    });
    const elsewhere = agent.source.kind === 'external';
    // A reviewed agent written whole into a pack (for a model chosen by hand) carries no link back, so the teams that
    // name its pinned directory are listed and the list is said to be incomplete.
    const tracked = e.origin !== 'reviewed';
    return {
      ...agent,
      places: elsewhere
        ? []
        : places.map((p) =>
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
      usedBy:
        e.origin === 'pack'
          ? e.found === 'own'
            ? [{ where: e.uses[0].where, pack: e.uses[0].pack, agent: e.uses[0].agent }]
            : (agent.foundIn ?? [])
          : tracked || e.latest.pin
            ? await this.usedBy(orgId, e)
            : [],
      usesTracked: tracked,
      ...(e.origin === 'reviewed'
        ? { instructions: (e.row?.pinned ?? e.latest).instructions }
        : {}),
    };
  }

  /** The teams that refer to an agent kept in git, told from each team's own git reference. */
  private async usedBy(orgId: OrgId, e: Entry): Promise<CatalogueAgentUse[]> {
    const out: CatalogueAgentUse[] = [];
    for (const u of (await this.o.uses?.(orgId)) ?? []) {
      if (!u.source) continue;
      const s = parseGitSource(u.source);
      if ('error' in s || !this.refersTo(e, s)) continue;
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
    if (e.origin === 'pack' && e.found === 'own')
      throw new AgentCatalogueError(
        'conflict',
        `${title(e.uses[0].agent)} is part of ${packWords(e.uses[0])}. It is not offered to other packs, so there is nothing to allow or block. Make it independent in that pack first.`,
      );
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
   * allowed agent is ever written out, and one that is not in the catalogue is refused in words a person can act on. What
   * is written is always a reference (a commit in git, or an address): an agent that is part of a pack has no place of
   * its own to refer to, and is refused until it is made independent. Its config is never copied into a second pack.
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
      if (e.origin === 'pack' && e.found === 'own')
        throw new AgentCatalogueError(
          'conflict',
          `${title(e.uses[0].agent)} is part of ${packWords(e.uses[0])} and belongs to it only. Make it independent in that pack first; then any pack can use it by reference.`,
        );
      const status = this.statusOf(e);
      const name =
        e.origin === 'reviewed'
          ? e.latest.name
          : e.origin === 'installed'
            ? e.agent.definition.name
            : e.origin === 'home'
              ? e.agent.name
              : e.uses[0]!.role?.trim() || title(e.uses[0]!.agent);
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
      if (e.origin === 'home')
        return {
          kind: 'git',
          source: `${e.agent.url}@${e.agent.sha}#${cleanPath(e.agent.dir)}`,
        };
      if (e.origin === 'pack') {
        const u = e.uses[0]!;
        if (e.found === 'external')
          return {
            kind: 'external',
            agentCardUrl: u.external!.agentCardUrl.trim(),
            description: u.description?.trim() || `${name}, run by someone else.`,
            ...(u.external!.auth ? { auth: u.external!.auth } : {}),
            ...(u.external!.tokenSecret ? { tokenSecret: u.external!.tokenSecret } : {}),
          };
        // The same reference the other pack holds, so both name the same commit.
        return { kind: 'git', source: u.source! };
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
