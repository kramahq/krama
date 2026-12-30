import { constants } from 'node:fs';
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AGENT_FILES_DIR,
  MAX_AGENT_FILES,
  MAX_AGENT_FILES_BYTES,
  agentFilePathProblem,
  agentFilesClash,
  namedAgentFiles,
  type AgentFile,
} from '@kramahq/runner-protocol';

/** An agent's files cannot be sent to another machine. The message says which one and what to do. */
export class AgentFilesError extends Error {
  override name = 'AgentFilesError';
}

export interface CarriedConfig {
  /** The config, with its file paths pointing at where the runner writes the files. */
  json: Record<string, unknown>;
  files: AgentFile[];
}

/**
 * What a wrapper reads of the folder of a skill named in `memory`: `SKILL.md` and these folders beside it. Anything else
 * there is left out, as it is for an agent on the server itself. Of one named in `workspace` it reads the whole folder.
 */
const SKILL_FILE = 'SKILL.md';
const SKILL_FOLDERS = ['assets', 'references', 'scripts'];

/** How many files and folders are looked at for one agent, so that links that fan out come to an end. */
const MAX_VISITED = 5 * MAX_AGENT_FILES;

/**
 * Reads the files an agent's config names (its instructions file and the folder of each of its skills) so that they
 * travel with it, and points the config at where the runner puts them. `undefined` when it names none. Only files inside
 * `root`, the source the agent was read from, are sent, links followed: a config cannot make this machine hand out
 * anything else it holds. Two servers that read the same source produce the same result, wherever they keep it.
 */
export async function carryAgentFiles(
  json: Record<string, unknown>,
  root: string | undefined,
): Promise<CarriedConfig | undefined> {
  const { block, instructions, skills } = namedAgentFiles(json);
  if (!block || (!instructions && skills.length === 0)) return undefined;
  if (!root)
    throw new AgentFilesError(
      'Its instruction or skill files are not in a folder this server knows, so they cannot be sent to another machine.',
    );

  const c = new Collector(await realpath(root), root);
  const next: Record<string, unknown> = { ...(json[block] as Record<string, unknown>) };
  if (instructions) {
    const at = `instructions/${basename(instructions)}`;
    await c.file(resolve(root, instructions), at, instructions);
    next['instructions'] = `./${AGENT_FILES_DIR}/${at}`;
  }
  if (skills.length) {
    const moved: string[] = [];
    for (const [i, skill] of skills.entries()) {
      // Not the folder this server keeps the source in, which is another one on every server.
      const name = basename(relative(root, resolve(root, skill))) || 'skill';
      const at = `skills/${i + 1}/${name}`;
      await c.skill(resolve(root, skill), at, skill, block === 'workspace');
      moved.push(`./${AGENT_FILES_DIR}/${at}`);
    }
    next['skills'] = moved;
  }
  // macOS and Windows keep one file where Linux keeps two.
  const clash = agentFilesClash(c.files.map((f) => f.path));
  if (clash)
    throw new AgentFilesError(
      `"${clash.split('/').slice(1).join('/')}" differs from another file or folder only in upper and lower case, which not every system can hold.`,
    );
  return { json: { ...json, [block]: next }, files: c.files };
}

class Collector {
  readonly files: AgentFile[] = [];
  private bytes = 0;
  private visited = 0;

  constructor(
    /** The source's folder with links resolved. */
    private readonly root: string,
    private readonly given: string,
  ) {}

  /** The real path of `path`, when it is inside the source. */
  private async inside(path: string, named: string): Promise<string> {
    if (++this.visited > MAX_VISITED) this.tooMany();
    let real: string;
    try {
      real = await realpath(path);
    } catch {
      throw new AgentFilesError(`${this.show(named)} is missing from the agent's source.`);
    }
    const rel = relative(this.root, real);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
      throw new AgentFilesError(
        `${this.show(named)} is outside the folder the agent comes from, so it is not sent to another machine. Move it into that folder.`,
      );
    if (rel.split(sep).some((p) => p.toLowerCase() === '.git'))
      throw new AgentFilesError(`${this.show(named)} is part of the repository's own data.`);
    return real;
  }

  /** A name for a message: relative to the source, never where this server keeps it. */
  private show(named: string): string {
    const rel = isAbsolute(named) ? relative(this.given, named) : named;
    return `"${isAbsolute(rel) || rel.startsWith('..') ? basename(named) : rel.split(sep).join('/')}"`;
  }

  async file(path: string, at: string, named: string): Promise<void> {
    const real = await this.inside(path, named);
    const info = await stat(real);
    if (!info.isFile()) throw new AgentFilesError(`${this.show(named)} is not a file.`);
    const why = agentFilePathProblem(at);
    if (why) throw new AgentFilesError(`${this.show(named)} cannot be sent: ${why}.`);
    this.bytes += info.size;
    if (this.files.length >= MAX_AGENT_FILES || this.bytes > MAX_AGENT_FILES_BYTES) this.tooMany();
    const data = await readFile(real);
    // Windows does not keep what git says about running a file; a script says it in its first two bytes.
    const executable =
      process.platform === 'win32'
        ? data.subarray(0, 2).toString('latin1') === '#!'
        : await access(real, constants.X_OK).then(
            () => true,
            () => false,
          );
    this.files.push({
      path: at,
      data: data.toString('base64'),
      ...(executable ? { executable: true as const } : {}),
    });
  }

  /** The parts of a skill's folder that a wrapper reads. */
  async skill(path: string, at: string, named: string, whole: boolean): Promise<void> {
    const { real, entries } = await this.list(path, named);
    if (!entries.includes(SKILL_FILE))
      throw new AgentFilesError(
        `${this.show(named)} has no file named exactly ${SKILL_FILE}. Some systems tell upper and lower case apart.`,
      );
    if (whole) return this.folder(real, at, named);
    await this.file(join(real, SKILL_FILE), `${at}/${SKILL_FILE}`, join(named, SKILL_FILE));
    for (const name of SKILL_FOLDERS)
      if (entries.includes(name) && (await this.isFolder(join(real, name), join(named, name))))
        await this.folder(join(real, name), `${at}/${name}`, join(named, name));
  }

  private async folder(path: string, at: string, named: string): Promise<void> {
    // From where the folder really is: a path that goes through many links takes longer with each of them.
    const { real, entries } = await this.list(path, named);
    for (const name of entries) {
      if (name === '.git') continue;
      const child = join(real, name);
      const label = join(named, name);
      if (await this.isFolder(child, label)) await this.folder(child, `${at}/${name}`, label);
      else await this.file(child, `${at}/${name}`, label);
    }
  }

  private async isFolder(path: string, named: string): Promise<boolean> {
    return (await stat(await this.inside(path, named))).isDirectory();
  }

  /** The names in a folder, in a fixed order, so the same files always give the same digest. */
  private async list(path: string, named: string): Promise<{ real: string; entries: string[] }> {
    const real = await this.inside(path, named);
    if (!(await stat(real)).isDirectory())
      throw new AgentFilesError(`${this.show(named)} is not a folder.`);
    const entries = (await readdir(real)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { real, entries };
  }

  private tooMany(): never {
    throw new AgentFilesError(
      `Its instruction and skill files are too many to send: at most ${MAX_AGENT_FILES} files and ${MAX_AGENT_FILES_BYTES / 1024 / 1024} MB for one agent.`,
    );
  }
}
