import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
  cp,
} from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  ChangeError,
  EditError,
  applyChanges,
  applyTextEdits,
  blankPack,
  describeChanges,
  diffPacks,
  outlineOf,
  readSkill,
  toStudioIssue,
  agentsOf,
  backendOf,
  type Applied,
  type BackendInfo,
  type CatalogueAgentWrite,
  type FileWrite,
  type Obj,
} from '@kramahq/builder';
import {
  agentBlock,
  mapAgentFiles,
  type ActorRef,
  type CreateStudioPack,
  type FindStudioSkills,
  type FoundStudioSkills,
  type GitHomeWrite,
  type Pack,
  type PermissionRequest,
  type PublishStudioPack,
  type StudioAuthor,
  type StudioChangeRequest,
  type StudioChangeResult,
  type StudioCheckItem,
  type StudioCheckResult,
  type SystemHealth,
  type StudioDiff,
  type StudioDocument,
  type StudioHistory,
  type StudioIssue,
  type StudioOptions as StudioChoices,
  type StudioOutlineAgent,
  type StudioPack,
  type StudioPublishPreview,
  type StudioPublishResult,
  type StudioVersion,
  type ToolApproval,
  type ToolServer,
} from '@kramahq/contract';
import {
  updateDocument,
  type BackendCatalog,
  type JsonDocument,
  type SecretResolver,
  renderServer,
} from '@kramahq/engine';
import {
  Git,
  GitError,
  Repo,
  redactUrls,
  type Commit,
  type Draft,
  type Person,
  type Revision,
  type Sources,
} from '@kramahq/git';
import {
  PACK_FILE,
  agentConfigFiles,
  formatGitSource,
  loadPackDir,
  parseGitSource,
  type GitSource,
  type PackLoad,
  type PackLoadEnv,
} from '@kramahq/pack';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { cleanPath, homeAgentId, sameRepo } from '../agents/catalogue.js';
import { lists, modelNames, type ListedModels } from '../agents/models.js';
import type { AgentPool } from '../agents/pool.js';
import { GitHomeError, homeAgentDir, homePackDir, type GitHome } from '../git-home/service.js';
import type { PackManager } from '../packs/manager.js';
import { fileDocument } from '../documents.js';
import {
  DiskRepositories,
  STUDIO_SCHEME,
  type OwnRepository,
  type Repositories,
} from '../repositories.js';
import { isReadOnlySource, readOnlyReason } from '../official-source.js';
import { StudioError } from './error.js';
import { copiedSkill, findSkills, type Looked } from './skills.js';

export { StudioError };

/** Who is acting: the record's actor, and the name their saves and versions carry. */
export interface Who {
  actor: ActorRef;
  person: Person;
}

/** What the caller may do beyond authoring. */
export interface May {
  /** Publish, go back, put into use, push. */
  publish: boolean;
  /** Allow what a pack asks for. */
  allow: boolean;
  edit: boolean;
}

export interface StudioServiceOptions {
  /** Where this organisation's authored packs live: one repository each. Nothing else is kept here. */
  dir: string;
  /**
   * What is noted of each pack beside its repository, when that is not `<name>.json` in `dir`: a document that other
   * servers read too. A pack is then named by `krama-studio://<name>` wherever it is pinned, because the directory it is
   * in is only this server's, and its remote is part of the note, because the repository is made anew on each server.
   */
  notes?: (name: string) => JsonDocument<StudioNote>;
  /** What keeps the repositories. Default: they are only in `dir`. */
  repositories?: Repositories;
  git?: Git;
  sources: Sources;
  packs: PackManager;
  pool: AgentPool;
  backends: BackendCatalog;
  /** Which agents the machine this server runs on can run (see `MachineHealthService`). */
  machine?: () => Promise<SystemHealth> | undefined;
  /** The models a provider listed last on that machine, when it did. */
  models?: (backendId: string) => ListedModels | undefined;
  allowedBackends?: readonly string[] | undefined;
  checkProviderConfig?: PackLoadEnv['checkProviderConfig'];
  secrets: SecretResolver;
  /** The names of the secrets this organisation has, for choosing one by name. */
  secretNames?: () => Promise<string[]>;
  /**
   * What an agent of the organisation's agent catalogue is written into a pack as. Absent: adding one is not offered.
   */
  catalogueAgent?: () => Promise<(id: string) => CatalogueAgentWrite>;
  /**
   * The organisation's git home: where an agent made independent, and a pack made here, are kept. Absent: this instance
   * keeps nothing outside each pack's own repository.
   */
  home?: GitHome;
  /**
   * Addresses a pack is never pushed to: the official source (docs/official-source-design.md). Absent: none beyond the
   * release's upstream.
   */
  readOnly?: (url: string) => boolean;
  /** Starts one agent from its config, waits until it answers, and stops it. Absent: starting is not offered. */
  start?: (agent: { id: string; backend: string; config: Obj; root?: string }) => Promise<void>;
  /** The organisation's tool catalogue, for giving an agent a tool by choosing it and for saying which are blocked. */
  tools?: {
    renderer(): Promise<
      (
        id: string,
        backend: string,
        name?: string,
      ) => { name: string; entry: Record<string, unknown> }
    >;
    blockedAmong(
      entries: readonly { agent: string; name: string; target: string }[],
    ): Promise<{ agent: string; name: string; tool: { name: string } }[]>;
  };
  audit?: (
    kind: string,
    actor: ActorRef,
    subject: { type: string; id: string },
    detail: Record<string, unknown>,
  ) => Promise<void>;
  now?: () => Date;
}

/** The repository of a pack made here, under the directory of an organisation's Studio. Nothing for a name no pack has. */
export function studioRepository(dir: string, name: string): OwnRepository | undefined {
  return NAME.test(name)
    ? { kind: 'studio', name, dir: join(dir, name), drafts: join(dir, `.${name}.drafts`) }
    : undefined;
}

const DRAFT = 'work';
const DRAFT_REF = `draft/${DRAFT}`;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SYSTEM: Person = { name: 'Krama', email: 'krama@localhost' };
const MAX_TEXT = 512 * 1024;
const AGENT_TRAILER = 'Krama-Agent';

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );

const safeParse = (text: string): unknown => {
  try {
    return parseYaml(text);
  } catch {
    return undefined;
  }
};

/** A path inside a pack and nowhere else: relative, no `..`, not git's own, not the pack file. */
function packPath(path: string): string {
  const clean = path.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = clean.split('/');
  if (
    !clean ||
    clean.includes('\0') ||
    /^([a-zA-Z]:)?\//.test(clean) ||
    parts.some((p) => p === '..' || p === '' || p === '.git')
  )
    throw new StudioError('invalid', `${path} is not a path inside the pack`, [
      { field: 'path', message: 'Use a path inside the pack, with no ".."' },
    ]);
  if (clean === PACK_FILE)
    throw new StudioError('invalid', 'The pack file is changed with pack changes, not as a file', [
      { field: 'path', message: 'Use a pack change, or "writePack" for the whole file' },
    ]);
  return clean;
}

/**
 * Whether `path` in `dir` is a place inside `dir` once every link on the way is followed. A pack can come from anyone's
 * repository, so its files are not trusted to stay where their names say. What does not exist yet is judged by the
 * nearest directory that does.
 */
async function staysInside(dir: string, path: string): Promise<boolean> {
  const root = await realpath(dir);
  let at = join(dir, path);
  for (;;) {
    if (await lstat(at).catch(() => undefined)) {
      // A link that points nowhere cannot be judged, so it is refused.
      const real = await realpath(at).catch(() => undefined);
      return real !== undefined && (real === root || real.startsWith(root + sep));
    }
    at = dirname(at);
  }
}

export interface StudioNote {
  createdAt: string;
  createdBy: string;
  copiedFrom?: string;
  /** The repository of the git home it is kept in, by name. */
  home?: { repository: string };
  /** Where it is pushed to, where the repository's own configuration does not last. Never with a credential in it. */
  remote?: string;
}

/**
 * The packs people make on this instance (ADR-0015 "the authored flow", ADR-0022). Each is a git repository of its own:
 * `main` is what is published, one draft branch holds the work in progress, every save is a commit by the person, and a
 * published version is an immutable revision. A published version is put into use through the same pack manager, with
 * the same consent, as a pack installed from anywhere else. Nothing about a pack lives outside its repository except a
 * note of where it was copied from.
 */
export class StudioService {
  private readonly git: Git;
  private readonly now: () => Date;
  private readonly kept: Repositories;
  private readonly gitCache = new Map<
    string,
    { at: number; value?: { dir: string; sha: string }; error?: Error }
  >();

  constructor(private readonly o: StudioServiceOptions) {
    this.git = o.git ?? new Git();
    this.now = o.now ?? (() => new Date());
    this.kept = o.repositories ?? new DiskRepositories();
  }

  // ---- where things are ---------------------------------------------------------------------------------------------

  private dirOf(name: string): string {
    if (!NAME.test(name))
      throw new StudioError('not_found', `There is no pack called ${name} here`);
    return join(this.o.dir, name);
  }

  private own(name: string): OwnRepository {
    this.dirOf(name);
    return studioRepository(this.o.dir, name)!;
  }

  /** The address a pack is read and pinned by. */
  private address(name: string): string {
    return this.o.notes ? `${STUDIO_SCHEME}${name}` : resolve(this.dirOf(name));
  }

  /** Changes a pack as the only one doing so. Not to be asked for inside a change of the same pack. */
  private alone<T>(name: string, work: () => Promise<T>): Promise<T> {
    return this.kept.change(this.own(name), work);
  }

  private async names(): Promise<string[]> {
    return (
      (await this.kept.names('studio')) ??
      (await readdir(this.o.dir, { withFileTypes: true }).catch(() => []))
        .filter((d) => d.isDirectory() && NAME.test(d.name))
        .map((d) => d.name)
    );
  }

  private async repo(name: string): Promise<Repo> {
    const dir = this.dirOf(name);
    await this.kept.fresh(this.own(name));
    if (!(await exists(join(dir, '.git'))))
      throw new StudioError('not_found', `There is no pack called ${name} in the Studio`);
    return Repo.open(dir, { git: this.git });
  }

  private async draft(repo: Repo): Promise<Draft> {
    return (await repo.draft(DRAFT)) ?? (await repo.createDraft(DRAFT, SYSTEM));
  }

  private note(name: string): JsonDocument<StudioNote> {
    return (
      this.o.notes?.(name) ??
      fileDocument<StudioNote>(join(this.o.dir, `${name}.json`), { lenient: true })
    );
  }

  private async meta(name: string): Promise<StudioNote | undefined> {
    return (await this.note(name).get()).value;
  }

  /** Where a pack is pushed to, if anyone said. */
  private async remoteOf(repo: Repo, name: string): Promise<string | undefined> {
    return this.o.notes
      ? (await this.meta(name))?.remote
      : (await repo.remotes()).find((r) => r.name === 'origin')?.url;
  }

  private backendInfos(): BackendInfo[] {
    return this.o.backends.list();
  }

  private allowed(id: string): boolean {
    const allow = this.o.allowedBackends ?? [];
    return allow.length === 0 || allow.includes(id);
  }

  /** The backends a new agent can be given, the ones that can lead first. */
  private usableBackends(): BackendInfo[] {
    // The order a person is offered them in, and so what a new agent gets when nothing is chosen.
    const order = ['a2a-claude', 'a2a-codex', 'a2a-copilot', 'a2a-opencode'];
    const rank = (b: BackendInfo): number => {
      const i = order.indexOf(b.id);
      return (b.capabilities.canOrchestrate ? 0 : 100) + (i < 0 ? order.length : i);
    };
    return this.backendInfos()
      .filter((b) => this.allowed(b.id))
      .sort((x, y) => rank(x) - rank(y));
  }

  private loadEnv(): PackLoadEnv {
    return {
      backends: this.o.backends,
      allowedBackends: this.o.allowedBackends,
      checkProviderConfig: this.o.checkProviderConfig,
      // An agent taken from git is fetched to be read, never pinned by a draft; what was fetched is kept a while so a
      // document does not wait on the network each time it is asked for.
      resolveGit: async (s: GitSource) => {
        const key = formatGitSource(s);
        const hit = this.gitCache.get(key);
        const age = hit ? this.now().getTime() - hit.at : Infinity;
        if (hit?.value && age < 10 * 60_000) return hit.value;
        if (hit?.error && age < 60_000) throw hit.error;
        try {
          const p = await this.o.sources.peek(s);
          const value = { dir: p.dir, sha: p.sha, checkout: p.checkout };
          this.gitCache.set(key, { at: this.now().getTime(), value });
          return value;
        } catch (e) {
          this.gitCache.set(key, { at: this.now().getTime(), error: e as Error });
          throw e;
        }
      },
    };
  }

  private async record(
    kind: string,
    who: Who,
    name: string,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    await this.o.audit?.(
      kind,
      who.actor,
      { type: 'pack', id: `pack_${name}` },
      { name, ...detail },
    );
  }

  // ---- reading one state of a pack ----------------------------------------------------------------------------------

  private async filesOf(dir: string): Promise<{ path: string; size: number }[]> {
    const out: { path: string; size: number }[] = [];
    const walk = async (at: string): Promise<void> => {
      if (out.length >= 500) return;
      for (const entry of (await readdir(at, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (entry.name === '.git') continue;
        const full = join(at, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          const path = relative(dir, full).split(sep).join('/');
          if (path !== PACK_FILE) out.push({ path, size: (await stat(full)).size });
        }
      }
    };
    await walk(dir).catch(() => undefined);
    return out;
  }

  /**
   * Says, of each agent taken from git that is kept in the organisation's git home, where it is changed and whether this
   * pack pins its newest commit, so "update available" can be shown where the agent is.
   */
  private async homeOfAgents(agents: StudioOutlineAgent[]): Promise<void> {
    const home = this.o.home;
    if (!home?.configured || !agents.some((a) => a.kind === 'git' && a.source)) return;
    const kept = await home.agents().catch(() => []);
    for (const agent of agents) {
      if (agent.kind !== 'git' || !agent.source) continue;
      const s = parseGitSource(agent.source);
      if ('error' in s) continue;
      const found = kept.find(
        (h) => sameRepo(h.url, s.url) && cleanPath(h.dir) === cleanPath(s.path),
      );
      if (!found) continue;
      const last = await home.lastChange(found.repository, found.dir, s.ref).catch(() => undefined);
      agent.home = {
        agent: homeAgentId(found.url, found.dir),
        repository: found.repository,
        newest: found.sha,
        behind: (last ?? s.ref) !== found.sha,
      };
    }
  }

  /** What a person is told of a skill whose files are in the pack. Nothing for one that is somewhere else. */
  private async skillFacts(
    dir: string,
    path: string,
  ): Promise<{ description?: string; scripts?: boolean; editable?: boolean }> {
    if (/^([a-zA-Z]:)?[\\/]/.test(path)) return {};
    const at = relative(dir, resolve(dir, path));
    if (at.split(sep).includes('..') || !(await staysInside(dir, join(at, 'SKILL.md')))) return {};
    const text = await readFile(join(dir, at, 'SKILL.md'), 'utf8').catch(() => undefined);
    if (text === undefined || text.length > MAX_TEXT) return {};
    const read = readSkill(text);
    const scripts = await stat(join(dir, at, 'scripts')).then(
      (s) => s.isDirectory(),
      () => false,
    );
    return {
      ...('problem' in read ? {} : { description: read.description, editable: true }),
      ...(scripts ? { scripts } : {}),
    };
  }

  /** The skills in a repository, to copy one from. */
  async findSkills(q: FindStudioSkills): Promise<FoundStudioSkills> {
    return findSkills(this.o.sources, q);
  }

  private async documentOf(
    name: string,
    dir: string,
    at: StudioDocument['at'],
    editable: boolean,
  ): Promise<{ document: StudioDocument; load: PackLoad }> {
    const text = await readFile(join(dir, PACK_FILE), 'utf8').catch(() => '');
    const load = await loadPackDir(dir, this.loadEnv());
    const manifest = safeParse(text);
    const resolved = Object.fromEntries(
      Object.values(load.agents).map((a) => [a.id, a.kind === 'git' ? a.config : undefined]),
    );
    const outline = outlineOf(manifest, this.backendInfos(), resolved);
    await this.homeOfAgents(outline.agents);
    for (const agent of outline.agents) {
      if (agent.kind !== 'own') continue;
      for (const skill of agent.skills)
        Object.assign(skill, await this.skillFacts(dir, skill.path));
      if (!agent.playbook) continue;
      const file = resolve(dir, agent.playbook);
      if (!file.startsWith(resolve(dir) + sep)) continue;
      if (!(await staysInside(dir, relative(dir, file)))) continue;
      const body = await readFile(file, 'utf8').catch(() => undefined);
      if (body !== undefined && body.length <= MAX_TEXT) agent.playbookText = body;
    }
    const issues: StudioIssue[] = load.issues.map(toStudioIssue);
    if (
      isObj(manifest) &&
      typeof manifest['name'] === 'string' &&
      manifest['name'] !== name &&
      editable
    )
      issues.unshift({
        severity: 'error',
        code: 'name_changed',
        path: 'name',
        message: `The pack file says its name is "${manifest['name']}", but this pack is ${name}. A pack keeps its name; make a copy to have one under another name.`,
        target: { part: 'pack' },
        fix: `Set the name back to ${name}.`,
      });
    // A tool the organisation blocked is said here, on the agent that has it: the pack keeps its own copy of the tool, so
    // nothing else would tell its author.
    if (this.o.tools) {
      const blocked = await this.o.tools
        .blockedAmong(
          outline.agents.flatMap((a) =>
            a.tools.map((t) => ({ agent: a.id, name: t.name, target: t.target })),
          ),
        )
        .catch(() => []);
      for (const b of blocked)
        issues.push({
          severity: 'error',
          code: 'tool_blocked',
          path: `agents.${b.agent}.config.mcp.${b.name}`,
          message: `${b.tool.name} is blocked in this organisation, and ${b.agent} has it.`,
          target: { agent: b.agent, part: 'tools' },
          fix: `Take ${b.name} from ${b.agent}, or allow it again under Tools, which an administrator can do.`,
        });
    }
    return {
      load,
      document: {
        name,
        at,
        editable,
        text,
        ...(isObj(manifest) ? { manifest } : {}),
        outline,
        issues,
        files: await this.filesOf(dir),
      },
    };
  }

  /** The commit a state is named by: `draft`, `published`, a version number, or a save's id. */
  private async refOf(repo: Repo, at: string | number | undefined): Promise<string> {
    if (at === undefined || at === 'draft') {
      await this.draft(repo);
      return repo.resolve(DRAFT_REF);
    }
    if (at === 'published') return (await repo.production()).sha;
    if (typeof at === 'number' || /^\d{1,6}$/.test(at))
      return (await repo.revision(Number(at))).sha;
    return repo.resolve(at).catch(() => {
      throw new StudioError('not_found', `There is no version or save "${at}" of this pack`);
    });
  }

  /** One state of an authored pack: its draft (the default), what is published, or a version by number. */
  async document(name: string, at?: string | number): Promise<StudioDocument> {
    const repo = await this.repo(name);
    if (at === undefined || at === 'draft') {
      const draft = await this.draft(repo);
      const head = await repo.resolve(DRAFT_REF);
      const last = (await draft.log({ limit: 1 }))[0];
      return (
        await this.documentOf(
          name,
          draft.dir,
          { kind: 'draft', head, ...(last ? { savedAt: new Date(last.at).toISOString() } : {}) },
          true,
        )
      ).document;
    }
    const sha = await this.refOf(repo, at);
    const revision = (await repo.revisions()).find((r) => r.sha === sha);
    const dir = await this.o.sources.at({ url: this.address(name), path: '' }, sha);
    return (
      await this.documentOf(
        name,
        dir,
        revision ? { kind: 'version', version: revision.n, sha } : { kind: 'draft', head: sha },
        false,
      )
    ).document;
  }

  /** The same reading of a pack in the catalogue that was not made here: to understand it before using or copying it. */
  async installedDocument(packId: string): Promise<StudioDocument> {
    const pack = await this.o.packs.get(packId);
    if (!pack) throw new StudioError('not_found', `There is no pack ${packId} here`);
    const dir = await this.o.packs.rootOf(packId).catch(() => undefined);
    if (dir)
      return (
        await this.documentOf(pack.name, dir, { kind: 'installed', sha: pack.source.sha }, false)
      ).document;
    // A pack that ships with Krama has no files: it is shown from what the catalogue holds.
    const manifest = manifestOfPack(pack);
    return {
      name: pack.name,
      at: { kind: 'installed', sha: pack.source.sha },
      editable: false,
      text: stringifyYaml(manifest, { lineWidth: 0 }),
      manifest,
      outline: outlineOf(manifest, this.backendInfos()),
      issues: [],
      files: [],
    };
  }

  /** One file beside the pack file, as a state of the pack holds it. */
  async file(
    name: string,
    path: string,
    at?: string | number,
  ): Promise<{
    path: string;
    size: number;
    content?: string;
    binary?: boolean;
    truncated?: boolean;
  }> {
    const repo = await this.repo(name);
    const clean = path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (clean.split('/').some((p) => p === '..' || p === '.git') || /^([a-zA-Z]:)?\//.test(clean))
      throw new StudioError('invalid', `${path} is not a path inside the pack`);
    const dir =
      at === undefined || at === 'draft'
        ? (await this.draft(repo)).dir
        : await this.o.sources.at(
            { url: this.address(name), path: '' },
            await this.refOf(repo, at),
          );
    const bytes = (await staysInside(dir, clean))
      ? await readFile(join(dir, clean)).catch(() => undefined)
      : undefined;
    if (!bytes) throw new StudioError('not_found', `${path} is not a file of this pack`);
    if (bytes.subarray(0, 8000).includes(0))
      return { path: clean, size: bytes.length, binary: true };
    return {
      path: clean,
      size: bytes.length,
      content: bytes.subarray(0, MAX_TEXT).toString('utf8'),
      truncated: bytes.length > MAX_TEXT,
    };
  }

  // ---- the list -----------------------------------------------------------------------------------------------------

  private author(c: { author: Person; body?: string } | { tagger: Person }): StudioAuthor {
    const person = 'author' in c ? c.author : c.tagger;
    const agent =
      'body' in c ? new RegExp(`^${AGENT_TRAILER}: (.+)$`, 'm').exec(c.body ?? '')?.[1] : undefined;
    const id = /^(.+)@krama\.local$/.exec(person.email)?.[1];
    return {
      name: agent ? `${agent} (for ${person.name})` : person.name,
      ...(id ? { id } : {}),
      kind: agent ? 'agent' : 'person',
    };
  }

  private async versionOf(
    repo: Repo,
    r: Revision,
    latestSha: string,
    inUseSha: string | undefined,
    full = true,
  ): Promise<StudioVersion> {
    const manifest = full ? safeParse((await repo.read(r.name, PACK_FILE)) ?? '') : undefined;
    const restores = /^Rollback to rev\/(\d+)/.exec(r.message)?.[1];
    return {
      number: r.n,
      ...(isObj(manifest) && typeof manifest['version'] === 'string'
        ? { packVersion: manifest['version'] }
        : {}),
      note: restores ? `Went back to version ${restores}` : r.label,
      by: this.author(r),
      at: new Date(r.at).toISOString(),
      sha: r.sha,
      latest: r.sha === latestSha,
      inUse: r.sha === inUseSha,
      ...(restores ? { restores: Number(restores) } : {}),
    };
  }

  /**
   * Where a pack stands. `full` also loads the draft to count what is wrong with it; a list leaves that out, because
   * loading every pack to draw a list makes the list slow.
   */
  private async summary(name: string, full = true): Promise<StudioPack> {
    const repo = await this.repo(name);
    // The draft's directory is where it always is; asking git for it is only needed when it is not there yet.
    const draftDir = join(repo.draftsDir, DRAFT);
    const draft = (await exists(draftDir)) ? { dir: draftDir } : await this.draft(repo);
    const [head, main, revisions, remote] = await Promise.all([
      repo.resolve(DRAFT_REF),
      repo.resolve('main'),
      repo.revisions(),
      this.remoteOf(repo, name),
    ]);
    const latestRev = revisions.find((r) => r.sha === main);
    const production = { sha: main, revision: latestRev };
    const installed = this.o.packs.installed(`pack_${name}`);
    const inUseSha = installed?.authored === name ? installed.current.sha : undefined;
    const inUseRev = revisions.find((r) => r.sha === inUseSha);
    const differs =
      head !== production.sha && (await repo.changes(production.sha, head)).length > 0;
    const state: StudioPack['state'] = !latestRev ? 'new' : differs ? 'changed' : 'published';
    const document = full
      ? (await this.documentOf(name, draft.dir, { kind: 'draft', head }, true)).document
      : undefined;
    const manifest =
      document?.manifest ??
      safeParse(await readFile(join(draft.dir, PACK_FILE), 'utf8').catch(() => ''));
    const saves = differs || !latestRev ? await repo.log(`main..${DRAFT_REF}`, { limit: 200 }) : [];
    const last = saves[0];
    const meta = await this.meta(name);
    const latest = latestRev
      ? await this.versionOf(repo, latestRev, production.sha, inUseSha, full)
      : undefined;
    let waiting: StudioPack['waiting'];
    if (full && latestRev && inUseSha !== latestRev.sha) {
      const needs = await this.o.packs
        .authoredNeeds({ name, src: { url: this.address(name), ref: latestRev.name } })
        .catch(() => []);
      if (needs.length) waiting = { version: latestRev.n, permissions: needs };
    }
    const description =
      isObj(manifest) && typeof manifest['description'] === 'string' ? manifest['description'] : '';
    let home: StudioPack['home'];
    if (meta?.home && this.o.home) {
      const kept = await this.o.home.get(meta.home.repository).catch(() => undefined);
      if (kept) home = { repository: kept.name, dir: homePackDir(name), push: kept.push };
    }
    return {
      name,
      packId: `pack_${name}`,
      description,
      agents:
        isObj(manifest) && isObj(manifest['agents']) ? Object.keys(manifest['agents']).length : 0,
      state,
      ...(state !== 'published' && last
        ? {
            draft: {
              head,
              savedAt: new Date(last.at).toISOString(),
              savedBy: this.author(last),
              saves: saves.length,
              ...(document
                ? {
                    errors: document.issues.filter((i) => i.severity === 'error').length,
                    warnings: document.issues.filter((i) => i.severity === 'warning').length,
                  }
                : {}),
            },
          }
        : {}),
      ...(latest ? { latest } : {}),
      ...(inUseRev
        ? { inUse: await this.versionOf(repo, inUseRev, production.sha, inUseSha, full) }
        : {}),
      ...(waiting ? { waiting } : {}),
      ...(remote ? { remote: { url: redactUrls(remote) } } : {}),
      ...(meta?.copiedFrom ? { copiedFrom: meta.copiedFrom } : {}),
      ...(home ? { home } : {}),
      updatedAt: new Date(last?.at ?? latestRev?.at ?? meta?.createdAt ?? this.now()).toISOString(),
    };
  }

  async get(name: string): Promise<StudioPack> {
    return this.summary(name);
  }

  async list(): Promise<StudioPack[]> {
    const names = await this.names();
    const all = await Promise.all(
      names.map((name) => this.summary(name, false).catch(() => undefined)),
    );
    const out = all.filter((p): p is StudioPack => p !== undefined);
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // ---- making one ---------------------------------------------------------------------------------------------------

  async create(req: CreateStudioPack, who: Who): Promise<StudioPack> {
    const { name } = req;
    return this.alone(name, async () => {
      const dir = this.dirOf(name);
      if (await exists(dir))
        throw new StudioError('conflict', `There is already a pack called ${name} in the Studio`, [
          { field: 'name', message: 'Choose another name' },
        ]);
      if (this.o.packs.takenByAnother(`pack_${name}`, name))
        throw new StudioError(
          'conflict',
          `There is already a pack called ${name} on this instance. A copy needs a name of its own.`,
          [{ field: 'name', message: 'Choose another name' }],
        );
      const from = req.from ?? { kind: 'blank' as const };
      // What to start from is read before anything is made, so a source that cannot be read leaves nothing behind.
      let seedDir: string | undefined;
      let seedText: string | undefined;
      let copiedFrom: string | undefined;
      if (from.kind === 'pack') {
        const pack = await this.o.packs.get(from.packId);
        if (!pack) throw new StudioError('not_found', `There is no pack ${from.packId} to copy`);
        seedDir = await this.o.packs.rootOf(from.packId).catch(() => undefined);
        if (!seedDir) seedText = stringifyYaml(manifestOfPack(pack), { lineWidth: 0 });
        copiedFrom = pack.id;
      } else if (from.kind === 'studio') {
        const other = await this.repo(from.name);
        seedDir =
          from.version === undefined
            ? (await this.draft(other)).dir
            : await this.o.sources.at(
                { url: this.address(from.name), path: '' },
                (await other.revision(from.version)).sha,
              );
        copiedFrom = `pack_${from.name}`;
      } else {
        const backend = this.usableBackends().find((b) => b.capabilities.canOrchestrate);
        if (!backend)
          throw new StudioError(
            'conflict',
            'This instance has no backend that can lead a team, so a pack cannot be started here',
          );
        seedText = blankPack(name, req.description, backend);
      }

      await mkdir(this.o.dir, { recursive: true });
      try {
        const repo = await Repo.init(dir, who.person, { git: this.git });
        const draft = await repo.createDraft(DRAFT, who.person);
        if (seedDir)
          await cp(seedDir, draft.dir, {
            recursive: true,
            // Links are left behind: a copy holds files, and nothing that points out of it.
            filter: async (s) => !/[\\/]\.git$/.test(s) && !(await lstat(s)).isSymbolicLink(),
          });
        else await writeFile(join(draft.dir, PACK_FILE), seedText!);
        if (from.kind !== 'blank') {
          // The copy is the same pack under its own name: two edits to the file, and not a line more.
          const file = join(draft.dir, PACK_FILE);
          const text = await readFile(file, 'utf8');
          const edited = applyTextEdits(text, [
            { op: 'set', path: ['name'], value: name },
            { op: 'set', path: ['description'], value: req.description },
          ]);
          await writeFile(file, edited.text);
        }
        await draft.save(who.person, {
          message: copiedFrom
            ? `Start ${name} as a copy of ${copiedFrom.replace(/^pack_/, '')}`
            : `Start ${name}`,
        });
        // Kept in the git home from the start, when there is one: the commit is made now, by the person who made the pack.
        let kept: Omit<GitHomeWrite, 'push'> | undefined;
        if (this.o.home?.configured && req.repository !== null)
          kept = await this.o.home.write(
            {
              ...(req.repository ? { repository: req.repository } : {}),
              dir: homePackDir(name),
              files: await this.packFiles(draft.dir),
              message: `Start ${name}`,
              create: true,
              taken: `The git home already holds a different pack called ${name}. Choose another name, or do not keep this one in the git home.`,
            },
            who,
          );
        else if (req.repository)
          throw new StudioError(
            'conflict',
            'This organisation has no git home to keep a pack in. An administrator names a repository under Settings first.',
          );
        const meta: StudioNote = {
          createdAt: this.now().toISOString(),
          createdBy: who.actor.id,
          ...(copiedFrom ? { copiedFrom } : {}),
          ...(kept ? { home: { repository: kept.repository } } : {}),
        };
        await updateDocument(this.note(name), () => meta);
        await this.kept.keep(this.own(name));
        // The push is a step of its own: when it fails the pack is made all the same, and its state says so.
        if (kept) await this.o.home!.push(kept.repository, who);
      } catch (e) {
        await this.destroy(name).catch(() => undefined);
        throw this.problem(e);
      }
      await this.record('studio.pack.created', who, name, copiedFrom ? { copiedFrom } : {});
      return this.summary(name);
    });
  }

  private async destroy(name: string): Promise<void> {
    await this.kept.remove(this.own(name));
    const { value, version } = await this.note(name).get();
    if (value !== undefined) await this.note(name).remove(version);
  }

  /** Removes a pack from the Studio, with its history. Refused while a version of it is in use. */
  async remove(name: string, who: Who): Promise<void> {
    return this.alone(name, async () => {
      await this.repo(name);
      if (this.o.packs.installed(`pack_${name}`)?.authored === name)
        throw new StudioError(
          'conflict',
          `${name} is in use on this instance. Remove it from the packs first; then it can be deleted here.`,
        );
      await this.destroy(name);
      await this.record('studio.pack.deleted', who, name);
    });
  }

  // ---- changing the draft -------------------------------------------------------------------------------------------

  private problem(e: unknown): Error {
    if (e instanceof StudioError) return e;
    if (e instanceof ChangeError)
      return new StudioError('invalid', e.message, [{ field: e.field, message: e.message }]);
    if (e instanceof EditError) return new StudioError('invalid', e.message);
    if (e instanceof GitHomeError)
      return new StudioError(
        e.code === 'validation_failed'
          ? 'invalid'
          : e.code === 'not_found'
            ? 'not_found'
            : 'conflict',
        e.message,
      );
    if (e instanceof GitError && e.code === 'secret_found')
      return new StudioError('invalid', e.message, [
        { field: 'secret', message: 'A credential was found, so nothing was saved' },
      ]);
    return e as Error;
  }

  async change(name: string, given: StudioChangeRequest, who: Who): Promise<StudioChangeResult> {
    // A skill of a repository becomes a change that carries its files, before anything of this pack is held up for it.
    const req: StudioChangeRequest = { ...given, changes: [] };
    const looked: Looked = new Map();
    for (const c of given.changes)
      req.changes.push(c.op === 'copySkill' ? await copiedSkill(this.o.sources, c, looked) : c);
    return this.alone(name, async () => {
      const repo = await this.repo(name);
      const draft = await this.draft(repo);
      if (!(await draft.isClean())) await draft.discardPending();
      const before = await repo.resolve(DRAFT_REF);
      if (req.expectedHead && req.expectedHead !== before)
        throw new StudioError(
          'precondition',
          'The draft was changed since you read it. Read it again, then make the change.',
        );
      const file = join(draft.dir, PACK_FILE);
      const text = await readFile(file, 'utf8').catch(() => '');
      const pool = this.o.pool.list();
      try {
        // An agent chosen from the catalogue may carry catalogue tools, so both are read before the change is applied.
        const fromCatalogue = req.changes.some(
          (c) => (c.op === 'addAgent' || c.op === 'replaceAgent') && c.agent.kind === 'catalogue',
        );
        const tool =
          fromCatalogue || req.changes.some((c) => c.op === 'useTool')
            ? await this.o.tools?.renderer()
            : undefined;
        const catalogueAgent = fromCatalogue ? await this.o.catalogueAgent?.() : undefined;
        // Where each agent made independent by these changes was kept. The commit is made first: the pack can only
        // name a commit that exists.
        const kept = new Map<string, string>();
        // What each agent brought back into the pack by these changes is made of, read from the commit it pinned.
        const brought = new Map<string, { config: Obj; files: FileWrite[] }>();
        const home = this.o.home;
        const held = new Map<string, string>();
        for (const c of req.changes)
          if (c.op === 'setSkill') {
            const at = packPath(join(c.path, 'SKILL.md'));
            const body = (await staysInside(draft.dir, at))
              ? await readFile(join(draft.dir, at), 'utf8').catch(() => undefined)
              : undefined;
            if (body !== undefined) held.set(at, body);
          }
        const ctx = {
          packFile: (path: string) => held.get(path),
          ...(tool ? { tool } : {}),
          toolEntry: (server: ToolServer, backend: string, approval: ToolApproval) =>
            renderServer(server, backend, approval).entry,
          ...(catalogueAgent ? { catalogueAgent } : {}),
          ...(home?.configured ? { independent: (agent: string) => kept.get(agent) } : {}),
          inPack: (agent: string) => brought.get(agent),
          backends: this.usableBackends(),
          poolSource: (id: string) => {
            const s = pool.find((d) => d.id === id)?.source;
            return s?.type === 'git' && s.url
              ? `${s.url}${s.ref ? `@${s.ref}` : ''}${s.path ? `#${s.path}` : ''}`
              : undefined;
          },
        };
        const written: Omit<GitHomeWrite, 'push'>[] = [];
        for (const [i, c] of req.changes.entries()) {
          if (c.op === 'bringIntoPack') {
            const made = await this.broughtBack(
              applyChanges(text, req.changes.slice(0, i), ctx),
              c.agent,
            );
            if (made) brought.set(c.agent, made);
            continue;
          }
          if (c.op !== 'makeIndependent') continue;
          if (req.preview)
            throw new StudioError(
              'invalid',
              'Making an agent independent writes a commit to the git home, so it cannot be previewed. Send it without preview.',
            );
          if (!home?.configured)
            throw new StudioError(
              'conflict',
              'This organisation has no git home to keep an independent agent in. An administrator names a repository under Settings first.',
            );
          // The agent as the changes before this one leave it.
          const before = applyChanges(text, req.changes.slice(0, i), ctx);
          const made = await home.write(
            await this.independentAgent(name, draft.dir, before, c),
            who,
          );
          written.push(made);
          kept.set(c.agent, `${made.url}@${made.sha}#${made.dir}`);
        }
        const applied = applyChanges(text, req.changes, ctx);
        const exact = applied.exact;
        const secretsBefore = new Set(
          (await loadPackDir(draft.dir, this.loadEnv())).issues
            .filter((i) => i.code === 'secret_in_config')
            .map((i) => i.path),
        );
        if (applied.text !== text) await writeFile(file, applied.text);
        for (const f of applied.files) {
          const path = packPath(f.path);
          if (!(await staysInside(draft.dir, path)))
            throw new StudioError('invalid', `${f.path} is not a path inside the pack`);
          const target = join(draft.dir, path);
          if ('delete' in f) await rm(target, { force: true });
          else {
            await mkdir(dirname(target), { recursive: true });
            const bytes = Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8');
            await writeFile(target, bytes);
            // A script that says what runs it is one that may be run, as it was where it came from.
            if (bytes.subarray(0, 2).toString('latin1') === '#!') await chmod(target, 0o755);
          }
        }
        // A credential written into a config is refused like one written into a file, with where it is.
        const leaked = (await loadPackDir(draft.dir, this.loadEnv())).issues.filter(
          (i) => i.code === 'secret_in_config' && !secretsBefore.has(i.path),
        );
        if (leaked.length)
          throw new StudioError(
            'invalid',
            `This looks like a credential, so nothing was saved: ${leaked.map((i) => i.path).join(', ')}. Name a secret instead; a secret's value never goes in a pack.`,
            leaked.map((i) => ({ field: i.path, message: i.message })),
          );

        if (req.preview) {
          const pending = await draft.pending();
          const { document } = await this.documentOf(
            name,
            draft.dir,
            { kind: 'draft', head: before },
            true,
          );
          const result: StudioChangeResult = {
            document,
            exact,
            diff: {
              from: before,
              to: 'preview',
              same: pending.changes.length === 0,
              entries: diffPacks(safeParse(text), safeParse(applied.text), this.backendInfos()),
              files: pending.changes,
              newPermissions: [],
              patch: pending.patch.text,
              patchTruncated: pending.patch.truncated,
            },
          };
          await draft.discardPending();
          return result;
        }

        const message = req.note?.trim() || describeChanges(given.changes);
        const saved = await draft.save(who.person, {
          message,
          ...(req.agent ? { trailers: { [AGENT_TRAILER]: req.agent } } : {}),
        });
        const head = saved?.sha ?? before;
        const at = this.now().toISOString();
        await this.kept.keep(this.own(name));
        if (saved)
          await this.record('studio.draft.saved', who, name, {
            save: saved.sha,
            message,
            ...(req.agent ? { agent: req.agent } : {}),
          });
        return {
          document: (
            await this.documentOf(name, draft.dir, { kind: 'draft', head, savedAt: at }, true)
          ).document,
          ...(saved ? { saved: { id: saved.sha, at, message } } : {}),
          diff: await this.diffOf(repo, name, before, head),
          exact,
          ...(written.length ? { home: await this.pushed(written, who) } : {}),
        };
      } catch (e) {
        await draft.discardPending().catch(() => undefined);
        throw this.problem(e);
      }
    });
  }

  /**
   * Sends what was just committed to the git home, one push for each repository, and says for each commit how that went.
   * A push that fails is part of the answer: the commit is kept, and the push is tried again on the git home.
   */
  private async pushed(
    written: readonly Omit<GitHomeWrite, 'push'>[],
    who: Who,
  ): Promise<GitHomeWrite[]> {
    const states = new Map<string, GitHomeWrite['push']>();
    for (const repository of new Set(written.map((w) => w.repository)))
      states.set(repository, (await this.o.home!.push(repository, who)).push);
    return written.map((w) => ({ ...w, push: states.get(w.repository)! }));
  }

  /**
   * An agent of a draft as a directory of its own: its config, and the files that config reads (its instructions file and
   * its skills), moved beside it so the directory is whole. The config then points at them there. Nothing of the pack
   * that is not this agent's is taken.
   */
  private async independentAgent(
    pack: string,
    draftDir: string,
    state: Applied,
    change: { agent: string; name?: string | undefined; repository?: string | undefined },
  ): Promise<Parameters<GitHome['write']>[0]> {
    const refuse = (message: string): never => {
      throw new StudioError('invalid', message, [{ field: 'agent', message }]);
    };
    const entry = agentsOf(safeParse(state.text))[change.agent];
    if (!entry) refuse(`There is no agent "${change.agent}" in this pack`);
    if (entry!['git'] !== undefined && !entry!['external'])
      return this.copiedAgent(pack, change, gitSourceText(entry!['git']));
    const config = entry!['config'];
    if (!isObj(config))
      refuse(
        entry!['external'] || entry!['git'] !== undefined
          ? `${change.agent} is already independent: it has a place of its own, and this pack refers to it.`
          : `${change.agent} has no config to keep`,
      );
    const backend = backendOf(config as Obj, this.backendInfos());
    if (!backend)
      refuse(
        `${change.agent} has no backend this instance knows, so it cannot be kept on its own. Choose what it runs on first.`,
      );
    // What these changes wrote and have not saved yet is read before what the draft holds.
    const pending = new Map<string, Buffer | undefined>();
    for (const f of state.files)
      pending.set(
        packPath(f.path),
        'delete' in f
          ? undefined
          : Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8'),
      );
    const inPack = (raw: string): string => {
      if (/^([a-zA-Z]:)?[\\/]/.test(raw) || raw.split(/[\\/]/).includes('..'))
        refuse(
          `${change.agent} reads ${raw}, which is outside the pack, so it cannot be kept on its own.`,
        );
      return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    };
    const read = async (path: string): Promise<Buffer | undefined> => {
      if (pending.has(path)) return pending.get(path);
      if (!(await staysInside(draftDir, path))) return undefined;
      return readFile(join(draftDir, path)).catch(() => undefined);
    };
    const under = async (dir: string): Promise<string[]> => {
      const found = new Set<string>();
      if (await staysInside(draftDir, dir))
        for (const f of await this.filesOf(join(draftDir, dir))) found.add(`${dir}/${f.path}`);
      for (const [path, bytes] of pending) {
        if (!path.startsWith(`${dir}/`)) continue;
        if (bytes) found.add(path);
        else found.delete(path);
      }
      return [...found].sort();
    };
    const files: { path: string; content: Buffer | string }[] = [];
    const next: Obj = structuredClone(config as Obj);
    const block = agentBlock(next);
    const given = block ? (next[block.name] as Obj) : undefined;
    if (given && block?.instructions) {
      const from = inPack(block.instructions);
      const bytes = await read(from);
      if (!bytes)
        refuse(
          `${change.agent} reads its instructions from ${from}, and that file is not in the pack.`,
        );
      const to = `instructions/${from.split('/').pop()!}`;
      files.push({ path: to, content: bytes! });
      given['instructions'] = `./${to}`;
    }
    if (given && block?.skills.length) {
      const taken = new Set<string>();
      given['skills'] = await Promise.all(
        block.skills.map(async (raw) => {
          if (typeof raw !== 'string') return raw;
          const from = inPack(raw);
          let to = from.split('/').pop()!;
          while (taken.has(to)) to = `${to}-2`;
          taken.add(to);
          for (const path of await under(from)) {
            const bytes = await read(path);
            if (bytes)
              files.push({ path: `skills/${to}/${path.slice(from.length + 1)}`, content: bytes });
          }
          return `./skills/${to}`;
        }),
      );
    }
    files.push({ path: 'config.json', content: `${JSON.stringify(next, null, 2)}\n` });
    const called = change.name ?? change.agent;
    if (!NAME.test(called))
      refuse('An independent agent is named with lowercase letters, digits and hyphens.');
    return {
      ...(change.repository ? { repository: change.repository } : {}),
      dir: homeAgentDir(called, backend!.id),
      files,
      message: `Make ${change.agent} of ${pack} independent`,
      create: true,
      taken: `The git home already holds a different agent called ${called} for ${backend!.label}. Give this one another name.`,
    };
  }

  /**
   * An agent this pack takes from git somewhere else (a reviewed agent, pinned so nobody changes it under the pack), as a
   * directory of the git home: its directory at the commit the pack pins, whole. The copy is the organisation's own and
   * can be changed; the original is not touched. One already in the git home is changed there and is not copied.
   */
  private async copiedAgent(
    pack: string,
    change: { agent: string; name?: string | undefined; repository?: string | undefined },
    source: string | undefined,
  ): Promise<Parameters<GitHome['write']>[0]> {
    const refuse = (message: string): never => {
      throw new StudioError('invalid', message, [{ field: 'agent', message }]);
    };
    const s = source ? parseGitSource(source) : { error: 'no source' };
    if ('error' in s) return refuse(`${change.agent} names no git directory that can be read`);
    if (this.o.home?.repositoryOf(s.url))
      refuse(
        `${change.agent} is already independent, in this organisation's git home. Change it there; every pack that uses it can then take the change.`,
      );
    let dir: string;
    try {
      dir = (await this.o.sources.peek(s)).dir;
    } catch (e) {
      return refuse(
        `${change.agent} could not be read from ${redactUrls(s.url)}, so no copy was made: ${(e as Error).message}`,
      );
    }
    const config = JSON.parse(
      await readFile(join(dir, 'config.json'), 'utf8').catch(() => 'null'),
    ) as unknown;
    if (!isObj(config)) return refuse(`${change.agent} has no config.json in its directory`);
    const backend = backendOf(config, this.backendInfos());
    if (!backend)
      return refuse(
        `${change.agent} has no backend this instance knows, so it cannot be kept on its own.`,
      );
    const files: { path: string; content: Buffer | string }[] = [];
    for (const f of await this.filesOf(dir))
      files.push({ path: f.path, content: await readFile(join(dir, f.path)) });
    // The pack loader leaves the pack file out of what it lists; an agent directory has none, but one is kept if found.
    if (!files.some((f) => f.path === 'config.json'))
      files.push({ path: 'config.json', content: await readFile(join(dir, 'config.json')) });
    const called = change.name ?? change.agent;
    if (!NAME.test(called))
      refuse('An independent agent is named with lowercase letters, digits and hyphens.');
    return {
      ...(change.repository ? { repository: change.repository } : {}),
      dir: homeAgentDir(called, backend.id),
      files,
      message: `Copy ${change.agent} of ${pack} into the git home, from ${redactUrls(s.url)}@${s.ref.slice(0, 12)}`,
      create: true,
      taken: `The git home already holds a different agent called ${called} for ${backend.label}. Give this copy another name.`,
    };
  }

  /**
   * An agent this pack takes from git, as it would be written inside the pack: its config at the commit the pack pins,
   * and the files of its directory beside the pack under `agents/<id>/`, with the config's paths pointing there.
   */
  private async broughtBack(
    state: Applied,
    agent: string,
  ): Promise<{ config: Obj; files: FileWrite[] } | undefined> {
    const refuse = (message: string): never => {
      throw new StudioError('invalid', message, [{ field: 'agent', message }]);
    };
    const entry = agentsOf(safeParse(state.text))[agent];
    if (!entry || entry['git'] === undefined || entry['external']) return undefined;
    const source = gitSourceText(entry['git']);
    const s = source ? parseGitSource(source) : undefined;
    if (!s || 'error' in s) return undefined;
    let dir: string;
    try {
      dir = (await this.o.sources.peek(s)).dir;
    } catch (e) {
      return refuse(
        `${agent} could not be read from ${redactUrls(s.url)}, so it was not brought into this pack: ${(e as Error).message}`,
      );
    }
    const config = JSON.parse(
      await readFile(join(dir, 'config.json'), 'utf8').catch(() => 'null'),
    ) as unknown;
    if (!isObj(config)) return refuse(`${agent} has no config.json in its directory`);
    const prefix = `agents/${agent}`;
    const moved = (raw: string): string => {
      const clean = raw.replace(/\\/g, '/').replace(/^\.\//, '');
      if (/^([a-zA-Z]:)?\//.test(clean) || clean.split('/').includes('..'))
        refuse(
          `${agent} reads ${raw}, which is outside its directory, so it cannot be brought into the pack.`,
        );
      return `./${prefix}/${clean}`;
    };
    const next = mapAgentFiles(structuredClone(config), moved);
    const files: FileWrite[] = [];
    for (const f of await this.filesOf(dir)) {
      if (f.path === 'config.json') continue;
      files.push({
        path: `${prefix}/${f.path}`,
        content: (await readFile(join(dir, f.path))).toString('base64'),
        encoding: 'base64',
      });
    }
    return { config: next, files };
  }

  /** Stops keeping a pack in the git home, when its directory there was removed. Its draft and versions stay. */
  async forgetHome(name: string, repository: string): Promise<void> {
    await this.alone(name, async () => {
      const meta = await this.meta(name);
      if (meta?.home?.repository !== repository) return;
      await updateDocument(this.note(name), (had) => {
        if (!had?.home) return undefined;
        const rest = { ...had };
        delete rest.home;
        return rest;
      });
    });
  }

  /** The packs made here that are kept in a repository of the git home, by name. */
  async keptIn(repository: string): Promise<string[]> {
    const out: string[] = [];
    for (const p of await this.list().catch(() => []))
      if ((await this.meta(p.name))?.home?.repository === repository) out.push(p.name);
    return out;
  }

  /** Every file of a pack directory, for keeping the pack in the git home. */
  private async packFiles(dir: string): Promise<{ path: string; content: Buffer }[]> {
    const out: { path: string; content: Buffer }[] = [
      { path: PACK_FILE, content: await readFile(join(dir, PACK_FILE)) },
    ];
    for (const f of await this.filesOf(dir))
      if (await staysInside(dir, f.path))
        out.push({ path: f.path, content: await readFile(join(dir, f.path)) });
    return out;
  }

  /** Puts the draft back to how it was at an earlier save, as a new save: what came after is undone and stays on record. */
  async undo(name: string, to: string, who: Who): Promise<StudioChangeResult> {
    return this.alone(name, async () => {
      const repo = await this.repo(name);
      const draft = await this.draft(repo);
      if (!(await draft.isClean())) await draft.discardPending();
      const before = await repo.resolve(DRAFT_REF);
      const log = await draft.log({ limit: 500 });
      const target = log.find((c) => c.sha === to || c.sha.startsWith(to));
      if (!target || to.length < 7)
        throw new StudioError('not_found', 'There is no such save of this draft to go back to');
      const message = `Go back to "${target.subject}"`;
      const saved = await draft.restore(target.sha, who.person, { message });
      const head = saved?.sha ?? before;
      const at = this.now().toISOString();
      await this.kept.keep(this.own(name));
      if (saved)
        await this.record('studio.draft.saved', who, name, {
          save: saved.sha,
          message,
          undo: target.sha,
        });
      return {
        document: (
          await this.documentOf(name, draft.dir, { kind: 'draft', head, savedAt: at }, true)
        ).document,
        ...(saved ? { saved: { id: saved.sha, at, message } } : {}),
        diff: await this.diffOf(repo, name, before, head),
        exact: true,
      };
    });
  }

  /** Throws the work in progress away: the draft is what is published again. */
  async discard(name: string, who: Who): Promise<StudioPack> {
    return this.alone(name, async () => {
      const repo = await this.repo(name);
      if (!(await repo.production()).revision)
        throw new StudioError(
          'conflict',
          'Nothing of this pack is published yet, so there is nothing to go back to. Delete the pack instead.',
        );
      if (await repo.draft(DRAFT)) await repo.discardDraft(DRAFT, who.person);
      await repo.createDraft(DRAFT, who.person);
      await this.kept.keep(this.own(name));
      await this.record('studio.draft.discarded', who, name);
      return this.summary(name);
    });
  }

  // ---- what changed -------------------------------------------------------------------------------------------------

  private async diffOf(
    repo: Repo,
    name: string,
    from: string,
    to: string,
    o: { permissions?: boolean } = {},
  ): Promise<StudioDiff> {
    const files = from === to ? [] : await repo.changes(from, to);
    const patch = from === to ? { text: '', truncated: false } : await repo.patch(from, to);
    const a = safeParse((await repo.read(from, PACK_FILE)) ?? '');
    const b = safeParse((await repo.read(to, PACK_FILE)) ?? '');
    const entries = diffPacks(a, b, this.backendInfos());
    // A file an agent reads its instructions from is told as that agent's instructions; any other file by its path.
    const outline = outlineOf(b, this.backendInfos());
    for (const f of files) {
      if (f.path === PACK_FILE) continue;
      const owner = outline.agents.find(
        (x) => x.playbook && x.playbook.replace(/^\.\//, '') === f.path,
      );
      if (owner) {
        entries.push({
          kind: 'instructions',
          agent: owner.id,
          text: `The instructions of ${owner.id} changed`,
          path: f.path,
          before: (await repo.read(from, f.path)) ?? '',
          after: (await repo.read(to, f.path)) ?? '',
        });
      } else
        entries.push({
          kind: 'file',
          text: `${f.path} was ${f.status === 'added' ? 'added' : f.status === 'deleted' ? 'removed' : 'changed'}`,
          path: f.path,
        });
    }
    let newPermissions: PermissionRequest[] = [];
    if (o.permissions && files.length > 0)
      newPermissions = await this.o.packs
        .authoredNeeds({ name, src: { url: this.address(name), ref: to } })
        .catch(() => []);
    return {
      from,
      to,
      same: files.length === 0,
      entries,
      files,
      newPermissions,
      patch: patch.text,
      patchTruncated: patch.truncated,
    };
  }

  /** What differs between two states: by default what is published against the draft. */
  async diff(name: string, from?: string | number, to?: string | number): Promise<StudioDiff> {
    const repo = await this.repo(name);
    return this.diffOf(
      repo,
      name,
      await this.refOf(repo, from ?? 'published'),
      await this.refOf(repo, to ?? 'draft'),
      { permissions: true },
    );
  }

  async history(name: string): Promise<StudioHistory> {
    const repo = await this.repo(name);
    await this.draft(repo);
    const production = await repo.production();
    const installed = this.o.packs.installed(`pack_${name}`);
    const inUseSha = installed?.authored === name ? installed.current.sha : undefined;
    const versions: StudioVersion[] = [];
    for (const r of (await repo.revisions()).reverse().slice(0, 100))
      versions.push(await this.versionOf(repo, r, production.sha, inUseSha));
    const head = await repo.resolve(DRAFT_REF);
    const differs =
      head !== production.sha && (await repo.changes(production.sha, head)).length > 0;
    const commits: Commit[] =
      differs || !production.revision ? await repo.log(`main..${DRAFT_REF}`, { limit: 200 }) : [];
    return {
      versions,
      saves: commits
        // Joining production into the draft is bookkeeping, not something a person did to the pack.
        .filter((c) => c.parents.length < 2)
        .map((c) => ({
          id: c.sha,
          message: c.subject,
          by: this.author(c),
          at: new Date(c.at).toISOString(),
        })),
    };
  }

  // ---- publishing ---------------------------------------------------------------------------------------------------

  async publishPreview(name: string, may: May): Promise<StudioPublishPreview> {
    const repo = await this.repo(name);
    const draft = await this.draft(repo);
    const head = await repo.resolve(DRAFT_REF);
    const production = await repo.production();
    const { document } = await this.documentOf(name, draft.dir, { kind: 'draft', head }, true);
    const diff = await this.diffOf(repo, name, production.sha, head, { permissions: true });
    const errors = document.issues.filter((i) => i.severity === 'error');
    const current =
      isObj(document.manifest) && typeof document.manifest['version'] === 'string'
        ? document.manifest['version']
        : '0.1.0';
    const blockedBy = errors.length
      ? `${errors.length === 1 ? 'One thing is' : `${errors.length} things are`} wrong with the pack. Fix ${errors.length === 1 ? 'it' : 'them'} first.`
      : diff.same && production.revision
        ? `Nothing has changed since version ${production.revision.n}.`
        : !may.publish
          ? 'You can edit this pack, but publishing it takes a person who may publish.'
          : undefined;
    return {
      diff,
      issues: document.issues,
      ready: blockedBy === undefined,
      ...(blockedBy ? { blockedBy } : {}),
      currentVersion: current,
      nextVersion: current,
      permissions: diff.newPermissions,
      mayAllow: may.allow,
      mayPublish: may.publish,
    };
  }

  private async useRevision(
    name: string,
    revision: Revision,
    granted: readonly string[],
    who: Who,
    may: May,
  ): Promise<Pick<StudioPublishResult, 'inUse' | 'needs'>> {
    const used = await this.o.packs.useAuthored(
      { name, src: { url: this.address(name), ref: revision.name }, granted, mayAllow: may.allow },
      who.actor,
    );
    if (used.needs.length > 0)
      return { inUse: false, needs: { permissions: used.needs, mayAllow: may.allow } };
    return { inUse: true };
  }

  private async published(
    repo: Repo,
    name: string,
    revision: Revision,
    use: Pick<StudioPublishResult, 'inUse' | 'needs'>,
  ): Promise<StudioPublishResult> {
    const pack = await this.summary(name);
    const installed = this.o.packs.installed(`pack_${name}`);
    return {
      pack,
      version: await this.versionOf(
        repo,
        revision,
        (await repo.production()).sha,
        installed?.authored === name ? installed.current.sha : undefined,
      ),
      ...use,
    };
  }

  /**
   * Publishes the draft as a new version: an immutable revision that production moves forward to. Unless told not to, the
   * version is then put into use on this instance, which asks for consent exactly as an install does.
   */
  async publish(
    name: string,
    req: PublishStudioPack,
    who: Who,
    may: May,
  ): Promise<StudioPublishResult> {
    return this.alone(name, async () => {
      const repo = await this.repo(name);
      const draft = await this.draft(repo);
      if (!(await draft.isClean())) await draft.discardPending();
      const { document } = await this.documentOf(
        name,
        draft.dir,
        { kind: 'draft', head: await repo.resolve(DRAFT_REF) },
        true,
      );
      const errors = document.issues.filter((i) => i.severity === 'error');
      if (errors.length)
        throw new StudioError(
          'invalid',
          `This pack has ${errors.length === 1 ? 'a problem' : `${errors.length} problems`} and cannot be published yet`,
          errors.map((i) => ({ field: i.path, message: i.message })),
        );
      const production = await repo.production();
      const current =
        isObj(document.manifest) && typeof document.manifest['version'] === 'string'
          ? document.manifest['version']
          : '0.1.0';
      const next = req.version ? nextVersion(current, req.version) : current;
      if (next !== current) {
        const file = join(draft.dir, PACK_FILE);
        const edited = applyTextEdits(await readFile(file, 'utf8'), [
          { op: 'set', path: ['version'], value: next },
        ]);
        await writeFile(file, edited.text);
        await draft.save(who.person, { message: `Set the version to ${next}` });
      }
      const head = await repo.resolve(DRAFT_REF);
      if (production.revision && (await repo.changes(production.sha, head)).length === 0)
        throw new StudioError(
          'conflict',
          `Nothing has changed since version ${production.revision.n}, so there is nothing to publish`,
        );
      try {
        // After going back, production holds a commit the draft does not come from: join it, keeping the draft's files.
        await draft.supersede(who.person);
        const { revision } = await repo.createRevision(DRAFT_REF, who.person, {
          message: req.note,
        });
        await repo.promote(revision.n, who.person);
        // What is in use must never name a version that only this server has.
        await this.kept.keep(this.own(name));
        await this.record('studio.version.published', who, name, {
          version: revision.n,
          sha: revision.sha,
          note: req.note,
        });
        const use =
          req.use === false
            ? { inUse: false }
            : await this.useRevision(name, revision, req.consent?.granted ?? [], who, may);
        const kept = await this.keepVersion(name, revision, who);
        return { ...(await this.published(repo, name, revision, use)), ...kept };
      } catch (e) {
        throw this.problem(e);
      }
    });
  }

  /**
   * Keeps a published version in the git home, for a pack that is kept there: its directory then holds that version, in a
   * commit by the person who published, and the push follows. The version is published whatever happens here, so a
   * problem is said and not thrown.
   */
  private async keepVersion(
    name: string,
    revision: Revision,
    who: Who,
  ): Promise<Pick<StudioPublishResult, 'home' | 'homeProblem'>> {
    const repository = (await this.meta(name))?.home?.repository;
    if (!repository || !this.o.home) return {};
    try {
      const dir = await this.o.sources.at({ url: this.address(name), path: '' }, revision.sha);
      const made = await this.o.home.write(
        {
          repository,
          dir: homePackDir(name),
          files: await this.packFiles(dir),
          message: `Publish ${name} version ${revision.n}`,
        },
        who,
      );
      return { home: (await this.pushed([made], who))[0]! };
    } catch (e) {
      return {
        homeProblem: `Version ${revision.n} is published, but it could not be kept in the git home: ${(e as Error).message}`,
      };
    }
  }

  /** Puts a published version into use on this instance: what a run started from now on gets. */
  async use(
    name: string,
    version: number,
    granted: readonly string[],
    who: Who,
    may: May,
  ): Promise<StudioPublishResult> {
    return this.alone(name, async () => {
      const repo = await this.repo(name);
      const revision = await repo.revision(version).catch(() => {
        throw new StudioError('not_found', `There is no version ${version} of ${name}`);
      });
      const use = await this.useRevision(name, revision, granted, who, may);
      if (use.inUse) await this.record('studio.version.used', who, name, { version });
      return this.published(repo, name, revision, use);
    });
  }

  /**
   * Goes back to an earlier version by publishing its content again as a new version. Nothing is rewritten: the version
   * that turned out badly stays in the history, and the work in progress is left as it is.
   */
  async rollback(
    name: string,
    to: number,
    note: string | undefined,
    who: Who,
    may: May,
  ): Promise<StudioPublishResult> {
    return this.alone(name, async () => {
      const repo = await this.repo(name);
      try {
        const done = await repo.rollback(to, who.person, note ? { message: note } : {});
        await this.kept.keep(this.own(name));
        await this.record('studio.version.rolled_back', who, name, {
          to,
          version: done.revision.n,
          sha: done.sha,
        });
        const use = await this.useRevision(name, done.revision, [], who, may);
        return await this.published(repo, name, done.revision, use);
      } catch (e) {
        if (e instanceof GitError && e.code === 'not_found')
          throw new StudioError('not_found', `There is no version ${to} of ${name}`);
        if (e instanceof GitError && e.code === 'invalid')
          throw new StudioError(
            'conflict',
            `What is published is already the same as version ${to}`,
          );
        throw this.problem(e);
      }
    });
  }

  // ---- will it work here, and trying it -----------------------------------------------------------------------------

  /** What is missing to run this pack here; with `start`, each agent the lead can reach is also started once. */
  async check(
    name: string,
    o: { start?: boolean; version?: number } = {},
  ): Promise<StudioCheckResult> {
    const repo = await this.repo(name);
    const dir =
      o.version === undefined
        ? (await this.draft(repo)).dir
        : await this.o.sources.at(
            { url: this.address(name), path: '' },
            (await repo.revision(o.version)).sha,
          );
    const { document, load } = await this.documentOf(name, dir, { kind: 'draft', head: '' }, false);
    const items: StudioCheckItem[] = [];
    const errors = document.issues.filter((i) => i.severity === 'error');
    items.push(
      errors.length
        ? {
            kind: 'pack',
            subject: name,
            status: 'failed',
            message: `${errors.length === 1 ? 'One thing is' : `${errors.length} things are`} wrong with the pack itself: ${errors[0]!.message}`,
            fix: 'Fix what is listed under problems, then check again.',
          }
        : { kind: 'pack', subject: name, status: 'ok', message: 'The pack is well formed' },
    );
    const reachable = document.outline.agents.filter((a) => a.depth >= 0 && a.kind !== 'external');
    const backends = new Map<string, string[]>();
    for (const a of reachable)
      if (a.backend) backends.set(a.backend.id, [...(backends.get(a.backend.id) ?? []), a.id]);
    const here = (await this.o.machine?.())?.machines.find((m) => m.kind === 'server');
    for (const [id, users] of backends) {
      const d = this.o.backends.get(id)!;
      if (!this.allowed(id)) {
        items.push({
          kind: 'backend',
          subject: d.label,
          status: 'failed',
          message: `${d.label} is not allowed on this instance, and ${users.join(', ')} ${users.length === 1 ? 'runs' : 'run'} on it`,
          fix: 'Run them on a backend this instance allows, or ask an administrator to allow this one.',
        });
        continue;
      }
      // What the machine Krama runs on says; nothing here starts an agent. An agent Krama installs by itself is no lack.
      const health = here?.agents.find((a) => a.backend === id);
      const broken = health?.state === 'problem' ? health : undefined;
      const lacking = broken?.checks?.find((c) => c.state === 'problem' && c.id !== 'sign-in');
      items.push(
        broken
          ? {
              kind: 'backend',
              subject: d.label,
              status: 'missing',
              message: `${d.label} is not set up on the machine Krama runs on: ${broken.summary}`,
              ...(lacking?.fix ? { fix: lacking.fix } : {}),
            }
          : {
              kind: 'backend',
              subject: d.label,
              status: 'ok',
              message:
                health?.state === 'first_use'
                  ? `Krama installs ${d.label} the first time it is needed, for ${users.join(', ')}`
                  : `${d.label} is installed, for ${users.join(', ')}`,
            },
      );
      // A credential for the provider: one the pack binds, one in the environment, or the tool's own sign-in.
      const wanted = d.env.filter((e) => e.secret).map((e) => e.name);
      const bound = users.every((u) => {
        const secrets = load.agents[u]?.secrets ?? {};
        return wanted.some((w) => w in secrets || process.env[w]);
      });
      if (wanted.length && !bound)
        items.push({
          kind: 'credential',
          subject: d.label,
          status: 'skipped',
          message: `No key for ${d.label} is given to ${users.join(', ')}. It will work only where ${d.label} is already signed in on the machine that runs it.`,
          fix: `Add a credential for ${d.label}, or sign in to it on that machine.`,
        });
    }
    for (const a of reachable) {
      const listed = a.backend ? this.o.models?.(a.backend.id) : undefined;
      if (a.model && listed?.items.length && !lists(listed, a.model))
        items.push({
          kind: 'model',
          agent: a.id,
          subject: a.model,
          status: 'skipped',
          message: `${a.backend!.label} does not list ${a.model} for the account agents use on this server. It may still work; it was not tried.`,
        });
    }
    for (const a of document.outline.agents.filter((x) => x.depth >= 0))
      for (const s of a.secrets) {
        const ok = (await this.o.secrets.resolve(s.secret).catch(() => undefined)) !== undefined;
        items.push({
          kind: 'secret',
          agent: a.id,
          subject: s.secret,
          status: ok ? 'ok' : 'missing',
          message: ok
            ? `${a.id} is given the secret ${s.secret}`
            : `${a.id} needs the secret ${s.secret}, and this instance has none by that name`,
          ...(ok ? {} : { fix: `Add a secret called ${s.secret} under Credentials.` }),
        });
      }
    let started = false;
    if (o.start && this.o.start && errors.length === 0) {
      started = true;
      for (const a of reachable) {
        const resolved = load.agents[a.id];
        if (!resolved?.config || !a.backend) {
          items.push({
            kind: 'start',
            agent: a.id,
            subject: a.id,
            status: 'skipped',
            message: `${a.id} could not be read, so it was not started`,
          });
          continue;
        }
        try {
          await this.o.start({
            id: a.id,
            backend: a.backend.id,
            ...agentConfigFiles(resolved)!,
          });
          items.push({
            kind: 'start',
            agent: a.id,
            subject: a.id,
            status: 'ok',
            message: `${a.id} starts and answers`,
          });
        } catch (e) {
          items.push({
            kind: 'start',
            agent: a.id,
            subject: a.id,
            status: 'failed',
            message: `${a.id} did not start: ${(e as Error).message.split('\n')[0]}`,
          });
        }
      }
    }
    return {
      ready: items.every((i) => i.status === 'ok' || i.status === 'skipped'),
      started,
      items,
    };
  }

  /**
   * Makes a state of the pack ready to be run once, without putting it into use: the run that tries it reads it by its
   * commit, and every other run keeps getting what is in use. New permissions are asked for as an install asks.
   */
  async prepareTrial(
    name: string,
    o: { version?: number; granted: readonly string[] },
    who: Who,
    may: May,
  ): Promise<{ packId: string; sha: string; needs: PermissionRequest[]; of: string }> {
    return this.alone(name, async () => {
      const repo = await this.repo(name);
      let ref: string;
      let dir: string;
      if (o.version === undefined) {
        const draft = await this.draft(repo);
        if (!(await draft.isClean())) await draft.discardPending();
        ref = await repo.resolve(DRAFT_REF);
        dir = draft.dir;
      } else {
        ref = (await repo.revision(o.version)).sha;
        dir = await this.o.sources.at({ url: this.address(name), path: '' }, ref);
      }
      const { document } = await this.documentOf(name, dir, { kind: 'draft', head: ref }, false);
      const errors = document.issues.filter((i) => i.severity === 'error');
      if (errors.length)
        throw new StudioError(
          'invalid',
          `This pack has ${errors.length === 1 ? 'a problem' : `${errors.length} problems`} and cannot be tried yet`,
          errors.map((i) => ({ field: i.path, message: i.message })),
        );
      try {
        if (this.kept.durable) {
          // A run that tries a save reads it for as long as it lasts, also after the draft is thrown away: a branch keeps it.
          await repo.runner.run(['branch', '-f', `trial/${ref.slice(0, 12)}`, ref], {
            cwd: repo.dir,
          });
          await this.kept.keep(this.own(name));
        }
        const used = await this.o.packs.useAuthored(
          {
            name,
            src: { url: this.address(name), ref },
            granted: o.granted,
            mayAllow: may.allow,
            trial: true,
          },
          who.actor,
        );
        if (used.needs.length === 0)
          await this.record('studio.draft.tried', who, name, { sha: used.sha });
        return {
          packId: used.packId,
          sha: used.sha,
          needs: used.needs,
          of: o.version === undefined ? ref : `version ${o.version}`,
        };
      } catch (e) {
        throw this.problem(e);
      }
    });
  }

  /** The state a commit of this pack is, for telling a person what a trial run tried. */
  async describe(name: string, sha: string): Promise<{ label: string; current: boolean }> {
    const repo = await this.repo(name);
    const revision = (await repo.revisions()).find((r) => r.sha === sha);
    const head = await repo.resolve(DRAFT_REF).catch(() => '');
    return {
      label: revision
        ? `Version ${revision.n}`
        : sha === head
          ? 'The draft as it is now'
          : 'An earlier save of the draft',
      current: sha === head || (!!revision && revision.sha === (await repo.production()).sha),
    };
  }

  // ---- sharing ------------------------------------------------------------------------------------------------------

  /** The official source, or the release's upstream: read here, never written. */
  private writesNever(url: string): boolean {
    return isReadOnlySource(url, undefined) || (this.o.readOnly?.(url) ?? false);
  }

  async setRemote(name: string, url: string, who: Who): Promise<StudioPack> {
    const repo = await this.repo(name);
    // Network addresses only: a path on this machine could be another organisation's repository.
    if (!/^(https:\/\/|http:\/\/|ssh:\/\/|git@)[^\s-]/.test(url.trim()))
      throw new StudioError('invalid', 'That is not the address of a git repository', [
        { field: 'url', message: 'Use an https or ssh address of a repository you can write to' },
      ]);
    if (this.writesNever(url.trim()))
      throw new StudioError('invalid', readOnlyReason(url.trim()), [
        { field: 'url', message: 'The official source is read-only here' },
      ]);
    // Where it lasts it is a note in the database, which is no place for a credential.
    if (this.o.notes && /^https?:\/\/[^/]*@/i.test(url.trim()))
      throw new StudioError(
        'invalid',
        'That address holds a user name or a token. Take it out of the address; the machine Krama runs on signs in with its own git credentials.',
        [{ field: 'url', message: 'Use the address without a user name or a token' }],
      );
    await this.alone(name, async () => {
      if (this.o.notes)
        await updateDocument(this.note(name), (had) => ({
          createdAt: this.now().toISOString(),
          createdBy: who.actor.id,
          ...had,
          remote: url.trim(),
        }));
      else await repo.setRemote(url.trim());
    });
    await this.record('studio.remote.set', who, name, { remote: redactUrls(url.trim()) });
    return this.summary(name);
  }

  /** Sends what is published, and its versions, to the remote. Nothing is forced; what the remote refuses is reported. */
  async push(
    name: string,
    who: Who,
  ): Promise<{
    remote: string;
    pushed: string[];
    upToDate: string[];
    rejected: { ref: string; reason: string }[];
  }> {
    const repo = await this.repo(name);
    const remote = await this.remoteOf(repo, name);
    if (!remote)
      throw new StudioError('conflict', 'This pack has no remote yet. Say where to push it first.');
    // A remote saved before the official source was what it is now is still never pushed to.
    if (this.writesNever(remote)) throw new StudioError('forbidden', readOnlyReason(remote));
    if (!(await repo.production()).revision)
      throw new StudioError(
        'conflict',
        'Nothing of this pack is published yet, so there is nothing to push',
      );
    try {
      const r = await this.alone(name, async () => {
        if (this.o.notes) await repo.setRemote(remote);
        return repo.push(who.person, { drafts: 'none' });
      });
      await this.record('studio.remote.pushed', who, name, {
        remote: remote,
        pushed: r.pushed,
        rejected: r.rejected,
      });
      return { remote: remote, ...r };
    } catch (e) {
      if (e instanceof GitError)
        throw new StudioError(
          e.code === 'auth_failed' ? 'forbidden' : 'conflict',
          `The remote did not accept the push: ${e.message.replace(/^git push failed:\s*/, '')}`,
        );
      throw e;
    }
  }

  /** The pack as files, in one archive: the draft, or a published version. */
  async archive(name: string, at?: string | number): Promise<Buffer> {
    const repo = await this.repo(name);
    return repo.archive(await this.refOf(repo, at), { prefix: name });
  }

  // ---- what there is to choose from ---------------------------------------------------------------------------------

  async options(may: May): Promise<StudioChoices> {
    const studio = new Set((await this.names()).map((name) => `pack_${name}`));
    const packs = await this.o.packs.list();
    return {
      backends: this.backendInfos().map((b) => ({
        id: b.id,
        label: b.label,
        models: modelNames(b.models, this.o.models?.(b.id)),
        canLead: b.capabilities.canOrchestrate,
        allowed: this.allowed(b.id),
      })),
      pool: this.o.pool
        .list()
        .filter((d) => d.source.type === 'git' && d.source.url)
        .map((d) => ({
          id: d.id,
          name: d.name,
          description: d.description,
          source: `${d.source.url}${d.source.ref ? `@${d.source.ref}` : ''}${d.source.path ? `#${d.source.path}` : ''}`,
        })),
      secrets: (await this.o.secretNames?.().catch(() => [])) ?? [],
      packs: packs.map((p) => ({
        packId: p.id,
        name: p.name,
        description: p.description,
        studio: studio.has(p.id),
      })),
      may: { edit: may.edit, publish: may.publish, allow: may.allow },
    };
  }
}

/** A pack of the catalogue as a pack file would hold it, for one that has no file. */
function manifestOfPack(pack: Pack): Record<string, unknown> {
  return {
    name: pack.name,
    version: pack.version,
    description: pack.description,
    ...(pack.orchestrator ? { orchestrator: pack.orchestrator } : {}),
    ...(pack.agents ? { agents: pack.agents } : {}),
    ...(Object.keys(pack.inputsSchema ?? {}).length ? { inputsSchema: pack.inputsSchema } : {}),
  };
}

function nextVersion(current: string, how: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(current);
  if (how !== 'patch' && how !== 'minor' && how !== 'major') {
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(how))
      throw new StudioError('invalid', 'A version looks like 1.2.0', [
        { field: 'version', message: 'Use three numbers, like 1.2.0' },
      ]);
    return how;
  }
  if (!m) return '0.1.0';
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return how === 'major'
    ? `${maj + 1}.0.0`
    : how === 'minor'
      ? `${maj}.${min + 1}.0`
      : `${maj}.${min}.${pat + 1}`;
}

/** A git source as a pack writes it, a string or `{ url, ref, path }`, as `repo@ref#dir`. */
function gitSourceText(git: unknown): string | undefined {
  if (typeof git === 'string') return git.trim() || undefined;
  if (!isObj(git) || typeof git['url'] !== 'string') return undefined;
  return `${git['url']}${git['ref'] ? `@${String(git['ref'])}` : ''}${git['path'] ? `#${String(git['path'])}` : ''}`;
}
