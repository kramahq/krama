import {
  agentBlock,
  type AgentBlock,
  type StudioAgentSource,
  type StudioChange,
  type ToolApproval,
  type ToolServer,
} from '@kramahq/contract';
import { parse as parseYaml } from 'yaml';
import { applyTextEdits, type Json, type TextEdit } from './edit.js';
import {
  agentsOf,
  backendOf,
  isObj,
  promptKey,
  reaches,
  str,
  type BackendInfo,
  type Obj,
} from './outline.js';
import { newSkill, readSkill, rewriteSkill } from './skill-file.js';
import { ProcessError, addStop, removeStop, setStop, writeSteps } from './process.js';

/** A change that cannot be made, said so a person can do something about it. `field` is the part of the change at fault. */
export class ChangeError extends Error {
  constructor(
    message: string,
    readonly field = 'change',
  ) {
    super(message);
    this.name = 'ChangeError';
  }
}

export type FileWrite =
  { path: string; content: string; encoding?: 'utf8' | 'base64' } | { path: string; delete: true };

export interface Expanded {
  /** Edits to the pack file, in order. */
  edits: TextEdit[];
  /** Files beside it. */
  files: FileWrite[];
  /** The whole pack file, when the change replaces it. */
  text?: string;
}

/** Where a skill of an agent is kept in its pack. */
const skillDir = (agent: string, name: string): string => `./agents/${agent}/skills/${name}`;

/**
 * Names a skill in the agent's config: in the block it has, and in `workspace` when it has none yet. An agent with both
 * names of the block would not start, so the old name is added to where it is in use.
 */
const giveSkill = (agent: string, block: AgentBlock | undefined, dir: string): TextEdit[] =>
  block?.skills.includes(dir)
    ? []
    : [
        {
          op: 'insert',
          path: ['agents', agent, 'config', block?.name ?? 'workspace', 'skills'],
          value: dir,
        },
      ];

const fromBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** What a skill copied from a repository is called when nobody says: its folder, or the repository when it is all of it. */
export const skillNameOf = (from: { git: string; path: string }): string =>
  (
    from.path.replace(/\/+$/, '').split('/').pop() ||
    from.git
      .replace(/(\.git)?\/*$/, '')
      .split(/[/:]/)
      .pop()!
  )
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** An address without a name or password in it: what is said of a change is kept in the pack's history. */
const withoutLogin = (url: string): string => url.replace(/^([a-z]+:\/\/)[^/@]*@/i, '$1');

/** The tools of an MCP server as Claude's `allowedTools` names them: all of them, or one. */
const ofServer = (name: string) => (t: unknown) =>
  t === `mcp__${name}` || (typeof t === 'string' && t.startsWith(`mcp__${name}__`));

const claudeTools = (config: Obj, key: string): unknown[] => {
  const section = config[key];
  return isObj(section) && Array.isArray(section['allowedTools']) ? section['allowedTools'] : [];
};

/**
 * What lets an agent use a tool it was given. Claude refuses every call to a tool nobody allowed beforehand, and asks a
 * person only when it is told to: so the tool is allowed, or the agent asks. The other backends have it in the tool's own
 * entry (Codex) or use a tool without asking, whatever is written.
 */
function allowTool(
  agent: string,
  config: Obj,
  backend: BackendInfo | undefined,
  name: string,
  approval: ToolApproval,
): TextEdit[] {
  if (backend?.id !== 'a2a-claude') return [];
  const list = claudeTools(config, backend.providerKey);
  const path = ['agents', agent, 'config', backend.providerKey, 'allowedTools'];
  if (approval === 'unattended')
    return list.some((t) => t === `mcp__${name}`)
      ? []
      : [{ op: 'set', path, value: [...list, `mcp__${name}`] as Json }];
  const asks = isObj(config['interactions']) && config['interactions']['mode'] !== undefined;
  return [
    ...forgetTool(agent, config, backend, name),
    ...(asks
      ? []
      : [
          {
            op: 'set' as const,
            path: ['agents', agent, 'config', 'interactions', 'mode'],
            value: 'ask' as Json,
          },
        ]),
  ];
}

/** Takes a tool off the list of what Claude may use without asking, so a later tool of that name starts with nothing. */
function forgetTool(
  agent: string,
  config: Obj,
  backend: BackendInfo | undefined,
  name: string,
): TextEdit[] {
  if (backend?.id !== 'a2a-claude') return [];
  const list = claudeTools(config, backend.providerKey);
  const left = list.filter((t) => !ofServer(name)(t));
  if (left.length === list.length) return [];
  const path = ['agents', agent, 'config', backend.providerKey, 'allowedTools'];
  return [left.length ? { op: 'set', path, value: left as Json } : { op: 'remove', path }];
}

export interface ChangeContext {
  /** The pack file as data, as it is before this change. */
  manifest: unknown;
  /** The backends this instance may use, the first being the default for a new agent. */
  backends: readonly BackendInfo[];
  /** The git source of an agent in the pool, by its definition id. */
  poolSource?: (definition: string) => string | undefined;
  /**
   * What an agent of the agent catalogue is written into a pack as: a git source pinned to a commit, or what its whole
   * config is made from. It throws, with words for a person, when there is no such agent or it is not allowed here.
   * Absent: this instance has no agent catalogue to choose from.
   */
  catalogueAgent?: (id: string) => CatalogueAgentWrite;
  /**
   * Where an agent of this pack was kept when it was made independent: `repo@commit#dir`, written by the host before the
   * change is applied (the commit is the host's to make). Nothing for an agent that was not. Absent: this instance has no
   * git home to keep an independent agent in.
   */
  independent?: (agent: string) => string | undefined;
  /**
   * What an agent this pack takes from git is made of, read by the host from the commit the pack pins, for bringing it
   * back into the pack: its config, with its paths pointing at the files written beside the pack, and those files.
   * Nothing for an agent that was not read. Absent: this instance cannot read it.
   */
  inPack?: (agent: string) => { config: Record<string, unknown>; files: FileWrite[] } | undefined;
  /** What a file of the pack says, by path, for changing a part of it. Nothing for one that is not there. */
  packFile?: (path: string) => string | undefined;
  /**
   * Writes a catalogue tool for a backend: the name of the entry and the entry itself. It throws, with words for a
   * person, when there is no such tool or it is not allowed. Absent: this instance has no catalogue to choose from.
   */
  tool?: (
    id: string,
    backend: string,
    name?: string,
  ) => { name: string; entry: Record<string, unknown>; approval?: ToolApproval };
  /**
   * Writes a tool server described by hand the way a backend reads it (they do not share one shape). Absent, or for an
   * agent with no known backend: the plain MCP shape, which most of them read.
   */
  toolEntry?: (
    server: ToolServer,
    backend: string,
    approval: ToolApproval,
  ) => Record<string, unknown>;
}

/** What choosing a catalogue agent writes. `embedded` is everything its config is made from, for any backend. */
export type CatalogueAgentWrite =
  | { kind: 'git'; source: string }
  /** An agent someone else runs: its address, and the name of the secret its token is kept under. Never the token. */
  | {
      kind: 'external';
      agentCardUrl: string;
      description: string;
      auth?: string;
      tokenSecret?: string;
    }
  | {
      kind: 'embedded';
      /**
       * Where the same agent is kept in git, for a backend: `repo@sha#dir`, or nothing when there is no such directory
       * for it. When there is, that is what is written, so the pack names the commit and not a copy.
       */
      pinned?: (backend: string) => string | undefined;
      role: string;
      description: string;
      instructions: string;
      /** The skills its agent card says it has, as the A2A card wants them. */
      skills: readonly { id: string; name: string; description: string; tags: readonly string[] }[];
      /** The tools it carries, by their ids in the tool catalogue. */
      tools: readonly string[];
    };

const title = (id: string): string =>
  id.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

const lowerFirst = (s: string): string => s.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());

/** What a new agent says about itself until its author writes something better. */
export function starterInstructions(role: string, description: string, lead: boolean): string {
  if (lead)
    return [
      `You lead a small team. ${description}`.trim(),
      '',
      'You do not do the work yourself: you call the agents listed under "Agents you can call", judge what they bring back, and decide what happens next.',
      '',
      '## How to work',
      '',
      '1. Call `set_plan` with the phases of the work, in order.',
      '2. Call the agents one at a time, giving each what it needs from the request and from earlier results.',
      '3. Record each phase with `record_phase_outcome`, and keep what matters with `store_artifact`.',
      '',
      '## Finishing',
      '',
      'Tell the person what was made and where it is, and anything you could not do.',
      '',
    ].join('\n');
  return [
    `You are the ${lowerFirst(role)} on a small team. ${description}`.trim(),
    '',
    'You are called with one piece of work at a time. Do it from end to end, then answer with the result and a short summary of what you did.',
    '',
    'If you cannot go on because something is missing, say exactly what is missing and stop.',
    '',
  ].join('\n');
}

function newEntry(
  id: string,
  src: Extract<StudioAgentSource, { kind: 'new' }>,
  ctx: ChangeContext,
  lead = false,
): Obj {
  const backend = src.backend ? ctx.backends.find((b) => b.id === src.backend) : ctx.backends[0];
  if (!backend)
    throw new ChangeError(
      src.backend
        ? `${src.backend} is not a backend this instance can use`
        : 'This instance has no backend an agent can run on',
      'backend',
    );
  const role = src.role?.trim() || title(id);
  const description = src.description?.trim() || `The ${lowerFirst(role)} of the team.`;
  const model = src.model ?? backend.models[0];
  const section: Obj = {
    ...(model ? { [backend.mapping.model.split('.')[0]!]: model } : {}),
    [promptKey(undefined, backend)]:
      src.instructions ?? starterInstructions(role, description, lead),
  };
  return {
    role,
    description,
    config: {
      agentCard: { name: id, description },
      [backend.providerKey]: section,
    },
  };
}

function entryFor(id: string, src: StudioAgentSource, ctx: ChangeContext, lead = false): Obj {
  switch (src.kind) {
    case 'new':
      return newEntry(id, src, ctx, lead);
    case 'pool': {
      const source = ctx.poolSource?.(src.definition);
      if (!source)
        throw new ChangeError(
          `${src.definition} is not an agent in this instance's pool, or it has no git source to refer to`,
          'agent.definition',
        );
      return { git: source };
    }
    case 'catalogue': {
      if (!ctx.catalogueAgent)
        throw new ChangeError('This instance has no agent catalogue to choose from', 'agent.agent');
      let made: CatalogueAgentWrite;
      try {
        made = ctx.catalogueAgent(src.agent);
      } catch (e) {
        throw new ChangeError(e instanceof Error ? e.message : String(e), 'agent.agent');
      }
      if (made.kind === 'git') return { git: made.source };
      if (made.kind === 'external')
        return entryFor(
          id,
          {
            kind: 'external',
            agentCardUrl: made.agentCardUrl,
            description: made.description.slice(0, 500),
            ...(made.tokenSecret ? { tokenSecret: made.tokenSecret } : {}),
            ...(made.auth === 'bearer' || made.auth === 'api_key' ? { auth: made.auth } : {}),
          },
          ctx,
          lead,
        );
      const pinned = made.pinned?.(src.backend ?? ctx.backends[0]?.id ?? '');
      if (pinned && !src.model) return { git: pinned };
      const entry = newEntry(
        id,
        {
          kind: 'new',
          role: made.role,
          description: made.description,
          instructions: made.instructions,
          ...(src.backend ? { backend: src.backend } : {}),
          ...(src.model ? { model: src.model } : {}),
        },
        ctx,
        lead,
      );
      const config = entry['config'] as Obj;
      const backend = backendOf(config, ctx.backends)!;
      (config['agentCard'] as Obj)['skills'] = made.skills.map((s) => ({
        ...s,
        tags: [...s.tags],
      }));
      if (made.tools.length) {
        if (!ctx.tool)
          throw new ChangeError(
            'This instance has no tool catalogue to choose from',
            'agent.agent',
          );
        const mcp: Obj = {};
        for (const tool of made.tools) {
          try {
            const t = ctx.tool(tool, backend.id);
            mcp[t.name] = t.entry;
          } catch (e) {
            throw new ChangeError(
              `This agent carries the tool ${tool}, and that cannot be written: ${e instanceof Error ? e.message : String(e)}`,
              'agent.agent',
            );
          }
        }
        config['mcp'] = mcp;
      }
      return entry;
    }
    case 'git':
      return { git: src.source.trim() };
    case 'external': {
      try {
        if (!/^https?:$/.test(new URL(src.agentCardUrl).protocol)) throw new Error('scheme');
      } catch {
        throw new ChangeError(
          'The address of an external agent is an http or https URL to its agent card',
          'agent.agentCardUrl',
        );
      }
      const name = id.replace(/[^A-Za-z0-9_-]/g, '-');
      const variable = `${id.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}_TOKEN`;
      return {
        external: {
          name,
          agentCardUrl: src.agentCardUrl.trim(),
          ...(src.tokenSecret
            ? {
                auth: {
                  mode: src.auth ?? 'bearer',
                  token: `\${${variable}}`,
                  ...(src.auth === 'api_key' && src.headerName
                    ? { headerName: src.headerName }
                    : {}),
                },
              }
            : {}),
        },
        description: src.description.trim(),
        ...(src.tokenSecret ? { secrets: { [variable]: src.tokenSecret } } : {}),
      };
    }
  }
}

/**
 * Turns one change into edits of the pack file and writes of the files beside it. Every rule about where a thing lives in
 * a pack is here, on the server's side of the API: a person's screen and an agent send the same changes and get the same
 * pack.
 */
export function expandChange(change: StudioChange, ctx: ChangeContext): Expanded {
  const agents = agentsOf(ctx.manifest);
  const manifest = isObj(ctx.manifest) ? ctx.manifest : {};
  const lead = str(manifest['orchestrator']);
  const only = (edits: TextEdit[], files: FileWrite[] = []): Expanded => ({ edits, files });

  const need = (id: string, field = 'agent'): Obj => {
    const a = agents[id];
    if (!a) throw new ChangeError(`There is no agent "${id}" in this pack`, field);
    return a;
  };
  /** An agent written in this pack, with its config and the backend that config is for. */
  const own = (id: string, what: string) => {
    const entry = need(id);
    const config = entry['config'];
    if (!isObj(config))
      throw new ChangeError(
        entry['external']
          ? `${id} is run by someone else, so ${what} cannot be changed here`
          : `${id} comes from a repository, so ${what} is set there. Replace it with an agent of this pack to change it here.`,
        'agent',
      );
    const backend = backendOf(config, ctx.backends);
    return { entry, config, backend };
  };
  const withBackend = (id: string, what: string) => {
    const o = own(id, what);
    if (!o.backend)
      throw new ChangeError(
        `${id} has no backend this instance knows, so ${what} cannot be set. Choose what it runs on first.`,
        'agent',
      );
    const section = isObj(o.config[o.backend.providerKey])
      ? (o.config[o.backend.providerKey] as Obj)
      : {};
    return { ...o, backend: o.backend, section };
  };
  const subs = (entry: Obj): Obj[] =>
    Array.isArray(entry['subAgents']) ? (entry['subAgents'] as unknown[]).filter(isObj) : [];

  /** A caller gets one tool per skill the agent it calls advertises, so an agent that is called needs one. */
  const ensureCallable = (id: string, entryOverride?: Obj): TextEdit[] => {
    const entry = entryOverride ?? agents[id];
    const config = entry?.['config'];
    if (!isObj(config)) return [];
    const card = isObj(config['agentCard']) ? config['agentCard'] : {};
    const skills = Array.isArray(card['skills']) ? card['skills'].filter(isObj) : [];
    if (skills.length > 0) return [];
    const description =
      str(entry!['description']) ?? str(card['description']) ?? `What ${id} does for the team`;
    return [
      {
        op: 'insert',
        path: ['agents', id, 'config', 'agentCard', 'skills'],
        value: { id: id.replace(/[^a-z0-9-]/g, '-'), name: title(id), description },
      },
    ];
  };

  const connect = (caller: string, agent: string, hint: string | undefined): TextEdit[] => {
    const from = need(caller, 'caller');
    need(agent);
    if (caller === agent) throw new ChangeError('An agent cannot call itself', 'agent');
    if (from['external'])
      throw new ChangeError(
        `${caller} is run by someone else, so this pack cannot say who it calls`,
        'caller',
      );
    if (reaches(agents, agent, caller))
      throw new ChangeError(
        `${agent} already calls ${caller}, directly or through others, so ${caller} cannot call ${agent} as well`,
        'agent',
      );
    const at = subs(from).findIndex((s) => s['agent'] === agent);
    if (at >= 0)
      return hint === undefined
        ? []
        : [{ op: 'set', path: ['agents', caller, 'subAgents', at, 'hint'], value: hint }];
    return [
      {
        op: 'insert',
        path: ['agents', caller, 'subAgents'],
        value: { agent, ...(hint?.trim() ? { hint: hint.trim() } : {}) },
      },
      ...ensureCallable(agent),
    ];
  };

  const leadInstructions = (): { path: (string | number)[]; text: string } => {
    if (!lead || !agents[lead])
      throw new ChangeError('This pack has no lead yet, so there is nowhere to write how it works');
    const { backend, section } = withBackend(lead, 'how the work goes');
    const key = promptKey(section, backend);
    return {
      path: ['agents', lead, 'config', backend.providerKey, key],
      text: str(section[key]) ?? '',
    };
  };
  const rewriteLead = (fn: (text: string) => string): Expanded => {
    const { path, text } = leadInstructions();
    try {
      return only([{ op: 'set', path, value: fn(text) }]);
    } catch (e) {
      if (e instanceof ProcessError) throw new ChangeError(e.message, 'index');
      throw e;
    }
  };

  switch (change.op) {
    case 'describe': {
      const edits: TextEdit[] = [];
      if (change.description !== undefined)
        edits.push({ op: 'set', path: ['description'], value: change.description });
      if (change.version !== undefined)
        edits.push({ op: 'set', path: ['version'], value: change.version });
      if (change.tags !== undefined) edits.push({ op: 'set', path: ['tags'], value: change.tags });
      return only(edits);
    }

    case 'addAgent': {
      if (agents[change.id])
        throw new ChangeError(`There is already an agent called "${change.id}"`, 'id');
      const entry = entryFor(change.id, change.agent, ctx, !lead && !Object.keys(agents).length);
      const edits: TextEdit[] = [{ op: 'set', path: ['agents', change.id], value: entry as Json }];
      if (!lead && !entry['external'])
        edits.push({ op: 'set', path: ['orchestrator'], value: change.id });
      for (const c of change.calledBy ?? []) {
        const from = need(c.agent, 'calledBy');
        if (from['external'])
          throw new ChangeError(`${c.agent} is run by someone else and cannot call others`);
        edits.push({
          op: 'insert',
          path: ['agents', c.agent, 'subAgents'],
          value: { agent: change.id, ...(c.hint?.trim() ? { hint: c.hint.trim() } : {}) },
        });
      }
      if (change.calledBy?.length) edits.push(...ensureCallable(change.id, entry));
      return only(edits);
    }

    case 'replaceAgent': {
      const old = need(change.id, 'id');
      const entry = entryFor(change.id, change.agent, ctx, change.id === lead);
      if (entry['external'] && change.id === lead)
        throw new ChangeError('The lead is an agent Krama runs; an external agent cannot lead');
      const kept: Obj = { ...entry };
      if (!entry['external'] && Array.isArray(old['subAgents']))
        kept['subAgents'] = old['subAgents'];
      const called = Object.values(agents).some((a) =>
        subs(a).some((s) => s['agent'] === change.id),
      );
      const config = kept['config'];
      if (called && isObj(config)) {
        const card = config['agentCard'] as Obj;
        card['skills'] = [
          {
            id: change.id,
            name: title(change.id),
            description: str(kept['description']) ?? title(change.id),
          },
        ];
      }
      return only([{ op: 'set', path: ['agents', change.id], value: kept as Json }]);
    }

    case 'makeIndependent': {
      const entry = need(change.agent, 'agent');
      if (entry['external'])
        throw new ChangeError(
          `${change.agent} is run by someone else, at an address of its own. It is already independent.`,
          'agent',
        );
      if (entry['git'] !== undefined) {
        // An agent taken from git somewhere else (a reviewed agent) is copied into the git home by the host, which says
        // where; the pack then names the copy, which can be changed. Anything else is already independent.
        const copy = ctx.independent?.(change.agent);
        if (!copy)
          throw new ChangeError(
            `${change.agent} is already independent: it is kept in a repository, and this pack refers to it.`,
            'agent',
          );
        return only([{ op: 'set', path: ['agents', change.agent, 'git'], value: copy }]);
      }
      if (!isObj(entry['config']))
        throw new ChangeError(`${change.agent} has no config to keep`, 'agent');
      const source = ctx.independent?.(change.agent);
      if (!source)
        throw new ChangeError(
          'This organisation has no git home to keep an independent agent in. An administrator names a repository under Settings first.',
          'agent',
        );
      // The pack keeps what is its own about the agent (its role here, the secrets it is given, who it calls); what the
      // agent is moves to its directory, and the pack names the commit.
      return only([
        { op: 'remove', path: ['agents', change.agent, 'config'] },
        { op: 'set', path: ['agents', change.agent, 'git'], value: source },
      ]);
    }

    case 'bringIntoPack': {
      const entry = need(change.agent, 'agent');
      if (entry['external'])
        throw new ChangeError(
          `${change.agent} is run by someone else, at an address of its own, so there is no config to bring into this pack.`,
          'agent',
        );
      if (entry['git'] === undefined)
        throw new ChangeError(`${change.agent} is already part of this pack.`, 'agent');
      const made = ctx.inPack?.(change.agent);
      if (!made)
        throw new ChangeError(
          `${change.agent} could not be read from its repository, so it cannot be brought into this pack now. Try again when its repository can be reached.`,
          'agent',
        );
      // What is the pack's own about the agent (its role here, its secrets, who it calls) stays; what the agent is comes
      // back from its commit, and the pack stops naming the commit.
      return only(
        [
          { op: 'remove', path: ['agents', change.agent, 'git'] },
          { op: 'set', path: ['agents', change.agent, 'config'], value: made.config as Json },
        ],
        made.files,
      );
    }

    case 'pinAgent': {
      const entry = need(change.agent, 'agent');
      const git = entry['git'];
      if (isObj(git) && typeof git['url'] === 'string')
        return only([
          { op: 'set', path: ['agents', change.agent, 'git', 'ref'], value: change.ref },
        ]);
      if (typeof git !== 'string' || !git.trim())
        throw new ChangeError(
          `${change.agent} is not taken from git, so it has no commit to move.`,
          'agent',
        );
      // `repo@ref#dir`: the ref is what follows the last "@" of the address, unless that is part of an ssh address.
      const hash = git.indexOf('#');
      const base = (hash >= 0 ? git.slice(0, hash) : git).trim();
      const dir = hash >= 0 ? git.slice(hash) : '';
      const at = base.lastIndexOf('@');
      const repo = at > 0 && !/[:/]/.test(base.slice(at + 1)) ? base.slice(0, at) : base;
      return only([
        { op: 'set', path: ['agents', change.agent, 'git'], value: `${repo}@${change.ref}${dir}` },
      ]);
    }

    case 'removeAgent': {
      need(change.id, 'id');
      if (change.id === lead)
        throw new ChangeError(
          `${change.id} leads the team. Make another agent the lead before removing it.`,
          'id',
        );
      const edits: TextEdit[] = [];
      for (const [id, a] of Object.entries(agents)) {
        const list = subs(a);
        const left = list.filter((s) => s['agent'] !== change.id);
        if (left.length === list.length) continue;
        if (left.length === 0) edits.push({ op: 'remove', path: ['agents', id, 'subAgents'] });
        else
          for (let i = list.length - 1; i >= 0; i--)
            if (list[i]!['agent'] === change.id)
              edits.push({ op: 'remove', path: ['agents', id, 'subAgents', i] });
      }
      const placed = isObj(manifest['placement']) ? manifest['placement']['agents'] : undefined;
      if (isObj(placed) && change.id in placed)
        edits.push({ op: 'remove', path: ['placement', 'agents', change.id] });
      edits.push({ op: 'remove', path: ['agents', change.id] });
      return only(edits);
    }

    case 'renameAgent': {
      const entry = need(change.id, 'id');
      if (change.id === change.to) return only([]);
      if (agents[change.to])
        throw new ChangeError(`There is already an agent called "${change.to}"`, 'to');
      const edits: TextEdit[] = [];
      for (const [id, a] of Object.entries(agents))
        subs(a).forEach((s, i) => {
          if (s['agent'] === change.id)
            edits.push({
              op: 'set',
              path: ['agents', id, 'subAgents', i, 'agent'],
              value: change.to,
            });
        });
      const card = isObj(entry['config']) ? entry['config']['agentCard'] : undefined;
      if (isObj(card) && card['name'] === change.id)
        edits.push({
          op: 'set',
          path: ['agents', change.id, 'config', 'agentCard', 'name'],
          value: change.to,
        });
      if (lead === change.id) edits.push({ op: 'set', path: ['orchestrator'], value: change.to });
      const placed = isObj(manifest['placement']) ? manifest['placement']['agents'] : undefined;
      if (isObj(placed) && change.id in placed)
        edits.push({
          op: 'renameKey',
          path: ['placement', 'agents'],
          from: change.id,
          to: change.to,
        });
      edits.push({ op: 'renameKey', path: ['agents'], from: change.id, to: change.to });
      return only(edits);
    }

    case 'describeAgent': {
      const entry = need(change.id, 'id');
      const edits: TextEdit[] = [];
      if (change.role !== undefined) {
        if (entry['external'])
          throw new ChangeError('An external agent has no role label of its own', 'role');
        edits.push({ op: 'set', path: ['agents', change.id, 'role'], value: change.role });
      }
      if (change.description !== undefined)
        edits.push({
          op: 'set',
          path: ['agents', change.id, 'description'],
          value: change.description,
        });
      return only(edits);
    }

    case 'setLead': {
      const entry = need(change.id, 'id');
      if (entry['external'])
        throw new ChangeError(
          'The lead is an agent Krama runs; an external agent cannot lead',
          'id',
        );
      const backend = backendOf(isObj(entry['config']) ? entry['config'] : undefined, ctx.backends);
      if (backend && !backend.capabilities.canOrchestrate)
        throw new ChangeError(
          `${change.id} runs on ${backend.label}, which cannot lead a team. Change what it runs on first.`,
          'id',
        );
      return only([{ op: 'set', path: ['orchestrator'], value: change.id }]);
    }

    case 'connect':
      return only(connect(change.caller, change.agent, change.hint));

    case 'disconnect': {
      const list = subs(need(change.caller, 'caller'));
      const at = list.findIndex((s) => s['agent'] === change.agent);
      if (at < 0) return only([]);
      return only([
        list.length === 1
          ? { op: 'remove', path: ['agents', change.caller, 'subAgents'] }
          : { op: 'remove', path: ['agents', change.caller, 'subAgents', at] },
      ]);
    }

    case 'setHint': {
      const at = subs(need(change.caller, 'caller')).findIndex((s) => s['agent'] === change.agent);
      if (at < 0) throw new ChangeError(`${change.caller} does not call ${change.agent}`, 'agent');
      const path = ['agents', change.caller, 'subAgents', at, 'hint'];
      return only([
        change.hint.trim()
          ? { op: 'set', path, value: change.hint.trim() }
          : { op: 'remove', path },
      ]);
    }

    case 'setInstructions': {
      const { config } = own(change.agent, 'its instructions');
      const block = agentBlock(config);
      const file = block?.instructions;
      const known = backendOf(config, ctx.backends);
      const sec =
        known && isObj(config[known.providerKey]) ? (config[known.providerKey] as Obj) : {};
      const inline = known ? typeof sec[promptKey(sec, known)] === 'string' : false;
      const beside = file !== undefined || block?.text !== undefined;
      if (change.where === 'file' || (change.where === undefined && beside && !inline)) {
        if (block?.text !== undefined)
          return only([
            {
              op: 'set',
              path: ['agents', change.agent, 'config', block.name, 'instructions', 'text'],
              value: change.text,
            },
          ]);
        if (!file)
          throw new ChangeError(`${change.agent} has no file of instructions to write`, 'where');
        if (/^([a-zA-Z]:)?[\\/]/.test(file) || file.split(/[\\/]/).includes('..'))
          throw new ChangeError(
            `The instructions of ${change.agent} are in a file outside the pack, which cannot be changed here`,
            'where',
          );
        return only([], [{ path: file.replace(/^\.\//, ''), content: change.text }]);
      }
      const { backend, section } = withBackend(change.agent, 'its instructions');
      return only([
        {
          op: 'set',
          path: [
            'agents',
            change.agent,
            'config',
            backend.providerKey,
            promptKey(section, backend),
          ],
          value: change.text,
        },
      ]);
    }

    case 'setModel': {
      const { backend } = withBackend(change.agent, 'its model');
      return only([
        {
          op: 'set',
          path: [
            'agents',
            change.agent,
            'config',
            backend.providerKey,
            ...backend.mapping.model.split('.'),
          ],
          value: change.model,
        },
      ]);
    }

    case 'setBackend': {
      const { config, backend: old } = own(change.agent, 'what it runs on');
      const next = ctx.backends.find((b) => b.id === change.backend);
      if (!next)
        throw new ChangeError(
          `${change.backend} is not a backend this instance can use`,
          'backend',
        );
      if (change.agent === lead && !next.capabilities.canOrchestrate)
        throw new ChangeError(
          `${next.label} cannot lead a team, and ${change.agent} is the lead`,
          'backend',
        );
      const modelPath = next.mapping.model.split('.');
      if (old?.id === next.id)
        return only(
          change.model
            ? [
                {
                  op: 'set',
                  path: ['agents', change.agent, 'config', next.providerKey, ...modelPath],
                  value: change.model,
                },
              ]
            : [],
        );
      // Instructions move with the agent; the old backend's own settings mean nothing to the new one.
      const oldSection =
        old && isObj(config[old.providerKey]) ? (config[old.providerKey] as Obj) : {};
      const text = old ? str(oldSection[promptKey(oldSection, old)]) : undefined;
      const model = change.model ?? next.models[0];
      const section: Obj = {
        ...(model ? { [modelPath[0]!]: model } : {}),
        ...(text !== undefined ? { [promptKey(undefined, next)]: text } : {}),
      };
      return only([
        ...(old
          ? [
              {
                op: 'renameKey',
                path: ['agents', change.agent, 'config'],
                from: old.providerKey,
                to: next.providerKey,
              } as TextEdit,
            ]
          : []),
        {
          op: 'set',
          path: ['agents', change.agent, 'config', next.providerKey],
          value: section as Json,
        },
      ]);
    }

    case 'setTool': {
      const { backend, config } = own(change.agent, 'its tools');
      const approval = change.approval ?? 'ask';
      if (change.name === 'a2a-subagents' || change.name === 'krama')
        throw new ChangeError(`"${change.name}" is a name Krama keeps for itself`, 'name');
      const s = change.server;
      const plain: Obj =
        'url' in s
          ? {
              type: s.type ?? 'http',
              url: s.url,
              ...(s.headers && Object.keys(s.headers).length ? { headers: s.headers } : {}),
            }
          : {
              type: 'stdio',
              command: s.command,
              ...(s.args?.length ? { args: s.args } : {}),
              ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}),
            };
      const server: ToolServer =
        'url' in s
          ? { kind: 'http', url: s.url, transport: s.type ?? 'http', headers: s.headers }
          : { kind: 'stdio', command: s.command, args: s.args ?? [], env: s.env };
      const value = (backend && ctx.toolEntry?.(server, backend.id, approval)) || plain;
      return only([
        {
          op: 'set',
          path: ['agents', change.agent, 'config', 'mcp', change.name],
          value: value as Json,
        },
        ...allowTool(change.agent, config, backend, change.name, approval),
      ]);
    }

    case 'useTool': {
      const { backend, config } = own(change.agent, 'its tools');
      if (!ctx.tool)
        throw new ChangeError('This instance has no tool catalogue to choose from', 'tool');
      if (!backend)
        throw new ChangeError(
          `${change.agent} has no backend this instance knows, so a tool cannot be written for it. Choose what it runs on first.`,
          'agent',
        );
      if (change.name === 'a2a-subagents' || change.name === 'krama')
        throw new ChangeError(`"${change.name}" is a name Krama keeps for itself`, 'name');
      let made: { name: string; entry: Record<string, unknown>; approval?: ToolApproval };
      try {
        made = ctx.tool(change.tool, backend.id, change.name);
      } catch (e) {
        throw new ChangeError(e instanceof Error ? e.message : String(e), 'tool');
      }
      return only([
        {
          op: 'set',
          path: ['agents', change.agent, 'config', 'mcp', made.name],
          value: made.entry as Json,
        },
        ...allowTool(change.agent, config, backend, made.name, made.approval ?? 'ask'),
      ]);
    }

    case 'removeTool': {
      const { config, backend } = own(change.agent, 'its tools');
      const mcp = isObj(config['mcp']) ? config['mcp'] : {};
      if (!(change.name in mcp)) return only([]);
      return only([
        Object.keys(mcp).length === 1
          ? { op: 'remove', path: ['agents', change.agent, 'config', 'mcp'] }
          : { op: 'remove', path: ['agents', change.agent, 'config', 'mcp', change.name] },
        ...forgetTool(change.agent, config, backend, change.name),
      ]);
    }

    case 'addSkill': {
      const { config } = own(change.agent, 'its skills');
      const dir = skillDir(change.agent, change.name);
      return only(giveSkill(change.agent, agentBlock(config), dir), [
        { path: `${dir.slice(2)}/SKILL.md`, content: newSkill(change) },
      ]);
    }

    case 'addSkillFolder': {
      const { config } = own(change.agent, 'its skills');
      const block = agentBlock(config);
      const dir = skillDir(change.agent, change.name);
      if (block?.skills.includes(dir))
        throw new ChangeError(`${change.agent} already has a skill called ${change.name}`, 'name');
      const main = change.files.find((f) => f.path === 'SKILL.md');
      if (!main) throw new ChangeError('A skill is a folder with a file named SKILL.md', 'files');
      const text =
        main.encoding === 'base64'
          ? new TextDecoder().decode(fromBase64(main.content))
          : main.content;
      const read = readSkill(text);
      if ('problem' in read)
        throw new ChangeError(`SKILL.md cannot be used: ${read.problem}`, 'files');
      return only(
        giveSkill(change.agent, block, dir),
        change.files.map((f) => {
          if (
            /^([a-zA-Z]:)?[\\/]/.test(f.path) ||
            f.path.split(/[\\/]/).some((p) => p === '..' || p === '.git')
          )
            throw new ChangeError(`${f.path} is not a path inside the skill's folder`, 'files');
          return {
            path: `${dir.slice(2)}/${f.path.replace(/\\/g, '/')}`,
            content: f.content,
            ...(f.encoding ? { encoding: f.encoding } : {}),
          };
        }),
      );
    }

    case 'copySkill':
      // Reading a repository is the server's: it puts the folder in its place before the changes are applied.
      throw new ChangeError('A skill of a repository cannot be copied here', 'from');

    case 'setSkill': {
      const { config } = own(change.agent, 'its skills');
      if (!agentBlock(config)?.skills.includes(change.path))
        throw new ChangeError(`${change.agent} has no skill at ${change.path}`, 'path');
      if (/^([a-zA-Z]:)?[\\/]/.test(change.path) || change.path.split(/[\\/]/).includes('..'))
        throw new ChangeError(
          `The skill at ${change.path} is outside the pack, so it cannot be changed here`,
          'path',
        );
      const file = `${change.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')}/SKILL.md`;
      const now = ctx.packFile?.(file);
      if (now === undefined)
        throw new ChangeError(`${file} is not in the pack, so it cannot be changed`, 'path');
      const next = rewriteSkill(now, change);
      if ('problem' in next)
        throw new ChangeError(`${file} cannot be changed: ${next.problem}`, 'path');
      return only([], [{ path: file, content: next.text }]);
    }

    case 'removeSkill': {
      const { config } = own(change.agent, 'its skills');
      const block = agentBlock(config);
      const have = block?.skills ?? [];
      const at = have.indexOf(change.path);
      if (!block || at < 0) return only([]);
      const base = ['agents', change.agent, 'config', block.name];
      const edit: TextEdit =
        have.length > 1
          ? { op: 'remove', path: [...base, 'skills', at] }
          : Object.keys(config[block.name] as Obj).length === 1
            ? { op: 'remove', path: base }
            : { op: 'remove', path: [...base, 'skills'] };
      // The skill's files stay: another agent may use them, and removing a reference loses nothing.
      return only([edit]);
    }

    case 'setSecret': {
      need(change.agent);
      return only([
        {
          op: 'set',
          path: ['agents', change.agent, 'secrets', change.variable],
          value: change.secret,
        },
      ]);
    }

    case 'removeSecret': {
      const entry = need(change.agent);
      const secrets = isObj(entry['secrets']) ? entry['secrets'] : {};
      if (!(change.variable in secrets)) return only([]);
      return only([
        Object.keys(secrets).length === 1
          ? { op: 'remove', path: ['agents', change.agent, 'secrets'] }
          : { op: 'remove', path: ['agents', change.agent, 'secrets', change.variable] },
      ]);
    }

    case 'setSteps':
      return rewriteLead((text) => writeSteps(text, change.steps));
    case 'addStop':
      return rewriteLead((text) => addStop(text, change.when, change.ask));
    case 'setStop':
      return rewriteLead((text) => setStop(text, change.index, change.text));
    case 'removeStop':
      return rewriteLead((text) => removeStop(text, change.index));

    case 'setInput': {
      const schema = isObj(manifest['inputsSchema']) ? manifest['inputsSchema'] : undefined;
      const props = isObj(schema?.['properties']) ? (schema!['properties'] as Obj) : {};
      const had = isObj(props[change.name]) ? (props[change.name] as Obj) : undefined;
      const base = ['inputsSchema', 'properties', change.name];
      const f = change.field;
      const type =
        f.type === 'number'
          ? had?.['type'] === 'integer'
            ? 'integer'
            : 'number'
          : f.type === 'yes_no'
            ? 'boolean'
            : 'string';
      const edits: TextEdit[] = [];
      if (!schema) edits.push({ op: 'set', path: ['inputsSchema'], value: { type: 'object' } });
      else if (schema['type'] === undefined)
        edits.push({ op: 'set', path: ['inputsSchema', 'type'], value: 'object' });
      if (!had) {
        edits.push({
          op: 'set',
          path: base,
          value: {
            type,
            ...(f.label ? { title: f.label } : {}),
            ...(f.help ? { description: f.help } : {}),
            ...(f.type === 'choice' ? { enum: f.options ?? [] } : {}),
          },
        });
      } else {
        // Only the keys this change speaks of: what else the field declares (limits, formats, defaults) stays.
        if (had['type'] !== type) edits.push({ op: 'set', path: [...base, 'type'], value: type });
        const text = (key: string, value: string | undefined) => {
          if (value === undefined) return;
          if (value.trim()) edits.push({ op: 'set', path: [...base, key], value: value.trim() });
          else if (key in had) edits.push({ op: 'remove', path: [...base, key] });
        };
        text('title', f.label);
        text('description', f.help);
        if (f.type === 'choice')
          edits.push({ op: 'set', path: [...base, 'enum'], value: f.options ?? [] });
        else if ('enum' in had) edits.push({ op: 'remove', path: [...base, 'enum'] });
      }
      if (f.required !== undefined) {
        const required = Array.isArray(schema?.['required'])
          ? (schema!['required'] as unknown[])
          : [];
        const at = required.indexOf(change.name);
        if (f.required && at < 0)
          edits.push({ op: 'insert', path: ['inputsSchema', 'required'], value: change.name });
        if (!f.required && at >= 0)
          edits.push(
            required.length === 1
              ? { op: 'remove', path: ['inputsSchema', 'required'] }
              : { op: 'remove', path: ['inputsSchema', 'required', at] },
          );
      }
      return only(edits);
    }

    case 'removeInput': {
      const schema = isObj(manifest['inputsSchema']) ? manifest['inputsSchema'] : undefined;
      const props = isObj(schema?.['properties']) ? (schema!['properties'] as Obj) : {};
      if (!(change.name in props)) return only([]);
      const edits: TextEdit[] = [];
      const required = Array.isArray(schema?.['required'])
        ? (schema!['required'] as unknown[])
        : [];
      const at = required.indexOf(change.name);
      if (at >= 0)
        edits.push(
          required.length === 1
            ? { op: 'remove', path: ['inputsSchema', 'required'] }
            : { op: 'remove', path: ['inputsSchema', 'required', at] },
        );
      edits.push({ op: 'remove', path: ['inputsSchema', 'properties', change.name] });
      return only(edits);
    }

    case 'set':
      return only([{ op: 'set', path: change.path, value: change.value as Json }]);
    case 'remove':
      return only([{ op: 'remove', path: change.path }]);
    case 'insert':
      return only([
        {
          op: 'insert',
          path: change.path,
          value: change.value as Json,
          ...(change.index !== undefined ? { index: change.index } : {}),
        },
      ]);
    case 'move':
      return only([{ op: 'move', path: change.path, from: change.from, to: change.to }]);
    case 'renameKey':
      return only([{ op: 'renameKey', path: change.path, from: change.from, to: change.to }]);

    case 'writePack':
      return { edits: [], files: [], text: change.text };
    case 'writeFile':
      return only(
        [],
        [
          {
            path: change.path,
            content: change.content,
            ...(change.encoding ? { encoding: change.encoding } : {}),
          },
        ],
      );
    case 'deleteFile':
      return only([], [{ path: change.path, delete: true }]);
  }
}

/** One change in a few words, for the history: "Add fact-checker", "Edit the writer's instructions". */
export function describeChange(c: StudioChange): string {
  switch (c.op) {
    case 'describe':
      return c.version && !c.description
        ? `Set the version to ${c.version}`
        : 'Edit what the pack is for';
    case 'addAgent':
      return `Add ${c.id}`;
    case 'replaceAgent':
      return `Replace ${c.id}`;
    case 'makeIndependent':
      return `Make ${c.agent} independent`;
    case 'bringIntoPack':
      return `Bring ${c.agent} into the pack`;
    case 'pinAgent':
      return `Move ${c.agent} to ${c.ref.slice(0, 12)}`;
    case 'removeAgent':
      return `Remove ${c.id}`;
    case 'renameAgent':
      return `Rename ${c.id} to ${c.to}`;
    case 'describeAgent':
      return `Edit what ${c.id} does`;
    case 'setLead':
      return `Make ${c.id} the lead`;
    case 'connect':
      return `Let ${c.caller} call ${c.agent}`;
    case 'disconnect':
      return `Stop ${c.caller} calling ${c.agent}`;
    case 'setHint':
      return `Edit when ${c.caller} calls ${c.agent}`;
    case 'setInstructions':
      return `Edit the instructions of ${c.agent}`;
    case 'setBackend':
      return `Run ${c.agent} on ${c.backend}`;
    case 'setModel':
      return `Set the model of ${c.agent} to ${c.model}`;
    case 'setTool':
      return `Give ${c.agent} the tool ${c.name}`;
    case 'useTool':
      return `Give ${c.agent} the tool ${c.name ?? c.tool}`;
    case 'removeTool':
      return `Take the tool ${c.name} from ${c.agent}`;
    case 'addSkill':
      return `Give ${c.agent} the skill ${c.name}`;
    case 'addSkillFolder':
      return `Give ${c.agent} the skill ${c.name}`;
    case 'copySkill':
      return `Give ${c.agent} the skill ${c.name ?? skillNameOf(c.from)} from ${withoutLogin(c.from.git)}@${c.from.ref.slice(0, 12)}`;
    case 'setSkill':
      return `Edit the skill ${c.path.split('/').pop()} of ${c.agent}`;
    case 'removeSkill':
      return `Take a skill from ${c.agent}`;
    case 'setSecret':
      return `Give ${c.agent} the secret ${c.secret}`;
    case 'removeSecret':
      return `Take ${c.variable} from ${c.agent}`;
    case 'setSteps':
      return 'Edit the order of work';
    case 'addStop':
      return 'Add a place where a person is asked';
    case 'setStop':
      return 'Edit a place where a person is asked';
    case 'removeStop':
      return 'Remove a place where a person is asked';
    case 'setInput':
      return `Edit what is asked at the start (${c.name})`;
    case 'removeInput':
      return `Stop asking for ${c.name} at the start`;
    case 'writePack':
      return 'Edit the pack file';
    case 'writeFile':
      return `Edit ${c.path}`;
    case 'deleteFile':
      return `Delete ${c.path}`;
    default:
      return 'Edit the pack file';
  }
}

/** A sentence for several changes at once. */
export function describeChanges(changes: readonly StudioChange[]): string {
  const first = changes[0];
  if (!first) return 'No change';
  const text = describeChange(first);
  return changes.length === 1 ? text : `${text}, and ${changes.length - 1} more`;
}

/** The pack file of a new pack: a lead, and nothing else yet. */
export function blankPack(name: string, description: string, backend: BackendInfo): string {
  const model = backend.models[0];
  const prompt = starterInstructions('lead', '', true)
    .split('\n')
    .map((l) => (l ? `          ${l}` : ''))
    .join('\n')
    .replace(/\s+$/, '');
  return [
    `name: ${name}`,
    'version: 0.1.0',
    `description: ${JSON.stringify(description)}`,
    'orchestrator: lead',
    'agents:',
    '  lead:',
    '    role: Lead',
    '    description: Plans the work, calls the team and decides when it is done.',
    '    config:',
    '      agentCard:',
    '        name: lead',
    '        description: Plans the work and calls the team',
    `      ${backend.providerKey}:`,
    ...(model ? [`        ${backend.mapping.model.split('.')[0]}: ${model}`] : []),
    `        ${promptKey(undefined, backend)}: |`,
    prompt,
    '',
  ].join('\n');
}

export interface Applied {
  /** The pack file after the changes. */
  text: string;
  files: FileWrite[];
  exact: boolean;
}

/**
 * Applies changes to a pack file, one after another, each seeing what the one before it did. Nothing is written
 * anywhere: the caller gets the new text and the files to write beside it.
 */
export function applyChanges(
  text: string,
  changes: readonly StudioChange[],
  ctx: Omit<ChangeContext, 'manifest'>,
): Applied {
  let current = text;
  let exact = true;
  const files: FileWrite[] = [];
  for (const change of changes) {
    let manifest: unknown;
    try {
      manifest = parseYaml(current);
    } catch {
      manifest = undefined;
    }
    if (
      manifest === undefined &&
      change.op !== 'writePack' &&
      change.op !== 'writeFile' &&
      change.op !== 'deleteFile'
    )
      throw new ChangeError(
        'The pack file cannot be read as it is, so it cannot be changed piece by piece. Open the pack file and fix it there first.',
      );
    const packFile = (path: string): string | undefined => {
      // What an earlier change of the same step wrote comes before what the pack holds.
      const w = files.findLast((f) => f.path === path);
      if (!w) return ctx.packFile?.(path);
      if ('delete' in w) return undefined;
      return w.encoding === 'base64' ? new TextDecoder().decode(fromBase64(w.content)) : w.content;
    };
    const e = expandChange(change, { ...ctx, manifest, packFile });
    if (e.text !== undefined) current = e.text;
    if (e.edits.length) {
      const r = applyTextEdits(current, e.edits);
      current = r.text;
      exact &&= r.exact;
    }
    files.push(...e.files);
  }
  return { text: current, files, exact };
}
