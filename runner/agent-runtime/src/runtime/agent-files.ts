import { access, chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  AGENT_FILES_DIR,
  agentFiles,
  namedAgentFiles,
  type AgentFile,
} from '@kramahq/runner-protocol';

/**
 * Writes the files an agent brought with its bundle next to its config, in place of what an earlier start left there. The
 * files come from the control plane: every path is checked before anything is written, and one that would leave the folder
 * is refused. Rejects with a plain message.
 */
export async function writeAgentFiles(
  configDir: string,
  given: readonly AgentFile[],
): Promise<void> {
  const parsed = agentFiles.safeParse(given);
  if (!parsed.success)
    throw new Error(
      `its files cannot be used: ${parsed.error.issues[0]?.message ?? 'they are not readable'}`,
    );
  const dir = join(configDir, AGENT_FILES_DIR);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  for (const f of parsed.data) {
    const path = join(dir, ...f.path.split('/'));
    try {
      await mkdir(dirname(path), { recursive: true });
      // `wx`: two names this system cannot tell apart must not become one file without anybody noticing.
      await writeFile(path, Buffer.from(f.data, 'base64'), { flag: 'wx', mode: 0o600 });
      if (f.executable) await chmod(path, 0o700);
    } catch (e) {
      // The system's own words hold where this is on the machine, which is not the server's business.
      throw new Error(
        `its file ${f.path} could not be written on this machine (${(e as NodeJS.ErrnoException).code ?? 'unknown error'})`,
        { cause: e },
      );
    }
  }
}

/**
 * The instruction and skill files a config names that are not on this machine. A wrapper only logs a missing file and goes
 * on, so an agent would work without its instructions and nobody would know. By name only: the message goes to a run, and
 * where this machine keeps an agent's source is not a run's business.
 */
export async function missingAgentFiles(
  config: Record<string, unknown>,
  configDir: string,
): Promise<string[]> {
  const { instructions, skills } = namedAgentFiles(config);
  const wanted = [
    ...(instructions ? [{ name: basename(instructions), at: instructions }] : []),
    ...skills.map((s) => ({ name: `${basename(s)}/SKILL.md`, at: join(s, 'SKILL.md') })),
  ];
  const found = await Promise.all(
    wanted.map((f) =>
      access(resolve(configDir, f.at)).then(
        () => true,
        () => false,
      ),
    ),
  );
  return wanted.filter((_, i) => !found[i]).map((f) => f.name);
}
