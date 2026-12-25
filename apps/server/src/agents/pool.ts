import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  agentDefinition,
  agentPreviewRequest,
  type ActorRef,
  type AgentDefinition,
  type AgentPreview,
  type AgentPreviewRequest,
  type PermissionRequest,
} from '@kramahq/contract';
import {
  canonicalJson,
  DomainError,
  LiveDocument,
  retryOnConflict,
  sha256Hex,
  type JsonDocument,
} from '@kramahq/engine';
import {
  loadAgentDir,
  permissionSurface,
  secretRefs,
  agentConfigFiles,
  checkoutOf,
  type AgentLoad,
  type PackLoad,
  type PackDiff,
} from '@kramahq/pack';
import { remoteAllowed, type SourceRef } from '@kramahq/git';
import type { PackManagerOptions } from '../packs/manager.js';
import { LocalPreviews, fileDocument, oneAtATime, type PreviewStore } from '../documents.js';
import { InstallError, consentFor, sourcePermission } from '../catalog-install.js';

type Consent = { granted: string[]; declined: string[] };
type Review = { previewId: string; manifestDigest: string; consent: Consent };
type Request = AgentPreviewRequest & { source: SourceRef };
interface Version {
  source: SourceRef;
  sha: string;
  digest: string;
  at: string;
  by: string;
  action: 'install' | 'update' | 'rollback';
  consent: Consent;
  definition: AgentDefinition;
  permissions: PermissionRequest[];
}
interface Entry {
  request: Request;
  current: Version;
  history: Version[];
}
/** What the registry holds. */
export interface AgentRegistry {
  version: 1;
  agents: Entry[];
}
export interface HeldAgentPreview {
  request: Request;
  preview: AgentPreview;
  expiresAt: number;
  /** The installed version reviewed by this update. */
  previous?: string;
}
export type AgentPoolOptions = Pick<
  PackManagerOptions,
  | 'dir'
  | 'sources'
  | 'backends'
  | 'secrets'
  | 'checkProviderConfig'
  | 'allowedBackends'
  | 'trusted'
  | 'audit'
  | 'now'
  | 'previewTtlMs'
  | 'exclusive'
> & {
  /** The registry, when it is not `registry.json` in `dir`: a document that other servers change too. */
  registry?: JsonDocument<AgentRegistry>;
  /** Where previews wait to be installed. Default: in this server's memory. */
  previews?: PreviewStore<HeldAgentPreview>;
  /**
   * Keep an agent whose repository cannot be read now, and say so when it is used, instead of failing to open. For a
   * server that fetches everything again when it starts: one remote that is gone must not take the others with it.
   */
  keepUnreadable?: boolean;
  builtin?: readonly AgentDefinition[];
  /** Refuse mutations while an unfinished run may still select or use this definition. */
  inUse?: (definition: AgentDefinition) => Promise<boolean>;
};

/** How often an installed agent whose repository could not be read is looked for again. */
const RETRY_UNREADABLE_MS = 60_000;

/** Persistent, reviewed wrapper-config versions. Installing registers a definition; processes still start per run. */
export class AgentPool {
  /** What is installed, as the registry says it. Replaced whole, never changed in place. */
  private entries: ReadonlyMap<string, Entry> = new Map();
  private live!: LiveDocument<AgentRegistry>;
  private readonly previews: PreviewStore<HeldAgentPreview>;
  private readonly configs = new Map<string, Record<string, unknown>>();
  /** The checkout each config's files belong to, by the same key. */
  private readonly roots = new Map<string, string>();
  /** Why versions could not be read, by `id@digest`, and when that was last tried. */
  private readonly unreadable = new Map<string, string>();
  private triedAt = 0;
  private readonly now: () => Date;
  private constructor(private readonly o: AgentPoolOptions) {
    this.now = o.now ?? (() => new Date());
    this.previews = o.previews ?? new LocalPreviews();
  }

  static async open(o: AgentPoolOptions): Promise<AgentPool> {
    const pool = new AgentPool(o);
    const registry =
      o.registry ?? fileDocument<AgentRegistry>(join(o.dir, 'registry.json'), { mode: 0o600 });
    pool.live = await LiveDocument.open(registry, (v) => pool.adopt(v?.agents ?? []));
    return pool;
  }

  /** The version of the registry this pool answers from. */
  get version(): string {
    return this.live.version;
  }

  /** Takes in what another server installed since, and looks again for what could not be read. */
  async refresh(): Promise<boolean> {
    const changed = await this.live.refresh();
    if (!changed && this.unreadable.size && Date.now() - this.triedAt > RETRY_UNREADABLE_MS)
      await this.read([...this.entries.values()]);
    return changed;
  }

  /** Whether an installed agent could not be read when it was last tried, so it is worth trying again now and then. */
  get incomplete(): boolean {
    return this.unreadable.size > 0;
  }

  private async adopt(agents: Entry[]): Promise<void> {
    for (const { request } of agents)
      if (this.o.builtin?.some((d) => d.id === request.id))
        throw new InstallError(
          'conflict',
          `Installed agent ${request.id} conflicts with a built-in definition`,
        );
    await this.read(agents);
    this.entries = new Map(agents.map((e) => [e.request.id, e]));
  }

  /** Reads every version not read yet, and checks that each is what was recorded when it was installed. */
  private async read(agents: Entry[]): Promise<void> {
    this.triedAt = Date.now();
    this.unreadable.clear();
    for (const entry of agents)
      for (const version of entry.history) {
        const key = `${version.definition.id}@${version.digest}`;
        if (this.configs.has(key) || this.unreadable.has(key)) continue;
        agentDefinition.parse(version.definition);
        let dir: string;
        try {
          dir = await this.o.sources.at(version.source, version.sha);
        } catch (e) {
          if (!this.o.keepUnreadable) throw e;
          this.unreadable.set(key, (e as Error).message);
          continue;
        }
        const secrets = version.definition.backend.secrets ?? {};
        const load = await this.load(dir, secrets, version.source.path);
        const request = { ...entry.request, source: version.source, secrets };
        if (!load.ok || this.digest(request, version.sha, load) !== version.digest)
          throw new InstallError(
            'invalid',
            `Installed agent ${entry.request.id} no longer matches its recorded version`,
            load.issues.map((i) => ({ ...i, severity: i.severity === 'error' ? 'error' : 'warn' })),
          );
        this.remember(version, load);
      }
  }

  list(): AgentDefinition[] {
    return [
      ...(this.o.builtin ?? []),
      ...[...this.entries.values()].map((e) => structuredClone(e.current.definition)),
    ];
  }
  get(id: string): AgentDefinition | undefined {
    return this.list().find((d) => d.id === id);
  }
  config(def: AgentDefinition): { json: Record<string, unknown>; root?: string } | undefined {
    if (def.source.type !== 'git') return undefined;
    const key = `${def.id}@${def.source.digest}`;
    const json = this.configs.get(key);
    const why = json ? undefined : this.unreadable.get(key);
    if (why) throw new DomainError('invalid_graph', `Agent ${def.id} cannot be used now. ${why}`);
    if (!json) return undefined;
    const descriptor = this.o.backends.get(def.backend.wrapper);
    if (!descriptor || !(descriptor.providerKey in json))
      throw new DomainError(
        'invalid_graph',
        `Git-installed agent ${def.id} must use the backend its config was written for`,
      );
    const derived = structuredClone(json);
    // Peers and reporting are assigned by Krama for each run, never taken from a downloaded config.
    if ('subAgents' in derived) derived.subAgents = { enabled: false, agents: [] };
    if ('events' in derived) derived.events = { enabled: false };
    if (def.backend.model) {
      const parts = descriptor.mapping.model.split('.');
      let section = derived[descriptor.providerKey] as Record<string, unknown>;
      for (const part of parts.slice(0, -1))
        section = (section[part] ??= {}) as Record<string, unknown>;
      section[parts.at(-1)!] = def.backend.model;
    }
    const root = this.roots.get(key);
    return { json: derived, ...(root ? { root } : {}) };
  }
  /**
   * The tool (MCP) entries of an installed agent's config, each with its command line or its address: what the catalogue
   * needs to say which tools the agent carries. Never an environment value or a header.
   */
  toolEntries(def: AgentDefinition): { name: string; target: string }[] {
    if (def.source.type !== 'git') return [];
    const mcp = this.configs.get(`${def.id}@${def.source.digest}`)?.['mcp'];
    if (!mcp || typeof mcp !== 'object') return [];
    return Object.entries(mcp as Record<string, unknown>).flatMap(([name, raw]) => {
      if (!raw || typeof raw !== 'object') return [];
      const e = raw as Record<string, unknown>;
      const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const command = Array.isArray(e['command'])
        ? e['command'].join(' ')
        : [text(e['command']), ...(Array.isArray(e['args']) ? e['args'] : [])]
            .filter(Boolean)
            .join(' ');
      return [{ name, target: text(e['url']) ?? command }];
    });
  }
  /** The agents installed from git: not the built-in definitions, which no pack can refer to. */
  installed(): AgentDefinition[] {
    return [...this.entries.values()].map((e) => structuredClone(e.current.definition));
  }
  versions(id: string) {
    const entry = this.entry(id);
    return structuredClone(
      [...entry.history].reverse().map((v, index) => ({
        sha: v.sha,
        digest: v.digest,
        source: v.source,
        at: v.at,
        by: v.by,
        action: v.action,
        consent: structuredClone(v.consent),
        current: index === 0,
      })),
    );
  }
  private entry(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new InstallError('not_found', `Agent ${id} is not installed from git`);
    return entry;
  }
  /** Makes a change from what is installed now, and again from the start when another server changed it meanwhile. */
  private exclusive<T>(work: (from: string) => Promise<T>): Promise<T> {
    const alone = this.o.exclusive ?? ((w) => oneAtATime(`agents:${resolve(this.o.dir)}`, w));
    return alone(() =>
      retryOnConflict(async () => {
        await this.live.refresh();
        // The version the change starts from: a newer one taken in meanwhile is a reason to start again.
        return work(this.live.version);
      }),
    );
  }
  private load(
    path: string,
    secrets: Record<string, string>,
    sourcePath: string,
  ): Promise<AgentLoad> {
    return loadAgentDir(path, this.o, secrets, checkoutOf(path, sourcePath));
  }
  private digest(request: Request, sha: string, load: AgentLoad): string {
    return sha256Hex(
      canonicalJson({
        id: request.id,
        source: request.source,
        sha,
        secrets: request.secrets,
        config: load.agent.config,
      }),
    );
  }
  private remember(version: Version, load: AgentLoad): void {
    const key = `${version.definition.id}@${version.digest}`;
    const { config, root } = agentConfigFiles(load.agent)!;
    this.configs.set(key, config);
    if (root) this.roots.set(key, root);
  }
  private definition(
    request: Request,
    sha: string,
    digest: string,
    load: AgentLoad,
  ): AgentDefinition {
    const a = load.agent;
    const config = a.config!;
    const card = config.agentCard as {
      name: string;
      description: string;
      skills?: { id: string; tags?: string[] }[];
    };
    const backend = this.o.backends.get(a.backend!)!;
    const section = config[backend.providerKey] as Record<string, unknown>;
    const model = backend.mapping.model
      .split('.')
      .reduce<unknown>(
        (value, key) =>
          value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined,
        section,
      );
    const [role, variant] = request.id.split('/');
    return agentDefinition.parse({
      id: request.id,
      role,
      variant,
      name: card.name,
      description: card.description,
      backend: {
        wrapper: backend.id,
        ...(typeof model === 'string' ? { model } : {}),
        secrets: request.secrets,
      },
      skills: [],
      mcpServers: Object.keys((config.mcp ?? {}) as object),
      permissions: { tools: {} },
      memory: { enabled: !!config.memory, scopes: [] },
      capabilities: [
        ...new Set(
          (Array.isArray(card.skills) ? card.skills : []).flatMap((s) =>
            s && typeof s === 'object' ? [s.id, ...(Array.isArray(s.tags) ? s.tags : [])] : [],
          ),
        ),
      ].filter((s) => typeof s === 'string'),
      source: { type: 'git', ...request.source, sha, digest },
      links: {},
    });
  }
  private asPack(load: AgentLoad): PackLoad {
    return { ok: load.ok, issues: load.issues, agents: { agent: load.agent } };
  }
  async preview(input: AgentPreviewRequest): Promise<AgentPreview> {
    const parsed = agentPreviewRequest.parse(input);
    const request: Request = {
      ...parsed,
      source: {
        url: parsed.source.url,
        ref: parsed.source.ref?.trim() || 'HEAD',
        path: parsed.source.path ?? '',
      },
    };
    return this.build(request);
  }
  async previewUpdate(
    id: string,
    to?: { ref?: string; secrets?: Record<string, string> },
  ): Promise<AgentPreview> {
    const entry = this.entry(id);
    return this.build(
      {
        ...entry.request,
        secrets: to?.secrets ?? entry.current.definition.backend.secrets ?? {},
        source: { ...entry.current.source, ...(to?.ref ? { ref: to.ref } : {}) },
      },
      entry,
    );
  }
  private async build(request: Request, against?: Entry): Promise<AgentPreview> {
    const peek = await this.o.sources.peek(request.source);
    const load = await this.load(peek.dir, request.secrets, request.source.path);
    const trust =
      this.o.trusted?.length && remoteAllowed(request.source.url, this.o.trusted)
        ? 'trusted'
        : 'untrusted';
    const surface = load.ok ? await permissionSurface(this.asPack(load), this.o.backends) : [];
    const permissions = load.ok ? [...surface, ...sourcePermission(request.source, trust)] : [];
    const manifestDigest = load.ok ? this.digest(request, peek.sha, load) : '';
    const expiresAt = this.now().getTime() + (this.o.previewTtlMs ?? 30 * 60_000);
    const config = load.agent.config;
    const peers = config?.subAgents as
      { agents?: { name?: unknown; agentCardUrl?: unknown }[] } | undefined;
    const secretsToBind = await Promise.all(
      secretRefs(this.asPack(load)).map(async (s) => ({
        ...s,
        bound: (await this.o.secrets.resolve(s.ref)) !== undefined,
      })),
    );
    const definition = load.ok
      ? this.definition(request, peek.sha, manifestDigest, load)
      : undefined;
    let diff: PackDiff | undefined;
    if (against) {
      const previous = await this.load(
        await this.o.sources.at(against.current.source, against.current.sha),
        against.current.definition.backend.secrets ?? {},
        against.current.source.path,
      );
      diff = configDiff(
        {
          config: previous.agent.config,
          secrets: against.current.definition.backend.secrets ?? {},
        },
        { config: load.agent.config, secrets: request.secrets },
      );
      if (against.current.sha !== peek.sha)
        diff.changed.unshift({
          path: 'source.sha',
          summary: `${against.current.sha.slice(0, 10)} to ${peek.sha.slice(0, 10)}`,
        });
      if (against.current.source.ref !== request.source.ref)
        diff.changed.push({ path: 'source.ref', summary: 'The selected Git ref changed' });
      diff.permissionChanges = permissions.filter(
        (p) => !against.current.permissions.some((old) => canonicalJson(old) === canonicalJson(p)),
      );
    }
    const preview: AgentPreview = {
      previewId: `prev_${randomBytes(12).toString('hex')}`,
      manifestDigest,
      sha: peek.sha,
      ...(definition ? { definition } : {}),
      trust,
      issues: load.issues.map((i) => ({
        ...i,
        severity: i.severity === 'error' ? 'error' : 'warn',
      })),
      permissions,
      secretsToBind,
      declaredSubAgents:
        load.ok && Array.isArray(peers?.agents)
          ? peers.agents.flatMap((p) =>
              p && typeof p.name === 'string' && typeof p.agentCardUrl === 'string'
                ? [{ name: p.name, agentCardUrl: p.agentCardUrl }]
                : [],
            )
          : [],
      expiresAt: new Date(expiresAt).toISOString(),
      ...(diff ? { diff } : {}),
    };
    await this.previews.put(preview.previewId, {
      request,
      preview,
      expiresAt,
      ...(against ? { previous: against.current.digest } : {}),
    });
    return structuredClone(preview);
  }
  private async take(review: Review, id?: string): Promise<HeldAgentPreview> {
    const held = await this.previews.get(review.previewId);
    if (!held || held.expiresAt <= this.now().getTime())
      throw new InstallError('conflict', 'That preview has expired; preview the agent again');
    if (held.preview.manifestDigest !== review.manifestDigest)
      throw new InstallError('conflict', 'The digest is not the one reviewed');
    if (!held.preview.definition)
      throw new InstallError('invalid', 'The agent configuration has errors', held.preview.issues);
    if (id ? held.request.id !== id || !held.previous : held.previous !== undefined)
      throw new InstallError('conflict', 'Use a preview for this agent and this operation');
    return held;
  }
  install(review: Review, actor: ActorRef): Promise<AgentDefinition> {
    return this.exclusive(async (from) => {
      const held = await this.take(review);
      if (this.get(held.request.id))
        throw new InstallError(
          'conflict',
          `Agent ${held.request.id} already exists; update it instead`,
        );
      return this.apply(from, held, review, actor);
    });
  }
  update(id: string, review: Review, actor: ActorRef): Promise<AgentDefinition> {
    return this.exclusive(async (from) => {
      const entry = this.entry(id);
      const held = await this.take(review, id);
      if (held.previous !== entry.current.digest)
        throw new InstallError('conflict', 'This agent changed since the update preview');
      await this.requireUnused(entry.current.definition);
      if (held.preview.manifestDigest === entry.current.digest)
        throw new InstallError('conflict', 'That is the version installed now');
      return this.apply(from, held, review, actor, entry);
    });
  }
  private async apply(
    from: string,
    held: HeldAgentPreview,
    review: Review,
    actor: ActorRef,
    old?: Entry,
  ): Promise<AgentDefinition> {
    const previous = new Set(
      (old?.current.permissions ?? [])
        .filter((p) => held.preview.permissions.some((n) => canonicalJson(n) === canonicalJson(p)))
        .map((p) => p.id),
    );
    const consent = consentFor(held.preview.permissions, review.consent, previous, 'agent');
    // Recheck the moving ref, then pin the immutable commit under its own lock key. This never moves a pack's pin.
    const peek = await this.o.sources.peek(held.request.source);
    const load = await this.load(peek.dir, held.request.secrets, held.request.source.path);
    if (
      !load.ok ||
      peek.sha !== held.preview.sha ||
      this.digest(held.request, peek.sha, load) !== held.preview.manifestDigest
    )
      throw new InstallError(
        'conflict',
        'The source changed after preview; preview the agent again',
      );
    await this.o.sources.resolve({ ...held.request.source, ref: peek.sha });
    const definition = this.definition(held.request, peek.sha, held.preview.manifestDigest, load);
    const version: Version = {
      source: held.request.source,
      sha: peek.sha,
      digest: held.preview.manifestDigest,
      at: this.now().toISOString(),
      by: actor.id,
      action: old ? 'update' : 'install',
      consent,
      definition,
      permissions: held.preview.permissions,
    };
    const entry: Entry = {
      request: held.request,
      current: version,
      history: [...(old?.history ?? []), version],
    };
    const next = new Map(this.entries);
    next.set(definition.id, entry);
    this.remember(version, load);
    await this.commit(from, next, () => this.record(version, actor));
    await this.previews.delete(review.previewId);
    return structuredClone(definition);
  }
  rollback(id: string, sha: string, actor: ActorRef, digest?: string): Promise<AgentDefinition> {
    return this.exclusive(async (from) => {
      const entry = this.entry(id);
      await this.requireUnused(entry.current.definition);
      const target = [...entry.history]
        .reverse()
        .find((v) => v.sha === sha && (!digest || v.digest === digest));
      if (!target) throw new InstallError('not_found', `Agent ${id} was never installed at ${sha}`);
      if (target.digest === entry.current.digest)
        throw new InstallError('conflict', 'That is the version installed now');
      await this.o.sources.at(target.source, target.sha);
      const version: Version = {
        ...target,
        at: this.now().toISOString(),
        by: actor.id,
        action: 'rollback',
      };
      const next = new Map(this.entries);
      next.set(id, {
        ...entry,
        request: {
          ...entry.request,
          source: target.source,
          secrets: target.definition.backend.secrets ?? {},
        },
        current: version,
        history: [...entry.history, version],
      });
      await this.commit(from, next, () => this.record(version, actor));
      return structuredClone(version.definition);
    });
  }
  uninstall(id: string, actor: ActorRef): Promise<void> {
    return this.exclusive(async (from) => {
      const entry = this.entry(id);
      await this.requireUnused(entry.current.definition);
      const next = new Map(this.entries);
      next.delete(id);
      await this.commit(from, next, async () => {
        await this.o.audit?.(
          'agent_definition.uninstalled',
          actor,
          { type: 'agent_definition', id },
          { sha: entry.current.sha, digest: entry.current.digest },
        );
      });
    });
  }
  private async commit(
    from: string,
    next: Map<string, Entry>,
    audit: () => Promise<void>,
  ): Promise<void> {
    const before = [...this.entries.values()];
    const saved = await this.live.save({ version: 1, agents: [...next.values()] }, from);
    try {
      await audit();
    } catch (e) {
      // What is not on record did not happen.
      await this.live.save({ version: 1, agents: before }, saved);
      throw e;
    }
  }
  private async requireUnused(definition: AgentDefinition): Promise<void> {
    if (await this.o.inUse?.(definition))
      throw new InstallError(
        'conflict',
        `An active run may use ${definition.id}; stop or finish it before changing the installed agent`,
      );
  }
  private record(version: Version, actor: ActorRef): Promise<void> {
    return (
      this.o.audit?.(
        `agent_definition.${version.action === 'rollback' ? 'rolled_back' : version.action === 'update' ? 'updated' : 'installed'}`,
        actor,
        { type: 'agent_definition', id: version.definition.id },
        {
          sha: version.sha,
          digest: version.digest,
          source: version.source,
          consent: version.consent,
        },
      ) ?? Promise.resolve()
    );
  }
}

/** Paths changed between two configurations, without echoing config values into the diff. */
function configDiff(from: Record<string, unknown>, to: Record<string, unknown>): PackDiff {
  const diff: PackDiff = { added: [], removed: [], changed: [], permissionChanges: [] };
  const object = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  const visit = (a: Record<string, unknown>, b: Record<string, unknown>, prefix = '') => {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!(key in a)) diff.added.push(path);
      else if (!(key in b)) diff.removed.push(path);
      else if (object(a[key]) && object(b[key])) visit(a[key], b[key], path);
      else if (canonicalJson(a[key] ?? null) !== canonicalJson(b[key] ?? null))
        diff.changed.push({ path, summary: 'The configured value changed' });
    }
  };
  visit(from, to);
  return diff;
}
