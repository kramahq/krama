import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync, openSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { ApiError, createClient } from '@kramahq/sdk';
import type { Io } from '../cli.js';
import { fields, oneLine, table, usd } from './format.js';

export const DEFAULT_URL = 'http://127.0.0.1:4747';
const POLL_MS = 2000;

/** A bad command line: printed with the command's usage, exit code 2. */
export class UsageError extends Error {}
/** A failure the person can act on: printed on one line, exit code 1. */
export class Failure extends Error {}

type Client = ReturnType<typeof createClient>;
type Run = Awaited<ReturnType<Client['runs']['get']>>;
type CreateRunBody = Parameters<Client['runs']['create']>[0];
type Decision = Awaited<ReturnType<Client['decisions']['get']>>;

const CONNECTION = {
  url: { type: 'string' },
  token: { type: 'string' },
  home: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

const CONNECTION_HELP = `
Connection (all commands):
  --url <url>      the server (default ${DEFAULT_URL}, or KRAMA_URL)
  --token <t>      access token (or KRAMA_TOKEN; else the file <home>/token)
  --home <dir>     where the token file is (default ~/.krama, or KRAMA_HOME)
  --json           print the raw API response, for scripts
`;

interface Command {
  usage: string;
  summary: string;
  options?: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }>;
  exec(ctx: Ctx): Promise<number>;
}
interface Ctx {
  client: Client;
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  positionals: string[];
  io: Io;
  json: boolean;
}

/** Where to connect and with what token. Order: flag, then environment, then (for the token) the home folder file. */
export function resolveConnection(
  values: { url?: string | undefined; token?: string | undefined; home?: string | undefined },
  env: NodeJS.ProcessEnv,
  readText: (path: string) => string | undefined,
): { url: string; token: string } {
  const url = (values.url ?? env['KRAMA_URL'] ?? DEFAULT_URL).replace(/\/+$/, '');
  let token = values.token ?? env['KRAMA_TOKEN'];
  if (!token) {
    const home = resolve(values.home ?? env['KRAMA_HOME'] ?? join(homedir(), '.krama'));
    token = readText(join(home, 'token'))?.trim();
  }
  if (!token)
    throw new Failure(
      'No access token. Pass --token, set KRAMA_TOKEN, or run this where the server wrote <home>/token (see --home).',
    );
  return { url, token };
}

const readIfThere = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

function num(v: unknown, what: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (typeof v !== 'string' || v.trim() === '' || !Number.isFinite(n) || n < 0)
    throw new UsageError(`${what} must be a number of at least 0, got "${String(v)}"`);
  return n;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const runRow = (r: Run) => [
  r.id,
  r.status,
  r.pack.id,
  oneLine(r.title) + (r.pendingDecisions ? `  (${r.pendingDecisions} decision(s) waiting)` : ''),
];

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB'] as const;
export const humanSize = (n: number): string => {
  let v = n;
  let u = 0;
  while (v >= 1000 && u < SIZE_UNITS.length - 1) {
    v /= 1000;
    u++;
  }
  return `${u === 0 || v >= 10 ? Math.round(v) : v.toFixed(1)} ${SIZE_UNITS[u]}`;
};

/** A media type for the label an upload carries, from the extension; the server treats it as a label only. */
const MEDIA_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};
const mediaTypeOfFile = (path: string): string =>
  MEDIA_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';

interface LocalFile {
  path: string;
  name: string;
  size: number;
}

/** Every `--attach` path, checked before anything is uploaded: one that is missing or unreadable stops the command. */
function checkAttachments(paths: string[]): LocalFile[] {
  return paths.map((p) => {
    const path = resolve(p);
    let size: number;
    try {
      const s = statSync(path);
      if (!s.isFile()) throw new UsageError(`--attach "${p}" is not a file`);
      size = s.size;
      closeSync(openSync(path, 'r')); // readable?
    } catch (e) {
      if (e instanceof UsageError) throw e;
      const code = (e as NodeJS.ErrnoException).code;
      throw new UsageError(
        code === 'ENOENT'
          ? `--attach "${p}": no such file`
          : `--attach "${p}": cannot read it (${code ?? 'error'})`,
      );
    }
    if (size === 0) throw new UsageError(`--attach "${p}" is empty`);
    return { path, name: basename(path), size };
  });
}

const sha256Of = async (path: string): Promise<string> => {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
};

const printRun = (r: Run) =>
  fields([
    ['Run', r.id],
    ['Title', oneLine(r.title)],
    ['Status', r.status + (r.statusReason ? ` (${oneLine(r.statusReason)})` : '')],
    ['Pack', `${r.pack.id} ${r.pack.version}`],
    ['Project', r.projectId],
    ['Mode', r.mode],
    ['Budget', `${usd(r.budget.spent) ?? '$0.00'} of ${usd(r.budget.max)}`],
    ['Decisions', r.pendingDecisions ? `${r.pendingDecisions} waiting` : undefined],
    ['Created', r.createdAt],
    ['Ended', r.endedAt],
    ['Summary', r.summary ? oneLine(r.summary) : undefined],
  ]);

const SANDBOX_PLACES: Record<string, string> = {
  this_server: 'on this computer / the server',
  hosted_run: 'in a hosted sandbox of their own',
  hosted_shared: 'in a shared hosted sandbox',
  remote_runner: "on somebody's attached computer",
};

const COMMANDS: Record<string, Command> = {
  status: {
    usage: 'krama status',
    summary: 'Server health and version, active runs and pending decisions',
    async exec({ client, io, json }) {
      const [health, runs, decisions] = await Promise.all([
        client.health() as Promise<{ status: string; version?: string }>,
        client.runs.list({ limit: 200 }),
        client.decisions.list({ status: ['pending'], limit: 200 }),
      ]);
      // A run still has work ahead of it until it is in one of these.
      const over = new Set(['completed', 'failed', 'stopped', 'interrupted']);
      const active = runs.items.filter((r) => !over.has(r.status)).length;
      const pending = decisions.total ?? decisions.items.length;
      if (json)
        io.out(
          `${JSON.stringify({ health, activeRuns: active, pendingDecisions: pending }, null, 2)}\n`,
        );
      else
        io.out(
          `${fields([
            ['Server', `${health.status}${health.version ? ` (version ${health.version})` : ''}`],
            ['Active runs', String(active)],
            ['Pending decisions', String(pending)],
          ])}\n`,
        );
      return 0;
    },
  },
  packs: {
    usage: 'krama packs',
    summary: 'List installed packs',
    async exec({ client, io, json }) {
      const page = await client.packs.list();
      if (json) {
        io.out(`${JSON.stringify(page, null, 2)}\n`);
        return 0;
      }
      // The catalogue also lists the official packs nobody installed yet; this command is about what is installed.
      const installed = page.items.filter((p) => p.status !== 'available');
      const available = page.items.length - installed.length;
      if (installed.length === 0) io.out('No packs installed.\n');
      else
        io.out(
          `${table(
            ['ID', 'NAME', 'VERSION'],
            installed.map((p) => [p.id, p.name, p.version]),
          )}\n`,
        );
      if (available > 0)
        io.out(
          `${available === 1 ? '1 official pack is' : `${available} official packs are`} available to install from the Packs page.\n`,
        );
      return 0;
    },
  },
  sandbox: {
    usage: 'krama sandbox <pack> [auto|on|off]',
    summary: "Show or choose whether a pack's agents are sandboxed (auto, on, off)",
    async exec({ client, positionals, io, json }) {
      const [packId, setting] = positionals;
      if (!packId || positionals.length > 2)
        throw new UsageError('Give a pack id, and auto, on or off to change its setting');
      if (setting !== undefined && setting !== 'auto' && setting !== 'on' && setting !== 'off')
        throw new UsageError(`The setting is auto, on or off, got "${setting}"`);
      const view = setting
        ? await client.api.setPackSandbox({ params: { id: packId }, body: { setting } })
        : await client.api.getPackSandbox({ params: { id: packId } });
      if (json) {
        io.out(`${JSON.stringify(view, null, 2)}\n`);
        return 0;
      }
      io.out(
        `Sandbox of ${packId}: ${view.setting === 'auto' ? 'automatic' : view.setting}\n\n${table(
          ['AGENTS RUNNING', 'SANDBOXED', 'WHY'],
          view.resolves.map((r) => [
            SANDBOX_PLACES[r.where] ?? r.where,
            r.sandboxed ? 'yes' : 'no',
            r.reason,
          ]),
        )}\n`,
      );
      if (view.setting === 'off')
        io.out(
          '\nWarning: agents of this pack can use this computer and your logins like you can.\n',
        );
      if (setting) io.out('\nThis applies to runs started from now on.\n');
      return 0;
    },
  },
  run: {
    usage:
      'krama run <pack> [--input <text>] [--param k=v ...] [--attach <file> ...] [--project <id>]\n          [--budget <usd>] [--mode autopilot|review] [--watch]',
    summary: 'Start a run of a pack (--attach gives it a file, repeatable; --watch follows it)',
    options: {
      input: { type: 'string' },
      param: { type: 'string', multiple: true },
      project: { type: 'string' },
      budget: { type: 'string' },
      mode: { type: 'string' },
      watch: { type: 'boolean' },
      attach: { type: 'string', multiple: true },
    },
    async exec({ client, values, positionals, io, json }) {
      const packId = positionals[0];
      if (!packId || positionals.length > 1) throw new UsageError('Give exactly one pack id');
      const mode = str(values['mode']);
      if (mode !== undefined && mode !== 'autopilot' && mode !== 'review')
        throw new UsageError('--mode must be autopilot or review');
      const params: Record<string, string> = {};
      for (const p of strs(values['param'])) {
        const i = p.indexOf('=');
        if (i < 1) throw new UsageError(`--param needs k=v, got "${p}"`);
        params[p.slice(0, i)] = p.slice(i + 1);
      }
      const budget = num(values['budget'], '--budget');
      const text = str(values['input']);
      const project = str(values['project']);
      // A file that is missing is found before the first one is uploaded.
      const local = checkAttachments(strs(values['attach']));
      const attachments: string[] = [];
      for (const f of local) {
        const sha256 = await sha256Of(f.path);
        const a = await client.artifacts.upload(
          Readable.toWeb(createReadStream(f.path)) as ReadableStream<Uint8Array>,
          { filename: f.name, mediaType: mediaTypeOfFile(f.path), sha256 },
        );
        attachments.push(a.id);
        // With --json stdout stays one JSON document.
        (json ? io.err : io.out)(`Uploaded ${a.name} (${humanSize(a.size)})\n`);
      }
      const created = await client.runs.create({
        packId: packId as CreateRunBody['packId'],
        input: {
          ...(text !== undefined ? { text } : {}),
          ...(Object.keys(params).length ? { params } : {}),
          ...(attachments.length
            ? { attachments: attachments as NonNullable<CreateRunBody['input']['attachments']> }
            : {}),
        },
        ...(project ? { projectId: project as CreateRunBody['projectId'] } : {}),
        ...(budget !== undefined ? { budget: { max: budget } } : {}),
        ...(mode ? { mode } : {}),
      });
      if (values['watch']) return watch(client, created, io);
      io.out(
        json ? `${JSON.stringify(created, null, 2)}\n` : `Run ${created.id} ${created.status}\n`,
      );
      return 0;
    },
  },
  runs: {
    usage: 'krama runs [--status <s>]\nkrama runs show <id>',
    summary: 'List runs, or show one',
    options: { status: { type: 'string' } },
    async exec({ client, values, positionals, io, json }) {
      if (positionals[0] === 'show') {
        const id = positionals[1];
        if (!id || positionals.length > 2) throw new UsageError('Usage: krama runs show <id>');
        const r = await client.runs.get(id);
        if (json) {
          io.out(`${JSON.stringify(r, null, 2)}\n`);
          return 0;
        }
        io.out(`${printRun(r)}\n`);
        const files = r.input.attachments ?? [];
        if (files.length) {
          const found = await Promise.all(
            files.map((fid) => client.artifacts.get(fid).catch(() => undefined)),
          );
          io.out(
            `\nAttachments:\n${table(
              ['NAME', 'SIZE', 'TYPE', 'ID'],
              files.map((fid, i) => {
                const a = found[i];
                return a
                  ? [a.name, humanSize(a.size), a.mediaType, a.id]
                  : ['(gone)', '-', '-', fid];
              }),
            )}\n`,
          );
        }
        return 0;
      }
      if (positionals.length) throw new UsageError(`Unknown argument "${positionals[0]}"`);
      const status = str(values['status']);
      const page = await client.runs.list({
        ...(status ? { status: status.split(',') } : {}),
        limit: 100,
      });
      if (json) io.out(`${JSON.stringify(page, null, 2)}\n`);
      else if (page.items.length === 0) io.out('No runs.\n');
      else io.out(`${table(['ID', 'STATUS', 'PACK', 'TITLE'], page.items.map(runRow))}\n`);
      return 0;
    },
  },
  stop: runAction('stop', 'Stop a run'),
  pause: runAction('pause', 'Pause a run'),
  resume: runAction('resume', 'Resume a paused run'),
  inbox: {
    usage: 'krama inbox',
    summary: 'Decisions waiting for a person',
    async exec({ client, io, json }) {
      const page = await client.decisions.list({ status: ['pending'], limit: 100 });
      if (json) io.out(`${JSON.stringify(page, null, 2)}\n`);
      else if (page.items.length === 0) io.out('Nothing is waiting for you.\n');
      else
        io.out(
          `${table(
            ['ID', 'KIND', 'TITLE', 'RUN'],
            page.items.map((d: Decision) => [d.id, d.kind, oneLine(d.title), d.runId ?? '-']),
          )}\n`,
        );
      return 0;
    },
  },
  decide: {
    usage: 'krama decide <decisionId> <optionId> [--note <text>]',
    summary: 'Answer a pending decision',
    options: { note: { type: 'string' } },
    async exec({ client, values, positionals, io, json }) {
      const [id, optionId] = positionals;
      if (!id || !optionId || positionals.length > 2)
        throw new UsageError('Usage: krama decide <decisionId> <optionId> [--note <text>]');
      const note = str(values['note']);
      const d = await client.decisions.resolve(id, {
        optionId,
        ...(note !== undefined ? { input: note } : {}),
      });
      io.out(json ? `${JSON.stringify(d, null, 2)}\n` : `Decision ${d.id} ${d.status}\n`);
      return 0;
    },
  },
};

function runAction(action: 'stop' | 'pause' | 'resume', summary: string): Command {
  return {
    usage: `krama ${action} <runId>`,
    summary,
    async exec({ client, positionals, io, json }) {
      const id = positionals[0];
      if (!id || positionals.length > 1) throw new UsageError(`Usage: krama ${action} <runId>`);
      const r = await client.runs[action](id);
      io.out(json ? `${JSON.stringify(r, null, 2)}\n` : `Run ${r.id} ${r.status}\n`);
      return 0;
    },
  };
}

/** 0 completed, 3 a person is needed, 1 ended badly; -1 keep watching. */
function exitFor(status: string): number {
  if (status === 'completed') return 0;
  if (status === 'failed' || status === 'stopped' || status === 'interrupted') return 1;
  if (status === 'awaiting_decision' || status === 'blocked' || status === 'paused') return 3;
  return -1;
}

async function watch(client: Client, first: Run, io: Io): Promise<number> {
  const sleep = io.sleep ?? sleepReal;
  let run = first;
  io.out(`Run ${run.id} ${run.status}\n`);
  for (;;) {
    const code = exitFor(run.status);
    if (code !== -1) {
      if (code === 3)
        io.out(
          run.status === 'awaiting_decision'
            ? 'Waiting for a decision. See: krama inbox\n'
            : `Run is ${run.status}; it needs a person.\n`,
        );
      else if (code === 1 && run.statusReason) io.out(`${oneLine(run.statusReason)}\n`);
      return code;
    }
    await sleep(POLL_MS);
    const prev = run.status;
    run = await client.runs.get(run.id);
    if (run.status !== prev) io.out(`Run ${run.id} ${run.status}\n`);
  }
}

const MAIN_COMMANDS = Object.keys(COMMANDS);
export const isRemoteCommand = (c: string): boolean => MAIN_COMMANDS.includes(c);

export const remoteSummaries = (): [string, string][] =>
  Object.entries(COMMANDS).map(([name, c]) => [name, c.summary]);

/** Runs one client command and returns the exit code. */
export async function remoteCommand(name: string, argv: string[], io: Io): Promise<number> {
  const cmd = COMMANDS[name];
  if (!cmd) throw new UsageError(`Unknown command "${name}"`);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { ...CONNECTION, ...cmd.options } as NonNullable<ParseArgsConfig['options']>,
    });
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\n\n${commandHelp(name)}`);
    return 2;
  }
  const values = parsed.values as Ctx['values'];
  if (values['help']) {
    io.out(commandHelp(name));
    return 0;
  }
  try {
    const { url, token } = resolveConnection(
      {
        ...(str(values['url']) ? { url: str(values['url']) } : {}),
        ...(str(values['token']) ? { token: str(values['token']) } : {}),
        ...(str(values['home']) ? { home: str(values['home']) } : {}),
      },
      io.env ?? process.env,
      io.readFile ?? readIfThere,
    );
    const client = createClient({
      baseUrl: `${url}/api/v1`,
      token,
      ...(io.fetch ? { fetch: io.fetch } : {}),
    });
    return await cmd.exec({
      client,
      values,
      positionals: parsed.positionals,
      io,
      json: values['json'] === true,
    });
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`${e.message}\n\n${commandHelp(name)}`);
      return 2;
    }
    io.err(`${explain(e)}\n`);
    return 1;
  }
}

/** One line a person can act on. */
function explain(e: unknown): string {
  if (e instanceof Failure) return e.message;
  if (e instanceof ApiError) {
    if (e.status === 0)
      return `${e.message.replace('/api/v1', '')}. Is it running? Start it with: krama serve`;
    if (e.status === 401 || e.status === 403)
      return `The server rejected the access token (HTTP ${e.status}). Check --token, KRAMA_TOKEN or <home>/token.`;
    // A refused request names the fields at fault; without them "not valid" tells a person nothing.
    const fields = (e.problem?.errors ?? [])
      .map((x) => `${x.field}: ${oneLine(x.message)}`)
      .slice(0, 5);
    return `${oneLine(e.message)} (HTTP ${e.status})${fields.length ? `: ${fields.join('; ')}` : ''}`;
  }
  return e instanceof Error ? e.message : String(e);
}

export function commandHelp(name: string): string {
  const c = COMMANDS[name];
  if (!c) return '';
  const extra = c.options
    ? '\nFlags:\n' +
      Object.entries(c.options)
        .map(
          ([k, o]) =>
            `  --${k}${o.type === 'string' ? ' <value>' : ''}${o.multiple ? ' (repeatable)' : ''}`,
        )
        .join('\n') +
      '\n'
    : '';
  return `${c.usage}\n\n${c.summary}.\n${extra}${CONNECTION_HELP}`;
}
