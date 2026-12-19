import type {
  AgentDefinition,
  EditGitHomeAgent,
  GitHomeAgent,
  GitHomeAgentChangeResult,
  GitHomeAgentUpdateResult,
  GitHomeAgentUse,
  GitHomeContents,
  GitHomeWrite,
  OrgId,
  Pack,
  StudioChange,
  UpdateGitHomeAgentUses,
} from '@kramahq/contract';
import {
  ChangeError,
  applyChanges,
  backendOf,
  outlineAgent,
  type BackendInfo,
  type Obj,
} from '@kramahq/builder';
import { parseGitSource } from '@kramahq/pack';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { cleanPath, homeAgentId, sameRepo, type PackAgentEntry } from '../agents/catalogue.js';
import type { StudioService, Who } from '../studio/service.js';
import { StudioError } from '../studio/service.js';
import { GitHomeError, homePackDir, type GitHome, type HomeAgentFiles } from './service.js';

/** A change to an agent of the git home that is refused because it was changed since it was read. */
export class HomeAgentChangedError extends GitHomeError {
  constructor(message: string) {
    super('precondition_failed', message);
    this.name = 'HomeAgentChangedError';
  }
}

export interface HomeAgentsOptions {
  home: (orgId: OrgId) => Promise<GitHome>;
  /** Every agent of every pack the organisation has: its Studio drafts and its installed packs. */
  uses: (orgId: OrgId) => Promise<PackAgentEntry[]>;
  /** The agent definitions the organisation installed in its pool. */
  pool: (orgId: OrgId) => Promise<AgentDefinition[]>;
  /** The packs the organisation installed, with where each was installed from. */
  installed: (orgId: OrgId) => Promise<Pack[]>;
  /** Runs going on now of an installed pack, by its name. */
  activeRuns: (orgId: OrgId, pack: string) => Promise<number>;
  studio: (orgId: OrgId) => Promise<StudioService>;
  backends: () => BackendInfo[];
  /** Told when what the packs hold changed, so what was read of them is read again. */
  changed?: (orgId: OrgId) => void;
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const usePhrase = (u: { where: string; pack: string; agent: string }) =>
  u.where === 'studio'
    ? `the pack ${u.pack} (as ${u.agent})`
    : `the installed pack ${u.pack} (as ${u.agent})`;

/**
 * The agents kept in an organisation's git home, as things that are changed, updated and removed there. An agent is a
 * directory of a shared repository; a change is one commit to that directory by the person who confirmed it, followed by
 * the push, as everything the git home writes. Packs name an agent by a commit, so a change never moves a pack: "update
 * available" moves the packs that want it, in one step, and a removal is refused while anything still names it.
 */
export class HomeAgents {
  constructor(private readonly o: HomeAgentsOptions) {}

  private async find(orgId: OrgId, id: string): Promise<{ home: GitHome; agent: HomeAgentFiles }> {
    const home = await this.o.home(orgId);
    const agent = (await home.agents()).find((a) => homeAgentId(a.url, a.dir) === id);
    if (!agent) throw new GitHomeError('not_found', `There is no agent ${id} in the git home`);
    return { home, agent };
  }

  /** The packs that name an agent of the git home, at whichever commit, each with whether that is the newest. */
  private async usesOf(orgId: OrgId, home: GitHome, a: HomeAgentFiles): Promise<GitHomeAgentUse[]> {
    const out: GitHomeAgentUse[] = [];
    for (const u of await this.o.uses(orgId).catch(() => [])) {
      if (!u.source) continue;
      const s = parseGitSource(u.source);
      if ('error' in s || !sameRepo(s.url, a.url) || cleanPath(s.path) !== cleanPath(a.dir))
        continue;
      const last = await home.lastChange(a.repository, a.dir, s.ref).catch(() => undefined);
      out.push({
        where: u.where,
        pack: u.pack,
        agent: u.agent,
        ref: s.ref,
        behind: (last ?? s.ref) !== a.sha,
        canUpdate: u.where === 'studio',
      });
    }
    return out;
  }

  /** Why an agent cannot be taken out of the git home now, in words; nothing when it can. */
  private async blocked(
    orgId: OrgId,
    a: HomeAgentFiles,
    uses: readonly GitHomeAgentUse[],
  ): Promise<{ reason?: string; runs: number }> {
    let runs = 0;
    for (const pack of new Set(uses.filter((u) => u.where === 'installed').map((u) => u.pack)))
      runs += await this.o.activeRuns(orgId, pack).catch(() => 0);
    const pooled = (await this.o.pool(orgId).catch(() => [])).filter(
      (d) =>
        !!d.source.url &&
        sameRepo(d.source.url, a.url) &&
        cleanPath(d.source.path) === cleanPath(a.dir),
    );
    const said: string[] = [];
    if (uses.length) said.push(uses.map(usePhrase).join(', '));
    if (pooled.length)
      said.push(`the agent pool (${pooled.map((d) => d.id).join(', ')}, installed from it)`);
    if (runs) said.push(`${plural(runs, 'run')} going on now`);
    return said.length
      ? {
          reason: `${a.name} is still used by ${said.join('; ')}. Take it out of those packs, or bring it back into them, first; then it can be removed.`,
          runs,
        }
      : { runs };
  }

  private async view(orgId: OrgId, home: GitHome, a: HomeAgentFiles): Promise<GitHomeAgent> {
    const read = await home.readDir(a.repository, a.dir, a.sha);
    const config = this.configOf(read.files, a);
    const outline = outlineAgent(a.name, { config }, this.o.backends());
    const file = outline.playbook?.replace(/^\.\//, '');
    const fileText = file
      ? read.files.find((f) => f.path === file)?.bytes.toString('utf8')
      : undefined;
    const uses = await this.usesOf(orgId, home, a);
    const blocked = await this.blocked(orgId, a, uses);
    return {
      id: homeAgentId(a.url, a.dir),
      repository: a.repository,
      url: a.url,
      dir: a.dir,
      name: a.name,
      backend: a.backend,
      sha: a.sha,
      source: `${a.url}@${a.sha}#${a.dir}`,
      description: outline.description,
      ...(outline.model ? { model: outline.model } : {}),
      ...(fileText !== undefined && !outline.instructions
        ? { instructions: { where: 'file' as const, path: file!, text: fileText } }
        : outline.instructions
          ? { instructions: { where: 'inline' as const, text: outline.instructions.text } }
          : {}),
      config,
      files: read.files.map((f) => f.path).sort(),
      uses,
      activeRuns: blocked.runs,
      ...(blocked.reason ? { removeBlocked: blocked.reason } : {}),
    };
  }

  private configOf(files: readonly { path: string; bytes: Buffer }[], a: HomeAgentFiles): Obj {
    const raw = files.find((f) => f.path === 'config.json');
    try {
      const parsed: unknown = raw ? JSON.parse(raw.bytes.toString('utf8')) : undefined;
      if (isObj(parsed)) return parsed;
    } catch {
      /* said below */
    }
    throw new GitHomeError('conflict', `${a.name} has no config.json that can be read at ${a.dir}`);
  }

  async get(orgId: OrgId, id: string): Promise<GitHomeAgent> {
    const { home, agent } = await this.find(orgId, id);
    return this.view(orgId, home, agent);
  }

  /** What a repository holds: its agents and its packs, as this instance has them. */
  async contents(orgId: OrgId, repository: string): Promise<GitHomeContents> {
    const home = await this.o.home(orgId);
    const repo = await home.get(repository);
    const studio = await this.o.studio(orgId);
    const fromStudio = new Set(await studio.keptIn(repo.name));
    return {
      repository: repo.name,
      agents: (await home.agents())
        .filter((a) => a.repository === repo.name)
        .map((a) => ({
          id: homeAgentId(a.url, a.dir),
          name: a.name,
          backend: a.backend,
          dir: a.dir,
          sha: a.sha,
        })),
      packs: (await home.packs(repo.name)).map((p) => ({ ...p, studio: fromStudio.has(p.name) })),
    };
  }

  /**
   * A change to an agent, committed by the person and then pushed; with `preview`, only what would change. The plain
   * fields are applied with the same changes the Studio makes to an agent of a pack, to the agent's own directory, so an
   * instructions file is written where its config points. A change made on an older commit than the newest is refused.
   */
  async edit(
    orgId: OrgId,
    id: string,
    req: EditGitHomeAgent,
    who: Who,
  ): Promise<GitHomeAgentChangeResult> {
    const { home, agent: a } = await this.find(orgId, id);
    if (req.expectedSha !== a.sha && !a.sha.startsWith(req.expectedSha))
      throw new HomeAgentChangedError(
        `${a.name} was changed since you read it. Read it again, then make the change.`,
      );
    const read = await home.readDir(a.repository, a.dir, a.sha);
    const start = req.config ?? this.configOf(read.files, a);
    if (!isObj(start)) throw new GitHomeError('validation_failed', 'A config is a JSON object');
    const backends = this.o.backends();
    const changes: StudioChange[] = [];
    const KEY = 'agent';
    if (req.description !== undefined)
      changes.push({
        op: 'set',
        path: ['agents', KEY, 'config', 'agentCard', 'description'],
        value: req.description.trim(),
      });
    if (req.model !== undefined)
      changes.push({ op: 'setModel', agent: KEY, model: req.model.trim() });
    if (req.instructions !== undefined)
      changes.push({ op: 'setInstructions', agent: KEY, text: req.instructions });
    // The agent's directory is the pack its config is read in: a path in the config is a path in the directory.
    const text = stringifyYaml({ name: 'git-home-agent', agents: { [KEY]: { config: start } } });
    let applied;
    try {
      applied = applyChanges(text, changes, { backends });
    } catch (e) {
      if (e instanceof ChangeError) throw new GitHomeError('validation_failed', e.message);
      throw e;
    }
    const next = (parseYaml(applied.text) as { agents: Record<string, { config: Obj }> }).agents[
      KEY
    ]!.config;
    const backend = backendOf(next, backends);
    if (!backend)
      throw new GitHomeError(
        'validation_failed',
        'That config does not say what the agent runs on in a way this instance knows.',
      );
    if (backend.id !== a.backend)
      throw new GitHomeError(
        'validation_failed',
        `${a.name} is kept for ${a.backend}, and a directory of the git home is for one backend. To run it on ${backend.label}, make a new agent for it.`,
      );
    const files = new Map(read.files.map((f) => [f.path, f.bytes as Buffer | string]));
    files.set('config.json', `${JSON.stringify(next, null, 2)}\n`);
    for (const f of applied.files) {
      const path = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      if ('delete' in f) files.delete(path);
      else files.set(path, Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8'));
    }
    const what = [
      req.description !== undefined ? 'its description' : '',
      req.model !== undefined ? 'its model' : '',
      req.instructions !== undefined ? 'its instructions' : '',
      req.config ? 'its config' : '',
    ].filter(Boolean);
    const list = what.length > 1 ? `${what.slice(0, -1).join(', ')} and ${what.at(-1)}` : what[0];
    const message =
      req.message?.trim() || (list ? `Change ${list} of ${a.name}` : `Change ${a.name}`);
    const write = {
      repository: a.repository,
      dir: a.dir,
      files: [...files].map(([path, content]) => ({ path, content })),
      message,
    };
    if (req.preview) {
      const shown = await home.write({ ...write, preview: true }, who);
      return { agent: await this.view(orgId, home, a), diff: shown.preview! };
    }
    const made = await home.write(write, who);
    const after =
      (await home.agents()).find((x) => x.repository === a.repository && x.dir === a.dir) ?? a;
    const pushed: GitHomeWrite = { ...made, push: (await home.push(a.repository, who)).push };
    this.o.changed?.(orgId);
    return {
      agent: await this.view(orgId, home, after),
      diff: made.committed
        ? await home.diff(a.repository, a.dir, a.sha, made.sha)
        : { from: a.sha, to: a.sha, files: [], patch: '', truncated: false },
      ...(made.committed ? { write: pushed } : {}),
    };
  }

  /**
   * "Update available", in one step: the packs that use an agent at an older commit are moved to a newer one. Each pack
   * made in the Studio gets a save of its draft that moves the commit and keeps everything else; an installed pack is not
   * changed here, since it moves with a new version of its own.
   */
  async update(
    orgId: OrgId,
    id: string,
    req: UpdateGitHomeAgentUses,
    who: Who,
  ): Promise<GitHomeAgentUpdateResult> {
    const { home, agent: a } = await this.find(orgId, id);
    let to = a.sha;
    if (req.to && req.to !== a.sha && !a.sha.startsWith(req.to)) {
      const last = await home.lastChange(a.repository, a.dir, req.to).catch(() => undefined);
      if (!last || !last.startsWith(req.to))
        throw new GitHomeError(
          'validation_failed',
          `${req.to} is not a commit that changed ${a.name}. Choose one from its history.`,
        );
      to = last;
    }
    const uses = await this.usesOf(orgId, home, a);
    const asked = req.uses
      ? req.uses.map(
          (w) =>
            uses.find((u) => u.pack === w.pack && u.agent === w.agent) ?? {
              where: 'studio' as const,
              pack: w.pack,
              agent: w.agent,
              ref: '',
              behind: false,
              canUpdate: false,
              missing: true,
            },
        )
      : uses.filter((u) => u.ref !== to && (u.behind || to !== a.sha));
    const skipped: GitHomeAgentUpdateResult['skipped'] = [];
    const moving: GitHomeAgentUse[] = [];
    for (const u of asked) {
      if ('missing' in u)
        skipped.push({
          where: u.where,
          pack: u.pack,
          agent: u.agent,
          reason: `${u.pack} does not use ${a.name} as ${u.agent}.`,
        });
      else if (!u.canUpdate)
        skipped.push({
          where: u.where,
          pack: u.pack,
          agent: u.agent,
          reason: `${u.pack} is an installed pack: it takes the new ${a.name} with a new version of its own. Change its Studio draft, or install a newer version.`,
        });
      else if (
        u.ref === to ||
        (await home.lastChange(a.repository, a.dir, u.ref).catch(() => undefined)) === to
      )
        skipped.push({
          where: u.where,
          pack: u.pack,
          agent: u.agent,
          reason: `${u.pack} already uses it.`,
        });
      else moving.push(u);
    }
    const diffs = [];
    for (const from of new Set(moving.map((u) => u.ref)))
      diffs.push(
        await home
          .diff(a.repository, a.dir, from, to)
          .catch(() => ({ from, to, files: [], patch: '', truncated: false })),
      );
    if (req.preview)
      return {
        to,
        diffs,
        updated: moving.map((u) => ({ pack: u.pack, agent: u.agent, from: u.ref, to })),
        skipped,
      };
    const studio = await this.o.studio(orgId);
    const updated: GitHomeAgentUpdateResult['updated'] = [];
    for (const u of moving) {
      try {
        const r = await studio.change(
          u.pack,
          {
            changes: [{ op: 'pinAgent', agent: u.agent, ref: to }],
            note: `Use ${a.name} as of ${to.slice(0, 12)}`,
          },
          who,
        );
        updated.push({
          pack: u.pack,
          agent: u.agent,
          from: u.ref,
          to,
          ...(r.saved ? { saved: r.saved.id } : {}),
        });
      } catch (e) {
        skipped.push({
          where: u.where,
          pack: u.pack,
          agent: u.agent,
          reason: e instanceof StudioError || e instanceof Error ? e.message : String(e),
        });
      }
    }
    this.o.changed?.(orgId);
    return { to, diffs, updated, skipped };
  }

  /** Takes an agent out of the git home, as a commit, then pushes. Refused while anything still names it. */
  async remove(orgId: OrgId, id: string, who: Who): Promise<GitHomeWrite> {
    const { home, agent: a } = await this.find(orgId, id);
    const blocked = await this.blocked(orgId, a, await this.usesOf(orgId, home, a));
    if (blocked.reason) throw new GitHomeError('conflict', blocked.reason);
    const made = await home.removeDir(
      { repository: a.repository, dir: a.dir, message: `Remove ${a.name} from the git home` },
      who,
    );
    this.o.changed?.(orgId);
    return { ...made, push: (await home.push(a.repository, who)).push };
  }

  /**
   * Takes a pack out of the git home, as a commit, then pushes. Refused while an installed pack is installed from that
   * directory. A Studio pack that was kept there stops being kept there; its draft and versions stay.
   */
  async removePack(
    orgId: OrgId,
    repository: string,
    pack: string,
    who: Who,
  ): Promise<GitHomeWrite> {
    const home = await this.o.home(orgId);
    const repo = await home.get(repository);
    const dir = homePackDir(pack);
    const from = (await this.o.installed(orgId).catch(() => [])).filter(
      (p) =>
        p.source.type === 'git' &&
        !!p.source.url &&
        sameRepo(p.source.url, repo.url) &&
        cleanPath(p.source.path) === dir,
    );
    if (from.length) {
      let runs = 0;
      for (const p of from) runs += await this.o.activeRuns(orgId, p.name).catch(() => 0);
      throw new GitHomeError(
        'conflict',
        `${pack} is installed from the git home as ${from.map((p) => p.name).join(', ')}${runs ? `, with ${plural(runs, 'run')} going on now` : ''}. Uninstall it first; then it can be removed.`,
      );
    }
    const made = await home.removeDir(
      { repository: repo.name, dir, message: `Remove the pack ${pack} from the git home` },
      who,
    );
    await (await this.o.studio(orgId)).forgetHome(pack, repo.name).catch(() => undefined);
    this.o.changed?.(orgId);
    return { ...made, push: (await home.push(repo.name, who)).push };
  }
}
