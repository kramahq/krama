import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { Host } from './host.js';
import type { Printer } from './output.js';
import { defaultsPrompter, type Prompter } from './prompts.js';

/** The answers, which `connect` writes into the policy file through `LocalTrust.writePolicy` (M13.3c). */
export interface PolicyAnswers {
  acceptUnattended: boolean;
  workspaceRoots: string[];
  keepAwake: boolean;
}

/** Answers given on the command line, which skip the questions they answer. */
export interface PolicyFlags {
  allowUnattended?: boolean | undefined;
  folders?: readonly string[] | undefined;
  keepAwake?: boolean | undefined;
  /** Take every default without asking (`--yes`, or no terminal). */
  yes?: boolean | undefined;
}

const expandHome = (p: string, home: string) =>
  p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? resolve(home, p.slice(2)) : p;

/** Folders that exist, made absolute; the ones that do not are reported and left out. */
async function existingFolders(
  raw: readonly string[],
  home: string,
  p: Printer,
): Promise<string[]> {
  const found: string[] = [];
  for (const r of raw) {
    const dir = resolve(home, expandHome(r.trim(), home));
    try {
      if ((await stat(dir)).isDirectory()) found.push(dir);
      else p.say(`Skipping ${dir}: it is not a folder.`);
    } catch {
      p.say(`Skipping ${dir}: it does not exist.`);
    }
  }
  return [...new Set(found)];
}

/**
 * The questions only the person at this machine can answer (ADR-0035): take unattended runs, which folders agents may work
 * in, keep the machine awake during a run. The answers become the local policy, which the control plane cannot change.
 * Without a terminal (or with `--yes`) each question takes its default, or the flag that answers it.
 */
export async function askPolicy(
  host: Pick<Host, 'home' | 'interactive' | 'prompter'>,
  p: Printer,
  flags: PolicyFlags,
  existing?: PolicyAnswers,
): Promise<PolicyAnswers> {
  const base: PolicyAnswers = existing ?? {
    acceptUnattended: false,
    workspaceRoots: [host.home],
    keepAwake: true,
  };
  const ask: Prompter = flags.yes || !host.interactive ? defaultsPrompter : host.prompter;
  const asking = ask !== defaultsPrompter;
  if (asking) {
    p.say();
    p.say(
      'A few questions about this computer. You can change the answers later by running connect again.',
    );
  }

  const acceptUnattended =
    flags.allowUnattended ??
    (await ask.confirm(
      'Let Krama run agents here when nobody is at the computer (scheduled runs)? Only work you approved here will run.',
      base.acceptUnattended,
    ));

  let workspaceRoots: string[];
  if (flags.folders?.length) workspaceRoots = await existingFolders(flags.folders, host.home, p);
  else {
    const shown = base.workspaceRoots.join(', ');
    const answer = await ask.ask(
      `Which folders may agents work in? Separate several with commas. Press Enter for ${shown}: `,
      '',
    );
    workspaceRoots = answer
      ? await existingFolders(answer.split(','), host.home, p)
      : [...base.workspaceRoots];
  }
  if (!workspaceRoots.length) {
    p.say(`No usable folder was given, so agents may work in ${host.home}.`);
    workspaceRoots = [host.home];
  }

  const keepAwake =
    flags.keepAwake ??
    (await ask.confirm('Keep this computer awake while a run is in progress?', base.keepAwake));

  return {
    acceptUnattended,
    workspaceRoots: workspaceRoots.map((r) => (isAbsolute(r) ? r : resolve(r))),
    keepAwake,
  };
}
