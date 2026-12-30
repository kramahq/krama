import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { compareVersions } from '@kramahq/runner-protocol';
import { resolveDirectLaunch } from '../runtime/direct-launch.js';
import { agentEnv } from '../runtime/runtime.js';
import type { BackendDescriptor } from '../types.js';
import type { CommandRunner } from './exec.js';

/** One model, by the name the wrapper's `model` setting takes. */
export interface ListedModel {
  id: string;
  /** The provider's name for people. */
  name?: string;
  /** For a name that moves with the provider's releases (`sonnet`): the model it stands for today. */
  resolvesTo?: string;
}

/** The models a backend can use on this machine, as its provider lists them for the account the agents run with. */
export interface ModelsReport {
  items: ListedModel[];
  /** The model that `auto` is now, when the provider says. */
  default?: string;
  /** Why there is no list, or why the one here could not be asked for again. */
  problem?: { code: string; message: string };
  /** When the provider gave this list, or did not. */
  at: string;
}

/**
 * What an agent of a backend signs in with, for asking as that agent would: variables from credentials saved in Krama,
 * `none` when it would have nothing (several people use the server, so its login is nobody's), or `undefined` for what
 * the machine has.
 */
export type ModelCredentials = Record<string, string> | 'none' | undefined;

/** Longer than the wrapper gives its provider, so that it is the wrapper that says what took so long. */
const ASK_MS = 35_000;
/** How long a look at the machine is held up by it. The answer that comes later is in the next look. */
const PATIENCE_MS = 4_000;
/** New models come out every few weeks, and a person can ask again. */
const LIST_LASTS_MS = 60 * 60_000;
/** A provider that failed is asked again soon, but not each time somebody looks. */
const PROBLEM_LASTS_MS = 60_000;
/** An answer that stays the same until the wrapper or the account changes. */
const SETTLED = new Set(['unsupported', 'empty']);
/** A frame to the control plane has a limit, and OpenCode can list several hundred. */
const MAX_MODELS = 1000;
const MAX_ID = 200;

interface Kept {
  report: ModelsReport;
  asked: number;
  /** Which wrapper was asked, with which credentials (a digest). */
  as: string;
}

/**
 * Asks the wrappers which models their provider lists (`a2a-<name> models --json`), and remembers the answers. Asking
 * starts the provider's program for a second or two; it sends nothing to a model, so it costs nothing.
 */
export class ModelLists {
  private readonly kept = new Map<string, Kept>();
  private readonly asking = new Map<string, Promise<ModelsReport>>();

  constructor(
    private readonly o: {
      run: CommandRunner;
      env: NodeJS.ProcessEnv;
      platform: NodeJS.Platform;
      now: () => Date;
      patienceMs?: number;
    },
  ) {}

  /**
   * The models of a backend whose wrapper is there, or `undefined` for a wrapper that has no such command and for one that
   * is still being asked. Only with `fresh` is a slow provider waited for.
   *
   * @param scope keeps the answers of organisations apart that share this machine: each has its own credentials.
   */
  async of(
    d: BackendDescriptor,
    wrapper: { command: string; args: string[]; version?: string },
    ask: {
      credentials: ModelCredentials;
      signedIn: boolean | 'unknown';
      scope: string;
      fresh: boolean;
    },
  ): Promise<ModelsReport | undefined> {
    // An older wrapper does not know the command: it ignores the word and starts its server.
    const since = d.listsModels?.since;
    if (!since || !wrapper.version || compareVersions(wrapper.version, since) < 0) return undefined;

    const now = this.o.now();
    const signedOut = (message: string): ModelsReport => ({
      items: [],
      problem: { code: 'signed-out', message },
      at: now.toISOString(),
    });
    const { credentials, signedIn, scope, fresh } = ask;
    if (credentials === 'none')
      return signedOut(`No key for ${d.label} is saved under Credentials.`);
    if (!credentials && signedIn === false)
      return signedOut(`${d.label} is not signed in on this machine.`);

    const key = `${scope} ${d.id}`;
    const as = createHash('sha256')
      .update(JSON.stringify([wrapper.version, Object.entries(credentials ?? {}).sort()]))
      .digest('hex');
    const kept = this.kept.get(key);
    const mine = kept?.as === as ? kept : undefined;
    if (mine && !fresh) {
      const code = mine.report.problem?.code;
      const lasts = !code || SETTLED.has(code) ? LIST_LASTS_MS : PROBLEM_LASTS_MS;
      if (now.getTime() - mine.asked < lasts) return mine.report;
    }

    const job = `${key} ${as}`;
    let asking = this.asking.get(job);
    if (!asking) {
      asking = this.ask(d, wrapper, credentials ?? {})
        .then((said) => {
          // A provider that cannot be reached now has not taken its models away: the last list stays, with why.
          const report =
            said.problem && !SETTLED.has(said.problem.code) && mine?.report.items.length
              ? { ...mine.report, problem: said.problem }
              : said;
          this.kept.set(key, { report, asked: this.o.now().getTime(), as });
          return report;
        })
        .finally(() => this.asking.delete(job));
      this.asking.set(job, asking);
    }
    if (fresh) return asking;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enough = new Promise<ModelsReport | undefined>((resolve) => {
      timer = setTimeout(() => resolve(mine?.report), this.o.patienceMs ?? PATIENCE_MS);
    });
    return Promise.race([asking, enough]).finally(() => clearTimeout(timer));
  }

  private async ask(
    d: BackendDescriptor,
    wrapper: { command: string; args: string[] },
    credentials: Record<string, string>,
  ): Promise<ModelsReport> {
    const env = { ...agentEnv(d, this.o.env), ...credentials };
    const cmd = resolveDirectLaunch(
      { command: wrapper.command, args: [...wrapper.args, 'models', '--json'] },
      { platform: this.o.platform, env, execPath: 'node' },
    );
    // Not in the folder Krama was started in: a project there has settings of its own for these programs.
    const r = await this.o.run(cmd.command, cmd.args, { env, cwd: tmpdir(), timeoutMs: ASK_MS });
    const at = this.o.now().toISOString();
    const said = parseModels(r.stdout);
    if (!said)
      return {
        items: [],
        problem: {
          code: 'failed',
          message:
            r.code === 124 ? `${d.label} did not answer in time.` : `${d.label} did not answer.`,
        },
        at,
      };
    if ('problem' in said) {
      // The provider's words: they should not hold a key, and must not be passed on if they do.
      const message = Object.values(credentials)
        .filter((v) => v.length > 3)
        .reduce((text, v) => text.replaceAll(v, '[key]'), said.problem.message);
      return {
        items: [],
        problem: { code: said.problem.code, message: message.slice(0, 500) },
        at,
      };
    }
    return { ...said, at };
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_ID) : undefined;

/** Reads what `models --json` printed: `{ schema: 1, ok, models, default }`, or `{ ok: false, code, message }`. */
export function parseModels(
  stdout: string,
):
  | Pick<ModelsReport, 'items' | 'default'>
  | { problem: { code: string; message: string } }
  | undefined {
  const line = stdout.trim().split(/\r?\n/).at(-1);
  let said: unknown;
  try {
    said = JSON.parse(line ?? '');
  } catch {
    return undefined;
  }
  if (!isObj(said) || said['schema'] !== 1) return undefined;
  if (said['ok'] !== true)
    return {
      problem: {
        code: /^[a-z][a-z-]{0,31}$/.exec(String(said['code']))?.[0] ?? 'failed',
        message: text(said['message']) ? String(said['message']).trim() : 'It gave no reason.',
      },
    };
  if (!Array.isArray(said['models'])) return undefined;
  const items = said['models'].flatMap((m): ListedModel[] => {
    // A name that does not fit is left out: cut short it would be another model.
    if (!isObj(m) || typeof m['id'] !== 'string' || !m['id'].trim() || m['id'].length > MAX_ID)
      return [];
    const name = text(m['name']);
    const resolvesTo = text(m['resolvesTo']);
    return [
      {
        id: m['id'],
        ...(name && name !== m['id'] ? { name } : {}),
        ...(resolvesTo ? { resolvesTo } : {}),
      },
    ];
  });
  const def = text(said['default']);
  return { items: items.slice(0, MAX_MODELS), ...(def ? { default: def } : {}) };
}
