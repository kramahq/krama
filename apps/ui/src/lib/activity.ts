import type { ActivityItem } from '@kramahq/sdk';

/**
 * The Activity tab's rows. The feed records one item per event (a call, then its result, then a lifecycle line); a person
 * reads one row per action ("Read a file", "Ran a command", "Asked Writer to write"). This pairs a call with its result by
 * the `itemId` inside the recorded payload, folds a saved file or a question into the call that made it, and words each
 * row plainly. It has no React in it so it can be tested against the real shapes (see test/activity.test.ts).
 *
 * The payload is `item.data.raw`, a JSON string that the server cuts at about 2,000 characters, so it is read leniently:
 * a value is read up to where the text stops, and the row says when it was cut.
 */

export type ItemType = ActivityItem['type'];

export type EntryKind =
  'action' | 'thinking' | 'lifecycle' | 'message' | 'artifact' | 'decision' | 'status';

/** How an action stands: still going, finished, failed, or not known (a run that ended before its result came). */
export type EntryState = 'running' | 'done' | 'failed' | 'unknown';

export type EntryIcon =
  | 'read'
  | 'write'
  | 'command'
  | 'ask'
  | 'save'
  | 'question'
  | 'tool'
  | 'think'
  | 'life'
  | 'message'
  | 'status';

export interface Detail {
  /** What the block is: "Command", "Output", "Answer", "Path", "Reasoning". */
  label: string;
  text: string;
  /** The server cut the payload, so this is not all of it. */
  cut?: boolean;
  /** Written by the system (a command, a path, output) rather than by an agent in words. */
  mono?: boolean;
}

export interface Entry {
  /** Stable across new items arriving: the id of the item the row started from. */
  id: string;
  at: string;
  kind: EntryKind;
  /** The feed kinds this row stands for, so the kind filters keep working. A call and its result are both "tool_call". */
  types: Set<ItemType>;
  agent?: ActivityItem['agent'];
  /** The action in plain words, past tense when done ("Read a file"), present while running ("Reading a file"). */
  title: string;
  /** Which mark the row gets. */
  icon: EntryIcon;
  /** A single line of something the system wrote, shown in mono after the title (a command). */
  code?: string;
  /** A model or another measured value shown quietly after the title (lifecycle lines). */
  meta?: string;
  /** One line under the title: the start of the reasoning, or of an answer. */
  preview?: string;
  state: EntryState;
  /** Plumbing a person does not need: shown only with "technical steps". */
  technical: boolean;
  /** What opening the row shows. Empty: the row does not open (but the raw event still can). */
  details: Detail[];
  /** The tool as the feed names it, for an administrator. */
  tool?: string;
  /** From the call to its result, when both are known. */
  durationMs?: number;
  /** Every feed item behind this row, for the raw event. */
  items: ActivityItem[];
}

// ---- Reading a payload that may be cut off --------------------------------------------------------------------------

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
export const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/**
 * The string after `"key":"` in JSON text that may stop part-way, unescaped. `cut` is true when the text ends before the
 * string closes. Only a key that is not itself inside an escaped string matches, so a nested `\"key\"` is never read.
 */
export function readString(text: string, key: string): { value: string; cut: boolean } | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*"`).exec(text);
  if (!m) return undefined;
  let i = m.index + m[0].length;
  let out = '';
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') return { value: out, cut: false };
    if (c !== '\\') {
      out += c;
      i++;
      continue;
    }
    const n = text[i + 1];
    if (n === undefined) break;
    if (n === 'u') {
      const hex = text.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 6;
      continue;
    }
    out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[n] ?? n;
    i += 2;
  }
  return { value: out, cut: true };
}

interface Raw {
  obj?: Record<string, unknown> | undefined;
  text?: string | undefined;
  /** The payload is not valid JSON: the server cut it. */
  cut: boolean;
}

function rawOf(item: ActivityItem): Raw {
  const v = rec(item['data'])?.['raw'];
  if (typeof v === 'string') {
    try {
      return { obj: rec(JSON.parse(v)), text: v, cut: false };
    } catch {
      return { text: v, cut: true };
    }
  }
  return { obj: rec(v), cut: false };
}

const field = (raw: Raw, key: string): string | undefined =>
  raw.obj ? str(raw.obj[key]) : raw.text ? str(readString(raw.text, key)?.value) : undefined;

/** The raw payload as an object for showing: parsed when it parses, else the text as recorded. */
export function rawForDisplay(item: ActivityItem): string {
  const raw = rawOf(item);
  const { data, ...rest } = item;
  const d = rec(data);
  const shown = d ? { ...rest, data: { ...d, raw: raw.obj ?? raw.text ?? d['raw'] } } : rest;
  return JSON.stringify(shown, null, 2);
}

/** Lines a file reader numbered ("12\tthe line") without their numbers, when every line has one. */
function unnumber(text: string): string {
  const lines = text.split('\n');
  const filled = lines.filter((l) => l.trim() !== '');
  if (filled.length === 0 || !filled.every((l) => /^\s*\d+\t/.test(l))) return text;
  return lines.map((l) => l.replace(/^\s*\d+\t/, '')).join('\n');
}

/**
 * What a tool answered, readable: the words of an answer that came wrapped in JSON (`{"status":…,"text":"…"}`), other
 * JSON laid out, numbered file lines without their numbers. `answer` is true when it was an agent's words.
 */
export function readableOutput(
  output: string,
  cut: boolean,
): { text: string; cut: boolean; answer: boolean } {
  const t = output.trim();
  if (/^[[{]/.test(t)) {
    try {
      const v: unknown = JSON.parse(t);
      const words = str(rec(v)?.['text']);
      if (words) return { text: words.trim(), cut, answer: true };
      return { text: JSON.stringify(v, null, 2), cut, answer: false };
    } catch {
      // Cut off inside: the words can still be read up to where it stops.
      const words = t.startsWith('{') ? readString(t, 'text') : undefined;
      if (words?.value) return { text: words.value.trim(), cut: true, answer: true };
      return { text: t, cut: true, answer: false };
    }
  }
  return { text: unnumber(output).replace(/\s+$/, ''), cut, answer: false };
}

/** The first line of some text with words in it, without markdown marks, for a one-line preview. */
export function firstLine(text: string | undefined, max = 160): string | undefined {
  if (!text) return undefined;
  for (const line of text.split('\n')) {
    const t = line
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+\.\s+)/, '')
      .replace(/(\*\*|__|`)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (t) return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
  }
  return undefined;
}

// ---- Shell commands -------------------------------------------------------------------------------------------------

/**
 * What a shell command does, when that can be read safely from its first line: writing one file with a here-document
 * (`cat > f <<EOF`), or reading one file (`cat f`, alone). Anything else is "running a command".
 */
export function shellAction(command: string | undefined): {
  verb: 'write' | 'read' | 'run';
  file?: string;
} {
  const { verb, path } = shellTarget(command);
  return path ? { verb, file: baseName(path) } : { verb };
}

/** As `shellAction`, with the file as the command names it, folders included. */
function shellTarget(command: string | undefined): {
  verb: 'write' | 'read' | 'run';
  path?: string;
} {
  const lines = (command ?? '').trim().split('\n');
  const first = lines[0]!.trim();
  const doc = String.raw`<<-?\s*['"]?\w+['"]?`;
  const file = String.raw`([^\s<>;|&'"$*?]+)`;
  const write =
    new RegExp(String.raw`^cat\s*>{1,2}\s*${file}\s*${doc}\s*$`).exec(first) ??
    new RegExp(String.raw`^cat\s*${doc}\s*>{1,2}\s*${file}\s*$`).exec(first) ??
    new RegExp(String.raw`^tee\s+(?:-a\s+)?${file}\s*(?:>\s*/dev/null\s*)?${doc}\s*$`).exec(first);
  if (write) return { verb: 'write', path: write[1]! };
  const read = new RegExp(String.raw`^cat\s+${file}$`).exec(first);
  if (read && lines.length === 1) return { verb: 'read', path: read[1]! };
  return { verb: 'run' };
}

/** A file an agent wrote: who, when, and the path as recorded (absolute, or relative to where the agent worked). */
export interface AgentWrite {
  at: string;
  role: string;
  path: string;
}

/**
 * The writes the feed records with a path: a `file_change` event, or a shell command that writes one file with a
 * here-document and did not fail. Anything less certain is left out.
 */
export function agentWrites(items: readonly ActivityItem[]): AgentWrite[] {
  const failed = new Set<string>();
  for (const i of items) {
    if (i.type !== 'tool_result') continue;
    const raw = rawOf(i);
    const id = field(raw, 'itemId');
    if (id && readResult(i, raw).failed) failed.add(id);
  }
  const out: AgentWrite[] = [];
  for (const i of items) {
    const role = i.agent?.role;
    if (!role || i.isError) continue;
    if (i.type === 'status') {
      const raw = rawOf(i);
      if (field(raw, 'kind') !== 'file_change') continue;
      const changes = raw.obj?.['changes'];
      if (!Array.isArray(changes)) continue;
      for (const c of changes) {
        const path = str(rec(c)?.['path']);
        if (path) out.push({ at: i.at, role, path });
      }
    } else if (i.type === 'tool_call') {
      const raw = rawOf(i);
      const call = readCall(i, raw);
      if (call.tool && call.tool !== 'Bash') continue;
      const act = shellTarget(call.command?.value);
      if (act.verb !== 'write' || !act.path) continue;
      const id = field(raw, 'itemId');
      if (id && failed.has(id)) continue;
      out.push({ at: i.at, role, path: act.path });
    }
  }
  return out;
}

// ---- Words for an action --------------------------------------------------------------------------------------------

/** [past, present] for tools known by name. Present is used while the call has no result yet. */
const WORDS: Record<string, [string, string]> = {
  get_run: ['Checked the run status', 'Checking the run status'],
  query_agents: ['Looked at who is on the team', 'Looking at who is on the team'],
  record_phase_outcome: ['Recorded how a step went', 'Recording how a step went'],
  get_budget: ['Checked the budget', 'Checking the budget'],
  get_artifact: ['Opened a saved file', 'Opening a saved file'],
  set_plan: ['Planned the work', 'Planning the work'],
  request_decision: ['Asked you a question', 'Asking you a question'],
  schedule_create: ['Set up a schedule', 'Setting up a schedule'],
  schedule_list: ['Looked at the schedules', 'Looking at the schedules'],
  schedule_cancel: ['Cancelled a schedule', 'Cancelling a schedule'],
  sleep_until: ['Went to sleep', 'Going to sleep'],
  tell_person: ['Sent you a note', 'Sending you a note'],
  delegate_to_agent: ['Handed a task to a teammate', 'Handing a task to a teammate'],
  task_result: ['Checked on a task', 'Checking on a task'],
  task_cancel: ['Stopped a task', 'Stopping a task'],
  Glob: ['Looked for files', 'Looking for files'],
  Grep: ['Searched the files', 'Searching the files'],
  WebSearch: ['Searched the web', 'Searching the web'],
  WebFetch: ['Read a web page', 'Reading a web page'],
  TodoWrite: ['Updated its to-do list', 'Updating its to-do list'],
  Task: ['Worked with a helper', 'Working with a helper'],
};

/** Tools that read or change one file: [past, present], said with the file's name when it is known. */
const FILE_WORDS: Record<string, [string, string]> = {
  Read: ['Read', 'Reading'],
  Write: ['Wrote', 'Writing'],
  Edit: ['Edited', 'Editing'],
  MultiEdit: ['Edited', 'Editing'],
  NotebookEdit: ['Edited', 'Editing'],
};

/** Calls that are an agent's own plumbing. */
const TECHNICAL_TOOLS = new Set(['ToolSearch']);

const titleCase = (s: string): string =>
  s
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());

const FILE_KEYS = ['file_path', 'path', 'notebook_path', 'filename'];

interface Call {
  tool?: string | undefined;
  server?: string | undefined;
  toolKind?: string | undefined;
  command?: { value: string; cut: boolean } | undefined;
  file?: string | undefined;
  delegation: boolean;
}

function readCall(item: ActivityItem, raw: Raw): Call {
  let tool = field(raw, 'tool') ?? item.toolName;
  let server = field(raw, 'server');
  const mcp = tool ? /^mcp__(.+?)__(.+)$/.exec(tool) : null;
  if (mcp) {
    server ??= mcp[1];
    tool = mcp[2];
  }
  const input = rec(raw.obj?.['input']);
  const file =
    FILE_KEYS.map((k) => str(input?.[k])).find(Boolean) ??
    (raw.text && !raw.obj
      ? FILE_KEYS.map((k) => str(readString(raw.text!, k)?.value)).find(Boolean)
      : undefined);
  const cmd = raw.obj
    ? str(raw.obj['command']) !== undefined
      ? { value: raw.obj['command'] as string, cut: false }
      : str(input?.['command'])
        ? { value: input!['command'] as string, cut: false }
        : undefined
    : raw.text
      ? readString(raw.text, 'command')
      : undefined;
  return {
    tool,
    server,
    toolKind: field(raw, 'toolKind'),
    command: cmd,
    file,
    delegation:
      raw.obj?.['delegation'] === true || (!raw.obj && /"delegation":true/.test(raw.text ?? '')),
  };
}

interface Result {
  item: ActivityItem;
  output?: { text: string; cut: boolean; answer: boolean } | undefined;
  failed: boolean;
  /** "File created successfully at: <path>": the path a write went to. */
  wrotePath?: string | undefined;
  /** A saved file's name, from `store_artifact`'s answer. */
  savedName?: string | undefined;
}

function readResult(item: ActivityItem, raw: Raw): Result {
  let output: Result['output'];
  const o = raw.obj?.['output'];
  if (typeof o === 'string') output = readableOutput(o, false);
  else if (o !== undefined && o !== null) output = readableOutput(JSON.stringify(o), false);
  else if (raw.text) {
    const s = readString(raw.text, 'output');
    if (s) output = readableOutput(s.value, s.cut);
  } else if (item.text && item.text !== 'tool result') output = readableOutput(item.text, false);
  const status = field(raw, 'status');
  const failed =
    item.isError === true ||
    raw.obj?.['is_error'] === true ||
    raw.obj?.['isError'] === true ||
    (status !== undefined && /^(failed|error|errored)$/i.test(status));
  const wrote = output && /^File (?:created|written|updated)[^:]*at:\s*(\S+)/i.exec(output.text);
  let savedName: string | undefined;
  if (typeof o === 'string') {
    try {
      savedName = str(rec(JSON.parse(o))?.['name']);
    } catch {
      savedName = undefined;
    }
  }
  return { item, output, failed, wrotePath: wrote?.[1], savedName };
}

const isLifecycle = (
  item: ActivityItem,
  raw: Raw,
): 'started' | 'finished' | 'error' | undefined => {
  const ev = field(raw, 'eventType');
  const name = field(raw, 'name') ?? item.text;
  const state = field(raw, 'state');
  if (ev === 'agent_started' || item.text === 'agent started') return 'started';
  if (ev === 'agent_finished' || item.text === 'agent finished') return 'finished';
  if (ev === 'agent_error' || item.text === 'agent error') return 'error';
  if (name && /lifecycle/.test(name) && state) {
    if (state === 'started') return 'started';
    if (state === 'finished') return 'finished';
    if (/^(error|failed)$/.test(state)) return 'error';
  }
  return undefined;
};

/** Words for a call, given how it stands and (once known) its result. */
function words(
  call: Call,
  result: Result | undefined,
  running: boolean,
): { title: string; code?: string; icon: EntryIcon; technical: boolean } {
  const tense = (w: [string, string]) => (running ? w[1] : w[0]);
  const { tool } = call;
  if (tool === 'Bash' || (!tool && (call.toolKind === 'shell' || call.command))) {
    const code = call.command ? { code: call.command.value.trim().split('\n')[0]! } : {};
    const act = shellAction(call.command?.value);
    if (act.verb === 'write' && act.file)
      return {
        title: `${running ? 'Writing' : 'Wrote'} ${act.file}`,
        ...code,
        icon: 'write',
        technical: false,
      };
    if (act.verb === 'read' && act.file)
      return {
        title: `${running ? 'Reading' : 'Read'} ${act.file}`,
        ...code,
        icon: 'read',
        technical: false,
      };
    return {
      title: running ? 'Running a command' : 'Ran a command',
      ...code,
      icon: 'command',
      technical: false,
    };
  }
  if (!tool)
    return { title: running ? 'Using a tool' : 'Used a tool', icon: 'tool', technical: false };
  // The note itself is its own row (a message); the call that sent it is plumbing.
  if (tool === 'tell_person')
    return { title: tense(WORDS[tool]!), icon: 'message', technical: true };
  if (TECHNICAL_TOOLS.has(tool))
    return {
      title: running ? 'Loading its tools' : 'Loaded its tools',
      icon: 'tool',
      technical: true,
    };
  const subagent =
    call.server === 'a2a-subagents' || call.toolKind === 'a2a_subagent' || call.delegation;
  if (subagent && tool.includes('__')) {
    const [name = '', skill = ''] = tool.split('__');
    const who = titleCase(name);
    const what = skill.replace(/[_-]+/g, ' ').trim();
    return {
      title: `${running ? 'Asking' : 'Asked'} ${who}${what ? ` to ${what}` : ' for help'}`,
      icon: 'ask',
      technical: false,
    };
  }
  if (subagent && tool === 'task_reply')
    return {
      title: running ? 'Answering a teammate' : 'Answered a teammate',
      icon: 'ask',
      technical: false,
    };
  if (tool === 'delegate_to_agent')
    return { title: tense(WORDS[tool]!), icon: 'ask', technical: false };
  if (tool === 'store_artifact') {
    const name = result?.savedName;
    return {
      title: running ? 'Saving a file' : name ? `Saved ${name}` : 'Saved a file',
      icon: 'save',
      technical: false,
    };
  }
  if (tool === 'request_decision')
    return { title: tense(WORDS[tool]!), icon: 'question', technical: false };
  const fw = FILE_WORDS[tool];
  if (fw) {
    const file = call.file
      ? baseName(call.file)
      : result?.wrotePath
        ? baseName(result.wrotePath)
        : undefined;
    return {
      title: `${tense(fw)} ${file ?? 'a file'}`,
      icon: tool === 'Read' ? 'read' : 'write',
      technical: false,
    };
  }
  const w = WORDS[tool];
  if (w) return { title: tense(w), icon: 'tool', technical: false };
  return { title: running ? 'Using' : 'Used', code: tool, icon: 'tool', technical: false };
}

// ---- Building the rows ----------------------------------------------------------------------------------------------

/** A message up to this long, on one line, is shown whole as its row's title. */
const SHORT_MESSAGE = 240;

/** How long apart two items may be and still be one action (a saved file and the call that saved it). */
const FOLD_MS = 60_000;

export interface EntryOptions {
  /** The run has ended: a call with no result is not shown as still going. */
  ended?: boolean;
}

/**
 * The feed as rows a person reads, in the order the feed has them. A result that arrives before or after its call joins
 * it; a result nobody called (a worker's file write) joins the write it belongs to, or stands alone.
 */
export function buildEntries(items: readonly ActivityItem[], opts: EntryOptions = {}): Entry[] {
  const raws = new Map<string, Raw>();
  const rawFor = (i: ActivityItem): Raw => {
    let r = raws.get(i.id);
    if (!r) {
      r = rawOf(i);
      raws.set(i.id, r);
    }
    return r;
  };
  const callIds = new Set<string>();
  for (const i of items)
    if (i.type === 'tool_call') {
      const id = field(rawFor(i), 'itemId');
      if (id) callIds.add(id);
    }

  const out: Entry[] = [];
  const byCall = new Map<string, { entry: Entry; call: Call }>();
  /** Results that came before their call. */
  const early = new Map<string, ActivityItem>();
  const role = (i: ActivityItem) => i.agent?.role ?? '';

  const applyResult = (entry: Entry, call: Call | undefined, r: Result) => {
    entry.items.push(r.item);
    entry.types.add('tool_result');
    entry.state = r.failed ? 'failed' : 'done';
    const ms = Date.parse(r.item.at) - Date.parse(entry.at);
    if (r.item.durationMs !== undefined) entry.durationMs = r.item.durationMs;
    else if (ms >= 0) entry.durationMs = ms;
    if (call) {
      const w = words(call, r, false);
      entry.title = w.title;
      entry.icon = w.icon;
      if (w.code !== undefined) entry.code = w.code;
    }
    if (r.output && r.output.text) {
      const agentWords = r.output.answer;
      entry.details = entry.details.filter((d) => d.label !== 'Output' && d.label !== 'Answer');
      entry.details.push({
        label: agentWords ? 'Answer' : r.failed ? 'Error' : 'Output',
        text: r.output.text,
        cut: r.output.cut,
        mono: !agentWords,
      });
      // A reader sees which file it was from its first line; an answer from its first words.
      if (agentWords || r.failed || entry.icon === 'read') entry.preview = firstLine(r.output.text);
    }
    if (r.wrotePath && !entry.details.some((d) => d.label === 'Path'))
      entry.details.unshift({ label: 'Path', text: r.wrotePath, mono: true });
  };

  const addCall = (item: ActivityItem) => {
    const raw = rawFor(item);
    const call = readCall(item, raw);
    const itemId = field(raw, 'itemId');
    const w = words(call, undefined, !opts.ended);
    const entry: Entry = {
      id: item.id,
      at: item.at,
      kind: 'action',
      types: new Set<ItemType>(['tool_call']),
      ...(item.agent ? { agent: item.agent } : {}),
      title: w.title,
      icon: w.icon,
      ...(w.code !== undefined ? { code: w.code } : {}),
      state: opts.ended ? 'unknown' : 'running',
      technical: w.technical,
      details: [],
      ...(call.tool ? { tool: call.tool } : {}),
      ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
      items: [item],
    };
    if (call.command)
      entry.details.push({
        label: 'Command',
        text: call.command.value.trim(),
        cut: call.command.cut,
        mono: true,
      });
    if (call.file) entry.details.push({ label: 'Path', text: call.file, mono: true });
    if (item.isError) entry.state = 'failed';
    out.push(entry);
    if (itemId) {
      byCall.set(itemId, { entry, call });
      const r = early.get(itemId);
      if (r) {
        early.delete(itemId);
        applyResult(entry, call, readResult(r, rawFor(r)));
      }
    }
  };

  const lastOpen = (pred: (e: Entry) => boolean, at: string): Entry | undefined => {
    for (let k = out.length - 1; k >= 0; k--) {
      const e = out[k]!;
      if (Date.parse(at) - Date.parse(e.at) > FOLD_MS) return undefined;
      if (pred(e)) return e;
    }
    return undefined;
  };

  for (const item of items) {
    const raw = rawFor(item);
    switch (item.type) {
      case 'tool_call':
        addCall(item);
        break;
      case 'tool_result': {
        const itemId = field(raw, 'itemId');
        const hit = itemId ? byCall.get(itemId) : undefined;
        if (hit) {
          applyResult(hit.entry, hit.call, readResult(item, raw));
          break;
        }
        if (itemId && callIds.has(itemId)) {
          early.set(itemId, item);
          break;
        }
        // Nobody called it: a worker's file write reports its result this way.
        const r = readResult(item, raw);
        const write = lastOpen(
          (e) =>
            e.kind === 'action' &&
            e.types.has('status') &&
            !e.types.has('tool_result') &&
            (e.agent?.role ?? '') === role(item),
          item.at,
        );
        if (write) {
          applyResult(write, undefined, r);
          break;
        }
        const entry: Entry = {
          id: item.id,
          at: item.at,
          kind: 'action',
          types: new Set<ItemType>(['tool_call']),
          ...(item.agent ? { agent: item.agent } : {}),
          title: r.wrotePath ? `Wrote ${baseName(r.wrotePath)}` : 'Got a result',
          icon: r.wrotePath ? 'write' : 'tool',
          state: 'done',
          technical: false,
          details: [],
          ...(item.toolName ? { tool: item.toolName } : {}),
          items: [],
        };
        if (item.toolName && !r.wrotePath) {
          entry.title = 'Got a result from';
          entry.code = item.toolName;
        }
        applyResult(entry, undefined, r);
        delete entry.durationMs;
        out.push(entry);
        break;
      }
      case 'thinking': {
        const text = (item.text ?? field(raw, 'content') ?? '').trim();
        out.push({
          id: item.id,
          at: item.at,
          kind: 'thinking',
          types: new Set<ItemType>(['thinking']),
          ...(item.agent ? { agent: item.agent } : {}),
          title: 'Thinking',
          icon: 'think',
          ...(text ? { preview: firstLine(text) } : {}),
          state: 'done',
          // Reasoning with no words in it tells nobody anything.
          technical: !text,
          details: text ? [{ label: 'Reasoning', text }] : [],
          items: [item],
        });
        break;
      }
      case 'status': {
        const life = isLifecycle(item, raw);
        const ev = field(raw, 'eventType');
        if (ev === 'decision' || item.text === 'decision') {
          const changes = Array.isArray(raw.obj?.['changes'])
            ? (raw.obj!['changes'] as unknown[]).map(rec).filter(Boolean)
            : [];
          const paths = changes
            .map((c) => ({ path: str(c!['path']), kind: str(c!['kind']) }))
            .filter((c): c is { path: string; kind: string | undefined } => !!c.path);
          const kind = field(raw, 'kind');
          if (paths.length || kind === 'file_change') {
            const verb = (k: string | undefined) =>
              k && /delete|remove/i.test(k)
                ? 'Deleted'
                : k && /edit|modif|update/i.test(k)
                  ? 'Edited'
                  : 'Wrote';
            const names = [...new Set(paths.map((p) => baseName(p.path)))];
            out.push({
              id: item.id,
              at: item.at,
              kind: 'action',
              types: new Set<ItemType>(['tool_call', 'status']),
              ...(item.agent ? { agent: item.agent } : {}),
              icon: 'write',
              title: names.length
                ? `${verb(paths[0]!.kind)} ${names[0]}${names.length > 1 ? ` and ${names.length - 1} more` : ''}`
                : 'Changed files',
              state: 'done',
              technical: false,
              details: paths.length
                ? [
                    {
                      label: paths.length > 1 ? 'Paths' : 'Path',
                      text: paths.map((p) => p.path).join('\n'),
                      mono: true,
                    },
                  ]
                : [],
              items: [item],
            });
            break;
          }
          out.push({
            id: item.id,
            at: item.at,
            kind: 'status',
            types: new Set<ItemType>(['status']),
            ...(item.agent ? { agent: item.agent } : {}),
            title: 'Asked to go on',
            icon: 'status',
            state: 'done',
            technical: false,
            details: [],
            items: [item],
          });
          break;
        }
        if (life) {
          const model = field(raw, 'model');
          out.push({
            id: item.id,
            at: item.at,
            kind: 'lifecycle',
            types: new Set<ItemType>(['status']),
            ...(item.agent ? { agent: item.agent } : {}),
            icon: 'life',
            title:
              life === 'started'
                ? 'Started'
                : life === 'finished'
                  ? 'Finished'
                  : 'Stopped with a problem',
            ...(life === 'started' && model ? { meta: model } : {}),
            state: life === 'error' ? 'failed' : 'done',
            technical: life !== 'error',
            details: [],
            items: [item],
          });
          break;
        }
        const text = item.text?.trim();
        out.push({
          id: item.id,
          at: item.at,
          kind: 'status',
          types: new Set<ItemType>(['status']),
          ...(item.agent ? { agent: item.agent } : {}),
          title: text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Status',
          icon: 'status',
          state: item.isError ? 'failed' : 'done',
          technical: !text,
          details: [],
          items: [item],
        });
        break;
      }
      case 'artifact': {
        const name = item.text?.trim();
        const saver = lastOpen(
          (e) =>
            e.tool === 'store_artifact' &&
            !e.types.has('artifact') &&
            (!name ||
              !e.title.startsWith('Saved ') ||
              e.title === `Saved ${name}` ||
              e.title === 'Saved a file'),
          item.at,
        );
        if (saver) {
          saver.types.add('artifact');
          saver.items.push(item);
          if (name && (saver.state === 'running' || saver.title === 'Saved a file'))
            saver.title = saver.state === 'running' ? `Saving ${name}` : `Saved ${name}`;
          break;
        }
        out.push({
          id: item.id,
          at: item.at,
          kind: 'artifact',
          types: new Set<ItemType>(['artifact']),
          ...(item.agent ? { agent: item.agent } : {}),
          title: name ? `Saved ${name}` : 'Saved a file',
          icon: 'save',
          state: 'done',
          technical: false,
          details: [],
          items: [item],
        });
        break;
      }
      case 'decision': {
        const title = item.text?.trim();
        const asker = lastOpen(
          (e) => e.tool === 'request_decision' && !e.types.has('decision'),
          item.at,
        );
        if (asker) {
          asker.types.add('decision');
          asker.items.push(item);
          if (title) asker.preview = title;
          break;
        }
        out.push({
          id: item.id,
          at: item.at,
          kind: 'decision',
          types: new Set<ItemType>(['decision']),
          ...(item.agent ? { agent: item.agent } : {}),
          title: 'Asked you a question',
          icon: 'question',
          ...(title ? { preview: title } : {}),
          state: 'done',
          technical: false,
          details: [],
          items: [item],
        });
        break;
      }
      case 'message': {
        const text = item.text?.trim();
        // A short note (the lead telling the person how it is going) is the row itself, read whole on any screen.
        const short = !!text && text.length <= SHORT_MESSAGE && !text.includes('\n');
        out.push({
          id: item.id,
          at: item.at,
          kind: 'message',
          types: new Set<ItemType>(['message']),
          ...(item.agent ? { agent: item.agent } : {}),
          title: short ? text : 'Said',
          icon: 'message',
          ...(text && !short ? { preview: firstLine(text) } : {}),
          state: 'done',
          technical: !text,
          details: text && !short ? [{ label: 'Message', text }] : [],
          items: [item],
        });
        break;
      }
      default:
        break;
    }
  }
  // A result whose call never arrived still says what came back.
  for (const r of early.values()) {
    const res = readResult(r, rawFor(r));
    const entry: Entry = {
      id: r.id,
      at: r.at,
      kind: 'action',
      types: new Set<ItemType>(['tool_call']),
      ...(r.agent ? { agent: r.agent } : {}),
      title: 'Got a result',
      icon: 'tool',
      state: 'done',
      technical: false,
      details: [],
      items: [],
    };
    applyResult(entry, undefined, res);
    delete entry.durationMs;
    out.push(entry);
  }
  return out;
}

/** Whether a row passes the kind filters (none chosen: all) and the technical switch. */
export function entryShown(e: Entry, kinds: ReadonlySet<ItemType>, technical: boolean): boolean {
  if (e.technical && !technical) return false;
  if (kinds.size === 0) return true;
  for (const t of e.types) if (kinds.has(t === 'tool_result' ? 'tool_call' : t)) return true;
  return false;
}
