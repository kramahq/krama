import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { remoteAllowed, type LockEntry, type SourceRef, type Sources } from '@kramahq/git';
import {
  diffLoads,
  engineCompatible,
  isNameOnly,
  loadPackDir,
  permissionName,
  permissionSurface,
  secretRefs,
  toPack,
  type PackDiff,
  type PackLoad,
  type PackLoadEnv,
  agentConfigFiles,
  type AgentConfigFiles,
} from '@kramahq/pack';
import type { ActorRef, Pack, PackPreview, PermissionRequest } from '@kramahq/contract';
import {
  LiveDocument,
  externalHostProblem,
  retryOnConflict,
  type BackendCatalog,
  type JsonDocument,
  type PackRepository,
  type SecretResolver,
} from '@kramahq/engine';

import { LocalPreviews, fileDocument, oneAtATime, type PreviewStore } from '../documents.js';
import { InstallError as PackError, consentFor, sourcePermission } from '../catalog-install.js';
import { discoverPacks, isOfficialUrl, type OfficialSource } from '../official-source.js';
export { InstallError as PackError } from '../catalog-install.js';

export interface PackSource {
  url: string;
  ref?: string | undefined;
  path?: string | undefined;
}

/** One installed version of a pack, with every pin it used, so putting it back puts its agents back too. */
export interface PackVersion {
  /** Where this version came from (a ref and a path), kept so that putting it back puts the source back. */
  source: { url: string; ref: string; path: string };
  sha: string;
  version: string;
  digest: string;
  at: string;
  by: string;
  action: 'install' | 'update' | 'rollback';
  consent?: { granted: string[]; declined: string[] };
  locks: LockEntry[];
}

interface Entry {
  id: string;
  name: string;
  source: { url: string; ref: string; path: string };
  status: 'installed' | 'disabled';
  trust: Pack['trust'];
  current: PackVersion;
  history: PackVersion[];
  /** Made on this instance (the Studio): the name of its repository there. Absent for a pack installed from elsewhere. */
  authored?: string;
}

/** What using a version of a pack made here came to: it is in use, or it waits for someone to allow what is new. */
export interface AuthoredUse {
  packId: string;
  sha: string;
  /** New permissions nobody has allowed yet. When there are any, nothing was changed. */
  needs: PermissionRequest[];
  pack?: Pack;
}

/** Versions of a pack made here that are being tried. */
interface Trial {
  entry: Entry;
  versions: PackVersion[];
}

/** What the registry holds. */
export interface PackRegistry {
  version: 1;
  packs?: Entry[];
  trials?: Trial[];
}

/** The registry while it is being changed: a copy, which becomes what is installed once it is saved. */
interface Changing {
  /** The version of the registry the copy was made from. */
  from: string;
  entries: Map<string, Entry>;
  trials: Map<string, Trial>;
}

export interface HeldPackPreview {
  src: { url: string; ref: string; path: string };
  sha: string;
  digest: string;
  packId: string;
  /** The installed pack this preview would replace, if it is an update. */
  updates?: string;
  compatible: boolean;
  /** Everything the person is asked to allow: what the pack asks for, and the source when it is not trusted. */
  permissions: PermissionRequest[];
  /** What stopped the pack loading, so installing the preview says why instead of that it is "gone". */
  errors?: PackPreview['issues'];
  expiresAt: number;
}

export interface PackManagerOptions {
  /** Where the registry lives. */
  dir: string;
  /** The registry, when it is not `registry.json` in `dir`: a document that other servers change too. */
  registry?: JsonDocument<PackRegistry>;
  /** Where previews wait to be installed. Default: in this server's memory. */
  previews?: PreviewStore<HeldPackPreview>;
  /**
   * Runs a change as the only one to what this organisation installed, packs and agents alike: both move the pins they
   * share. Default: one change of this manager at a time.
   */
  exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Told of an installed pack that could not be read, when it is asked for (its repository is gone, say). */
  onUnreadable?: (packId: string, e: unknown) => void;
  sources: Sources;
  backends: BackendCatalog;
  secrets: SecretResolver;
  /** The provider-config check the pack loader runs (the agents package's `validateOptions`). */
  checkProviderConfig?: PackLoadEnv['checkProviderConfig'];
  allowedBackends?: readonly string[] | undefined;
  /** The hosts external agents may be at. Absent: the operator set no list. */
  externalHosts?: readonly string[] | undefined;
  /** Remotes whose packs are `trusted`; anything else installs as `untrusted`. */
  trusted?: readonly string[] | undefined;
  /** The Krama version, for each pack's `engine` range. */
  engineVersion: string;
  /** Packs that ship with this build and are not installed from anywhere. */
  builtin?: readonly Pack[];
  /**
   * The official source (docs/official-source-design.md): its packs at the pinned commit are in the catalogue as
   * `available`, to be installed through the ordinary preview and consent. Absent: none are listed and nothing is fetched.
   */
  official?: OfficialSource;
  /** Told when the official source could not be read (offline, say). The catalogue then shows what is installed. */
  onOfficialError?: (e: unknown) => void;
  /** Told what happened, by whom, for the audit record. */
  audit?: (
    kind: string,
    actor: ActorRef,
    subject: { type: string; id: string },
    detail: Record<string, unknown>,
  ) => Promise<void>;
  /**
   * How many runs that have not ended use this pack. An uninstall is refused while there are any, because a run reads the
   * pack version it started with for as long as it lasts.
   */
  activeRuns?: (packId: string) => Promise<number>;
  now?: () => Date;
  previewTtlMs?: number;
}

const REGISTRY = 'registry.json';
/** How long a list waits for the official source to be read the first time before answering without it. */
const OFFICIAL_WAIT_MS = 20_000;
/** How long after the official source could not be read it is tried again. */
const OFFICIAL_RETRY_MS = 60_000;
/** How often it is said again that an installed pack cannot be read. */
const UNREADABLE_EVERY_MS = 10 * 60_000;

/** What each agent of a pack is started from, by agent id. */
const agentConfigs = (load: PackLoad): Record<string, AgentConfigFiles> =>
  Object.fromEntries(
    Object.values(load.agents).flatMap((r) => {
      const files = agentConfigFiles(r);
      return files ? [[r.id, files]] : [];
    }),
  );

const normSrc = (s: PackSource) => ({
  url: s.url,
  ref: s.ref?.trim() || 'HEAD',
  path: (s.path ?? '').replace(/^\/+|\/+$/g, ''),
});
const asRef = (s: { url: string; ref: string; path: string }): SourceRef => s;

/**
 * The packs on this machine: the ones that ship with Krama and the ones installed from git. An install is a pinned commit
 * of the pack and of every agent it pulls in (ADR-0015), kept with the version it came from so an update can show what it
 * would change and a rollback can put every pin back. Nothing installs without a preview of exactly that digest.
 */
export class PackManager implements PackRepository {
  /** What is installed, as the registry says it. Replaced whole, never changed in place. */
  private entries: ReadonlyMap<string, Entry> = new Map();
  private live!: LiveDocument<PackRegistry>;
  private readonly previews: PreviewStore<HeldPackPreview>;
  /**
   * Versions of packs made here that are being tried and are not in use: a run of one reads it by its commit, and no
   * other run ever sees it. By pack id.
   */
  private trials: ReadonlyMap<string, Trial> = new Map();
  private readonly loaded = new Map<string, Pack>();
  /** Each loaded version's agent configs, by `pack@sha`, for the runtime (`agentFiles`). */
  private readonly files = new Map<string, Record<string, AgentConfigFiles>>();
  /** Packs read from a directory the operator named at start-up (`--pack`), by id; they ship with no commit. */
  private readonly local = new Map<string, { pack: Pack; dir: string }>();
  /** The official source's packs at its pin, read once for that commit; or when the last try failed. */
  private official?: { at: number; packs?: Pack[]; loading?: Promise<Pack[]> };
  private readonly now: () => Date;
  /** When an installed pack was last said to be unreadable. */
  private readonly told = new Map<string, number>();

  private constructor(private readonly o: PackManagerOptions) {
    this.now = o.now ?? (() => new Date());
    this.previews = o.previews ?? new LocalPreviews();
  }

  static async open(o: PackManagerOptions): Promise<PackManager> {
    const m = new PackManager(o);
    const registry =
      o.registry ?? fileDocument<PackRegistry>(join(o.dir, REGISTRY), { lenient: true });
    m.live = await LiveDocument.open(registry, (v) => {
      m.entries = new Map((v?.packs ?? []).map((e) => [e.id, e]));
      m.trials = new Map((v?.trials ?? []).map((t) => [t.entry.id, t]));
    });
    return m;
  }

  /** The version of the registry this manager answers from. */
  get version(): string {
    return this.live.version;
  }

  /** Takes in what another server installed since. Whether there was anything. */
  refresh(): Promise<boolean> {
    return this.live.refresh();
  }

  /**
   * Makes a change to what is installed, from what is installed now. When another server changed it all the same (this one
   * was thought gone while it hung), nothing was written and the change is made again from the start.
   */
  private change<T>(work: (c: Changing) => Promise<T>): Promise<T> {
    const alone = this.o.exclusive ?? ((w) => oneAtATime(`packs:${resolve(this.o.dir)}`, w));
    return alone(() =>
      retryOnConflict(async () => {
        await this.live.refresh();
        const from = this.live.version;
        const copy = structuredClone({ entries: this.entries, trials: this.trials });
        return work({ from, ...copy } as Changing);
      }),
    );
  }

  private async save(c: Changing): Promise<void> {
    await this.live.save(
      { version: 1, packs: [...c.entries.values()], trials: [...c.trials.values()] },
      c.from,
    );
  }

  /** Packs that are not installed from git: the ones built into this server and the ones named at start-up. */
  private bundled(): Pack[] {
    return [...(this.o.builtin ?? []), ...[...this.local.values()].map((l) => l.pack)];
  }

  /**
   * Reads a pack from a directory and makes it available, exactly as an installed one is read and checked (same loader,
   * same backend and policy checks). It is not copied or pinned: the directory is the pack, and a change to it shows after a
   * restart. Throws `PackError` with the loader's issues when the pack is not valid.
   */
  async addLocal(dir: string): Promise<Pack> {
    const root = resolve(dir);
    const load = await loadPackDir(root, this.loadEnv('locked'));
    if (!load.ok || !load.file) {
      const errors = load.issues.filter((i) => i.severity === 'error');
      throw new PackError(
        'invalid',
        `${root}: ${errors.map((i) => i.message).join('; ') || 'the pack did not load'}`,
        errors.map((i) => ({ severity: 'error' as const, message: i.message, path: i.path })),
      );
    }
    if (!engineCompatible(load.file.engine, this.o.engineVersion))
      throw new PackError(
        'engine_incompatible',
        `${root}: this pack needs Krama ${load.file.engine}; this is ${this.o.engineVersion}`,
      );
    const pack = toPack(load, {
      source: { url: pathToFileURL(root).href, ref: 'local', sha: load.digest ?? 'local' },
      trust: 'trusted', // the operator named this directory themselves
      status: 'installed',
      installedAt: this.now().toISOString(),
      permissions: await permissionSurface(load, this.o.backends),
      engineVersion: this.o.engineVersion,
    });
    if (this.entries.has(pack.id) || this.bundled().some((p) => p.id === pack.id))
      throw new PackError('conflict', `${root}: a pack called ${pack.id} is already available`);
    this.files.set(`${pack.id}@${pack.source.sha}`, agentConfigs(load));
    this.local.set(pack.id, { pack, dir: root });
    return pack;
  }

  /** Installed packs that no longer load (a missing checkout, a backend that is gone), for the start-up report. */
  async problems(): Promise<{ id: string; message: string }[]> {
    const out: { id: string; message: string }[] = [];
    for (const e of this.entries.values()) {
      try {
        const { load } = await this.loadInstalled(e);
        if (!load.ok)
          out.push({
            id: e.id,
            message:
              load.issues
                .filter((i) => i.severity === 'error')
                .map((i) => i.message)
                .join('; ') || 'the pack did not load',
          });
      } catch (err) {
        out.push({
          id: e.id,
          message: err instanceof Error ? err.message : 'the pack did not load',
        });
      }
    }
    return out;
  }

  // ---- the official source -------------------------------------------------------------------------------------------

  /**
   * The packs of the official source at its pinned commit, as the catalogue shows them before anyone installs one. Read
   * from the organisation's own mirror once for that commit (it never changes) and kept. Only each pack's own file and
   * inline configs are read: agents it takes from another repository are fetched by the preview, which is what consent
   * is given on.
   */
  private async officialPacks(): Promise<Pack[]> {
    const source = this.o.official;
    if (!source) return [];
    const now = this.now().getTime();
    const had = this.official;
    if (had?.packs) return had.packs;
    if (!had?.loading && had && now - had.at < OFFICIAL_RETRY_MS) return [];
    let loading = had?.loading;
    if (!loading) {
      loading = this.readOfficial(source).then(
        (packs) => {
          this.official = { at: this.now().getTime(), packs };
          return packs;
        },
        (e: unknown) => {
          this.official = { at: this.now().getTime() };
          this.o.onOfficialError?.(e);
          return [];
        },
      );
      this.official = { at: now, loading };
    }
    // A slow first fetch does not hold the catalogue up: it answers with what is installed and the packs appear next time.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Pack[]>((r) => {
      timer = setTimeout(() => r([]), OFFICIAL_WAIT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([loading, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readOfficial(source: OfficialSource): Promise<Pack[]> {
    const root = await this.o.sources.at({ url: source.url, path: '' }, source.sha);
    const out: Pack[] = [];
    for (const dir of await discoverPacks(root)) {
      const src = { url: source.url, ref: source.sha, path: dir };
      const load = await loadPackDir(join(root, dir), {
        backends: this.o.backends,
        allowedBackends: this.o.allowedBackends,
        checkProviderConfig: this.o.checkProviderConfig,
      });
      const pack =
        load.ok && load.file
          ? toPack(load, {
              source: { ...src, sha: source.sha },
              trust: this.trustOf(source.url),
              status: 'available',
              permissions: await permissionSurface(load, this.o.backends),
              engineVersion: this.o.engineVersion,
            })
          : load.file
            ? // It does not load here (a backend this server does not allow, say): listed so the preview can say why.
              {
                ...placeholder(src, source.sha, this.trustOf(source.url), load.file.name),
                version: load.file.version,
                description: load.file.description,
                tags: load.file.tags ?? [],
              }
            : undefined;
      if (!pack) continue;
      const path = `/api/v1/packs/${encodeURIComponent(pack.id)}`;
      out.push({
        ...pack,
        official: { url: source.url, sha: source.sha },
        links: { ...pack.links, self: { href: path } },
      });
    }
    return out;
  }

  /** A pack with what the official source says about it: that it is official, and whether the pin has moved on. */
  private withOfficial(p: Pack, listed: ReadonlySet<string>): Pack {
    const source = this.o.official;
    if (!source || !isOfficialUrl(p.source.url, source)) return p;
    const behind = p.status === 'installed' && p.source.sha !== source.sha && listed.has(p.id);
    return {
      ...p,
      official: { url: source.url, sha: source.sha },
      ...(behind ? { status: 'update_available' as const } : {}),
    };
  }

  /**
   * The catalogue as people see it: what is here (`list`) and the official packs nobody installed yet, as `available`.
   * Not the engine's port: a run starts only on a pack that is installed.
   */
  async catalogue(): Promise<Pack[]> {
    const [mine, official] = await Promise.all([this.list(), this.officialPacks()]);
    const listed = new Set(official.map((p) => p.id));
    const have = new Set(mine.map((p) => p.id));
    return [
      ...mine.map((p) => this.withOfficial(p, listed)),
      ...official.filter((p) => !have.has(p.id)),
    ];
  }

  /** One pack of the catalogue: one that is here, or an official one nobody installed yet. */
  async catalogueGet(id: string): Promise<Pack | undefined> {
    const mine = await this.get(id);
    const official = this.o.official ? await this.officialPacks() : [];
    if (mine) return this.withOfficial(mine, new Set(official.map((p) => p.id)));
    return official.find((p) => p.id === id);
  }

  // ---- reading ------------------------------------------------------------------------------------------------------

  async list(): Promise<Pack[]> {
    const installed: Pack[] = [];
    for (const e of this.entries.values()) {
      const p = await this.packOf(e).catch((err: unknown) => this.unreadable(e.id, err));
      if (p) installed.push(p);
    }
    return [...this.bundled(), ...installed];
  }

  /** With a `sha`, the version pinned at that commit (a run keeps the one it started with); without, the current one. */
  async get(id: string, sha?: string): Promise<Pack | undefined> {
    const builtin = this.bundled().find((p) => p.id === id);
    if (builtin) return builtin;
    const e = this.entries.get(id);
    const v = e ? (sha ? this.versionAt(e, sha) : e.current) : undefined;
    if (e && v) return this.packOf(e, v).catch((err: unknown) => this.unreadable(id, err));
    // A version being tried is found only by the commit a run was started with.
    const trial = sha ? this.trials.get(id) : undefined;
    const tried = trial?.versions.find((t) => t.sha === sha);
    return trial && tried
      ? this.packOf({ ...trial.entry, current: tried, history: [tried] }, tried).catch(
          () => undefined,
        )
      : undefined;
  }

  /** A pack that cannot be read is not offered; why is said once in a while, for whoever runs the server. */
  private unreadable(id: string, e: unknown): undefined {
    const now = Date.now();
    if (now - (this.told.get(id) ?? 0) > UNREADABLE_EVERY_MS) {
      this.told.set(id, now);
      this.o.onUnreadable?.(id, e);
    }
    return undefined;
  }

  /** The installed version of a pack and whether it was made here, without loading it. */
  installed(
    id: string,
  ): { current: PackVersion; history: PackVersion[]; authored?: string } | undefined {
    const e = this.entries.get(id);
    return e
      ? { current: e.current, history: e.history, ...(e.authored ? { authored: e.authored } : {}) }
      : undefined;
  }

  /** Whether the catalogue has a pack of this id that did not come from the Studio repository `authored`. */
  takenByAnother(id: string, authored: string): boolean {
    if (this.bundled().some((p) => p.id === id)) return true;
    const e = this.entries.get(id);
    return !!e && e.authored !== authored;
  }

  private versionAt(e: Entry, sha: string): PackVersion | undefined {
    return e.current.sha === sha ? e.current : [...e.history].reverse().find((v) => v.sha === sha);
  }

  /**
   * One agent's wrapper config of the installed version a run uses, with its file paths made absolute, and the folder the
   * files belong to. Known once that version has been read (`get` does it), which a run does before it starts anything.
   */
  agentFiles(pack: Pack, agentId: string): AgentConfigFiles | undefined {
    return this.files.get(`${pack.id}@${pack.source.sha}`)?.[agentId];
  }

  /** Every version this pack has been, newest first. */
  versions(id: string): PackVersion[] {
    const e = this.entry(id);
    // The last of the history is the current one, written down once more.
    const [last, ...before] = [...e.history].reverse();
    const same = last?.sha === e.current.sha && last.at === e.current.at;
    return [e.current, ...(last && !same ? [last] : []), ...before];
  }

  /** The directory an installed pack is checked out in (read-only), for browsing its files. */
  async rootOf(id: string): Promise<string> {
    const local = this.local.get(id);
    if (local) return local.dir;
    if (this.o.builtin?.some((p) => p.id === id))
      throw new PackError('not_found', `${id} ships with Krama and has no files to browse`);
    return (await this.loadInstalled(this.entry(id))).dir;
  }

  async manifest(id: string): Promise<unknown> {
    const builtin = this.bundled().find((p) => p.id === id);
    if (builtin) return builtin;
    const e = this.entry(id);
    const { load } = await this.loadInstalled(e);
    return load.file;
  }

  private entry(id: string, entries = this.entries): Entry {
    const e = entries.get(id);
    if (!e) throw new PackError('not_found', `Pack ${id} is not installed`);
    return e;
  }

  private loadEnv(mode: 'locked' | 'peek' | 'pin', touched?: SourceRef[]): PackLoadEnv {
    const { sources } = this.o;
    return {
      backends: this.o.backends,
      allowedBackends: this.o.allowedBackends,
      checkProviderConfig: this.o.checkProviderConfig,
      resolveGit: async (s) => {
        if (mode === 'peek') {
          const p = await sources.peek(s);
          return { dir: p.dir, sha: p.sha, checkout: p.checkout };
        }
        touched?.push(s);
        const r = await sources.resolve(s, mode === 'pin' ? { update: true } : {});
        return { dir: r.dir, sha: r.entry.sha, checkout: r.checkout };
      },
    };
  }

  /** The pack as pinned: from the lock file, with no network unless a commit is missing from the mirror. */
  private async loadInstalled(
    e: Entry,
    v: PackVersion = e.current,
  ): Promise<{ load: PackLoad; dir: string }> {
    // By the exact commit, not through a ref that may have moved or been put back since.
    const dir = await this.o.sources.at(v.source, v.sha);
    return { load: await loadPackDir(dir, this.loadEnv('locked')), dir };
  }

  private async packOf(e: Entry, v: PackVersion = e.current): Promise<Pack> {
    const key = `${e.id}@${v.sha}@${v.digest}@${e.status}`;
    const hit = this.loaded.get(key);
    if (hit) return hit;
    const { load } = await this.loadInstalled(e, v);
    this.files.set(`${e.id}@${v.sha}`, agentConfigs(load));
    const pack = toPack(load, {
      // A pack made here has no address to show: where its repository is on this machine is nobody's business.
      source: {
        ...v.source,
        ...(e.authored ? { url: `krama-studio://${e.authored}` } : {}),
        sha: v.sha,
      },
      trust: e.trust,
      status: e.status,
      installedAt: v.at,
      permissions: await permissionSurface(load, this.o.backends),
      engineVersion: this.o.engineVersion,
    });
    const path = `/api/v1/packs/${encodeURIComponent(e.id)}`;
    pack.links = {
      ...pack.links,
      self: { href: path },
      update: { href: `${path}/update`, method: 'POST' },
      versions: { href: `${path}/versions` },
      uninstall: { href: path, method: 'DELETE' },
    };
    this.loaded.set(key, pack);
    return pack;
  }

  // ---- preview ------------------------------------------------------------------------------------------------------

  private trustOf(url: string): Pack['trust'] {
    // What was made on this instance is its own; there is no source to distrust.
    if (this.o.sources.isLocal(url)) return 'trusted';
    return this.o.trusted && this.o.trusted.length > 0 && remoteAllowed(url, this.o.trusted)
      ? 'trusted'
      : 'untrusted';
  }

  private async build(
    src: { url: string; ref: string; path: string },
    against?: Entry,
  ): Promise<{ preview: PackPreview; held: HeldPackPreview }> {
    const peeked = await this.o.sources.peek(asRef(src));
    const load = await loadPackDir(peeked.dir, this.loadEnv('peek'));
    const trust = this.trustOf(src.url);
    const issues: PackPreview['issues'] = load.issues.map((i) => ({
      severity: i.severity === 'error' ? 'error' : 'warn',
      message: i.message,
      path: i.path,
    }));
    for (const m of peeked.moved)
      issues.push({
        severity: 'warn',
        message: `The tag ${m.tag} on this remote has moved; the first commit it named is the one used`,
        path: 'source',
      });

    const surface = load.ok ? await permissionSurface(load, this.o.backends) : [];
    const permissions = load.ok ? [...surface, ...sourcePermission(src, trust)] : [];
    const compatible = !load.file || engineCompatible(load.file.engine, this.o.engineVersion);
    if (!compatible)
      issues.push({
        severity: 'error',
        message: `This pack needs Krama ${load.file?.engine}; this is ${this.o.engineVersion}`,
        path: 'engine',
      });

    // Said at the preview, so nobody installs a team that cannot run here. A run checks it again when it starts.
    const notAllowed = Object.entries(load.file?.agents ?? {}).flatMap(([id, a]) => {
      const message = a.external && externalHostProblem(a.external, this.o.externalHosts);
      return message
        ? [{ severity: 'error' as const, message, path: `agents.${id}.external` }]
        : [];
    });
    issues.push(...notAllowed);

    const manifest = load.ok
      ? toPack(load, {
          source: { ...src, sha: peeked.sha },
          trust,
          status: 'available',
          permissions: surface,
          engineVersion: this.o.engineVersion,
        })
      : placeholder(src, peeked.sha, trust, load.file?.name);
    const secrets = load.ok ? secretRefs(load) : [];
    const bound = await Promise.all(
      secrets.map(async (s) => ({
        ...s,
        bound: (await this.o.secrets.resolve(s.ref)) !== undefined,
      })),
    );

    let diff: PackDiff | undefined;
    if (against) {
      const cur = await this.loadInstalled(against);
      diff = diffLoads(cur.load, load, await permissionSurface(cur.load, this.o.backends), surface);
    }
    const previewId = `prev_${randomBytes(9).toString('base64url')}`;
    const expiresAt = this.now().getTime() + (this.o.previewTtlMs ?? 30 * 60_000);
    const preview: PackPreview = {
      previewId,
      manifestDigest: load.digest ?? '',
      sha: peeked.sha,
      manifest,
      trust,
      engineCompatible: compatible,
      issues,
      permissions,
      secretsToBind: bound,
      skills: [],
      definitions: [],
      ...(diff ? { diff } : {}),
      expiresAt: new Date(expiresAt).toISOString(),
    };
    const held: HeldPackPreview = {
      src,
      sha: peeked.sha,
      digest: load.digest ?? '',
      packId: manifest.id,
      ...(against ? { updates: against.id } : {}),
      compatible,
      permissions,
      ...(load.ok && notAllowed.length === 0
        ? {}
        : { errors: issues.filter((i) => i.severity === 'error') }),
      expiresAt,
    };
    return { preview, held };
  }

  /** Keeps what was shown, so it can be installed as it was shown. */
  private async shown(built: {
    preview: PackPreview;
    held: HeldPackPreview;
  }): Promise<PackPreview> {
    await this.previews.put(built.preview.previewId, built.held);
    return built.preview;
  }

  /** Resolves, validates and describes a pack (with what it asks to be allowed) without installing or pinning anything. */
  async preview(req: PackSource): Promise<PackPreview> {
    return this.shown(await this.build(normSrc(req)));
  }

  /** The same for a newer commit of an installed pack, with the diff against what is installed. */
  async previewUpdate(id: string, to?: { ref?: string }): Promise<PackPreview> {
    const e = this.entry(id);
    const src = { ...e.source, ...(to?.ref ? { ref: to.ref } : {}) };
    return this.shown(await this.build(src, e));
  }

  // ---- doing --------------------------------------------------------------------------------------------------------

  private async take(
    previewId: string,
    digest: string,
    kind: 'install' | 'update',
    id?: string,
  ): Promise<HeldPackPreview> {
    const held = await this.previews.get(previewId);
    if (!held || held.expiresAt < this.now().getTime())
      throw new PackError(
        'conflict',
        'That preview is gone or has expired; preview the pack again',
      );
    if (held.digest !== digest)
      throw new PackError(
        'conflict',
        'The digest is not the one that was previewed, so what you consented to is not what would be installed',
      );
    if (kind === 'update' && held.updates !== id)
      throw new PackError('conflict', 'That preview is not an update of this pack');
    if (kind === 'install' && held.updates)
      throw new PackError('conflict', 'That preview is an update; update the pack instead');
    if (held.errors)
      throw new PackError('invalid', 'This pack has errors and cannot be installed', held.errors);
    if (!held.compatible)
      throw new PackError('engine_incompatible', 'This pack needs a different version of Krama');
    return held;
  }

  /** Pins the pack and everything it pulls in, and checks it is still exactly what was previewed. */
  private async pin(
    held: HeldPackPreview,
  ): Promise<{ load: PackLoad; version: Omit<PackVersion, 'at' | 'by' | 'action' | 'consent'> }> {
    const before = await this.o.sources.snapshot();
    const touched: SourceRef[] = [asRef(held.src)];
    try {
      const r = await this.o.sources.resolve(asRef(held.src), { update: true });
      const load = await loadPackDir(r.dir, this.loadEnv('pin', touched));
      if (r.entry.sha !== held.sha || load.digest !== held.digest || !load.ok)
        throw new PackError(
          'conflict',
          'The source changed after it was previewed; preview it again',
        );
      const nested = Object.values(load.agents).flatMap((a) => (a.git ? [a.git] : []));
      const locks = await this.o.sources.pinned([asRef(held.src), ...nested]);
      return {
        load,
        version: {
          source: held.src,
          sha: r.entry.sha,
          version: load.file!.version,
          digest: load.digest!,
          locks,
        },
      };
    } catch (e) {
      // A pin made for an install that did not happen is not left behind for the next one.
      await this.o.sources.undo(before, touched);
      throw e;
    }
  }

  async install(
    req: {
      previewId: string;
      manifestDigest: string;
      consent: { granted: string[]; declined: string[] };
    },
    actor: ActorRef,
  ): Promise<Pack> {
    return this.change(async (c) => {
      const held = await this.take(req.previewId, req.manifestDigest, 'install');
      if (c.entries.has(held.packId) || this.bundled().some((p) => p.id === held.packId))
        throw new PackError(
          'conflict',
          `A pack called ${held.packId} is already installed; update it instead`,
        );
      const consent = consentFor(held.permissions, req.consent);
      const { version } = await this.pin(held);
      const at = this.now().toISOString();
      const v: PackVersion = {
        ...version,
        at,
        by: actor.id,
        action: 'install',
        consent,
      };
      const entry: Entry = {
        id: held.packId,
        name: held.packId.replace(/^pack_/, ''),
        source: held.src,
        status: 'installed',
        trust: this.trustOf(held.src.url),
        current: v,
        history: [v],
      };
      c.entries.set(entry.id, entry);
      await this.save(c);
      await this.previews.delete(req.previewId);
      await this.record('pack.installed', actor, entry, v);
      return (await this.get(entry.id))!;
    });
  }

  async update(
    id: string,
    req: {
      previewId: string;
      manifestDigest: string;
      consent: { granted: string[]; declined: string[] };
    },
    actor: ActorRef,
  ): Promise<Pack> {
    return this.change(async (c) => {
      const e = this.entry(id, c.entries);
      const held = await this.take(req.previewId, req.manifestDigest, 'update', id);
      if (held.packId !== id)
        throw new PackError('conflict', `That commit holds ${held.packId}, not ${id}`);
      // What was allowed before stays allowed; only what is new has to be answered.
      const consent = consentFor(held.permissions, req.consent, await this.allowed(e, [e.current]));
      const { version } = await this.pin(held);
      if (version.sha === e.current.sha && version.digest === e.current.digest)
        throw new PackError('conflict', 'That is what is installed already');
      const v: PackVersion = {
        ...version,
        at: this.now().toISOString(),
        by: actor.id,
        action: 'update',
        consent,
      };
      e.source = held.src;
      e.current = v;
      e.history.push(v);
      await this.save(c);
      await this.previews.delete(req.previewId);
      await this.record('pack.updated', actor, e, v);
      return (await this.get(id))!;
    });
  }

  /**
   * Puts a version of a pack made here (ADR-0015, "the authored flow") into use, or keeps it to be tried. Its repository
   * is the source, read and pinned exactly as an installed pack's is, and it asks for consent the same way: what an
   * earlier version of it was allowed stays allowed, and anything new must be in `granted`, from a person who may
   * allow it. With something new and unanswered, nothing changes and `needs` says what.
   */
  async useAuthored(
    req: {
      /** The repository's name in the Studio. */
      name: string;
      src: PackSource;
      granted: readonly string[];
      mayAllow: boolean;
      /** Keep it for a run to try, and leave what is in use as it is. */
      trial?: boolean;
    },
    actor: ActorRef,
  ): Promise<AuthoredUse> {
    const src = normSrc(req.src);
    if (!this.o.sources.isLocal(src.url))
      throw new PackError('forbidden', 'Only a pack made on this instance can be used this way');
    return this.change(async (c) => {
      const { held } = await this.build(src);
      const { packId } = held;
      if (this.takenByAnother(packId, req.name))
        throw new PackError(
          'conflict',
          `There is already a pack called ${packId.replace(/^pack_/, '')} here that was not made in the Studio. Give this one another name.`,
        );
      const existing = c.entries.get(packId);
      if (held.errors)
        throw new PackError('invalid', 'This pack has errors and cannot be used', held.errors);
      if (!held.compatible)
        throw new PackError('engine_incompatible', 'This pack needs a different version of Krama');
      // Everything any version of it was ever allowed here: going back to one needs no second answer.
      const tried = c.trials.get(packId)?.versions ?? [];
      const already = await this.allowed(existing, [...(existing?.history ?? []), ...tried]);
      const fresh = held.permissions.filter((p) => !already.has(p.id));
      const answered = new Set(req.granted);
      if (fresh.length > 0 && (!req.mayAllow || !fresh.every((p) => answered.has(p.id))))
        return { packId, sha: held.sha, needs: fresh };
      const { version } = await this.pin(held);
      const v: PackVersion = {
        ...version,
        at: this.now().toISOString(),
        by: actor.id,
        action: existing ? 'update' : 'install',
        consent: { granted: held.permissions.map((p) => p.id), declined: [] },
      };
      const entry: Entry = existing ?? {
        id: packId,
        name: packId.replace(/^pack_/, ''),
        source: held.src,
        status: 'installed',
        trust: 'trusted',
        current: v,
        history: [],
        authored: req.name,
      };
      if (req.trial) {
        const held2 = c.trials.get(packId) ?? { entry: { ...entry, history: [] }, versions: [] };
        held2.versions = [...held2.versions.filter((t) => t.sha !== v.sha), v].slice(-20);
        c.trials.set(packId, held2);
        await this.save(c);
        await this.record('pack.tried', actor, entry, v);
        return { packId, sha: v.sha, needs: [] };
      }
      if (existing && existing.current.sha === v.sha && existing.current.digest === v.digest)
        return { packId, sha: v.sha, needs: [], pack: (await this.get(packId))! };
      entry.source = held.src;
      entry.current = v;
      entry.history.push(v);
      entry.authored = req.name;
      c.entries.set(packId, entry);
      await this.save(c);
      await this.record(existing ? 'pack.updated' : 'pack.installed', actor, entry, v);
      return { packId, sha: v.sha, needs: [], pack: (await this.get(packId))! };
    });
  }

  /** What a version of a pack made here asks to be allowed that no version of it has been allowed yet. */
  async authoredNeeds(req: { name: string; src: PackSource }): Promise<PermissionRequest[]> {
    const src = normSrc(req.src);
    const { held } = await this.build(src);
    const existing = this.entries.get(held.packId);
    const tried = this.trials.get(held.packId)?.versions ?? [];
    const already = await this.allowed(existing, [...(existing?.history ?? []), ...tried]);
    return held.permissions.filter((p) => !already.has(p.id));
  }

  /**
   * What the given versions were allowed. A consent given before ids said what exactly was allowed (until 0.3.2) names
   * only the server, host or key: it counts for what the installed version does under that name today, and for nothing a
   * new version changes about it.
   */
  private async allowed(
    entry: Entry | undefined,
    versions: readonly PackVersion[],
  ): Promise<Set<string>> {
    const granted = new Set(versions.flatMap((v) => v.consent?.granted ?? []));
    const byName = new Set(entry?.current.consent?.granted.filter(isNameOnly));
    if (entry && byName.size > 0) {
      // One that cannot be read any more tells nothing, so all of it is asked about again.
      const now = await this.loadInstalled(entry).catch(() => undefined);
      for (const p of now ? await permissionSurface(now.load, this.o.backends) : [])
        if (byName.has(permissionName(p))) granted.add(p.id);
    }
    return granted;
  }

  /** Puts an earlier version back: the pack's own commit and every pin the version used (its agents too). */
  async rollback(id: string, sha: string, actor: ActorRef): Promise<Pack> {
    return this.change(async (c) => {
      const e = this.entry(id, c.entries);
      const target = [...e.history].reverse().find((v) => v.sha === sha || v.sha.startsWith(sha));
      if (!target) throw new PackError('not_found', `${id} was never installed at ${sha}`);
      if (target.sha === e.current.sha && target.digest === e.current.digest)
        throw new PackError('conflict', 'That is the version installed now');
      await this.o.sources.restore(target.locks);
      const v: PackVersion = {
        ...target,
        at: this.now().toISOString(),
        by: actor.id,
        action: 'rollback',
      };
      e.source = target.source;
      e.current = v;
      e.history.push(v);
      await this.save(c);
      await this.record('pack.rolled_back', actor, e, v);
      return (await this.get(id))!;
    });
  }

  async setEnabled(id: string, enabled: boolean, actor: ActorRef): Promise<Pack> {
    return this.change(async (c) => {
      const e = this.entry(id, c.entries);
      e.status = enabled ? 'installed' : 'disabled';
      await this.save(c);
      await this.record(enabled ? 'pack.enabled' : 'pack.disabled', actor, e, e.current);
      return (await this.get(id))!;
    });
  }

  /** Takes the pack out of the catalogue. Its commits stay in the mirror and the lock file, so nothing is lost. */
  async uninstall(id: string, actor: ActorRef): Promise<void> {
    return this.change(async (c) => {
      const e = this.entry(id, c.entries);
      const active = (await this.o.activeRuns?.(id)) ?? 0;
      if (active > 0)
        throw new PackError(
          'conflict',
          `${active === 1 ? '1 run is' : `${active} runs are`} still using ${id}. Let ${active === 1 ? 'it' : 'them'} end or stop ${active === 1 ? 'it' : 'them'} first; disabling the pack stops new runs meanwhile.`,
        );
      c.entries.delete(id);
      await this.save(c);
      await this.record('pack.uninstalled', actor, e, e.current);
    });
  }

  private async record(kind: string, actor: ActorRef, e: Entry, v: PackVersion): Promise<void> {
    await this.o.audit?.(
      kind,
      actor,
      { type: 'pack', id: e.id },
      {
        sha: v.sha,
        version: v.version,
        digest: v.digest,
        source: `${e.source.url}@${e.source.ref}`,
        trust: e.trust,
        ...(v.consent ? { consent: v.consent } : {}),
      },
    );
  }
}

/** What a preview shows for a pack that did not load: enough to name it, with the issues carrying the reason. */
function placeholder(
  src: { url: string; ref: string; path: string },
  sha: string,
  trust: Pack['trust'],
  name?: string,
): Pack {
  return {
    id: `pack_${name ?? 'unknown'}`,
    name: name ?? 'unknown',
    version: '0.0.0',
    description: 'This pack did not load',
    tags: [],
    status: 'available',
    source: {
      type: 'git',
      url: src.url,
      ref: src.ref,
      sha,
      ...(src.path ? { path: src.path } : {}),
    },
    trust,
    engine: { requires: '*', compatible: false },
    inputsSchema: {},
    ui: {},
    artifactTypes: [],
    requirements: { mcpServers: [], secrets: [], workItemSources: [] },
    permissions: [] as PermissionRequest[],
    memoryScopes: [],
    tests: { suites: 0 },
    links: {},
  };
}
