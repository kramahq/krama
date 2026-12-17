import type { Decision, Pack, Run } from '@kramahq/contract';
import type { ActivityItem } from '@kramahq/sdk';
import { shellAction } from './activity';

/**
 * The Live view's story of a run. This turns what the platform recorded (a run, its team, its activity feed and its
 * decisions) into an ordered list of "beats", each one thing a person would say happened ("Lead asks Writer ..."), and
 * the state of every agent after each beat. It has no React in it so it can be tested against real shapes.
 *
 * What the real feed holds (see test/stage-fixtures.ts): the tool, its server and the agent lifecycle are inside
 * `item.data.raw`, a JSON string that the server cuts off at about 2,000 characters, so it is read leniently. A tool
 * call's input is not recorded at all, so the words of a request to another agent are not known.
 */

export const YOU = 'you';

export type AgentState = 'idle' | 'working' | 'waiting' | 'sleeping' | 'failed' | 'done';
export type BeatKind =
  | 'plan'
  | 'ask'
  | 'work'
  | 'handback'
  | 'need_you'
  | 'you_answered'
  | 'you_asked'
  | 'sleep'
  | 'wake'
  | 'done'
  | 'failed'
  | 'note';

export interface Beat {
  id: string;
  at: string;
  from: string;
  to?: string;
  kind: BeatKind;
  caption: string;
  /** What the speaker says, for the speech bubble: the body of the caption, without its lead-in. */
  say?: string;
  /** Activity item ids (or the decision id) this beat was made from. */
  itemIds: string[];
  /** For `sleep`: when the run is due to wake, when known. */
  until?: string;
}

export interface TeamMember {
  id: string;
  role: string;
  label: string;
  lead: boolean;
  backend?: string | undefined;
  model?: string | undefined;
  description?: string | undefined;
}

export type States = Record<string, AgentState>;

export interface StageModel {
  /** The lead first, then the others in the order they joined. */
  agents: TeamMember[];
  /** Pairs that get a line: the lead to everyone and to You, and any two workers that exchanged a message. */
  links: [string, string][];
  beats: Beat[];
  /** `states[i]` is how every agent stood after `beats[i]`; the last one is how things stand now. */
  states: States[];
  /** How things stand when there is nothing to show yet. */
  initial: States;
  /** True when the team came from the activity alone, not from the pack. */
  teamDerived: boolean;
}

export interface StageInput {
  run: Run;
  /** Who is on the team, from the pack. Leave out when unknown: the team is then read from the activity. */
  team?: readonly TeamMember[] | undefined;
  items: readonly ActivityItem[];
  decisions?: readonly Decision[] | undefined;
}

// ---- Small helpers --------------------------------------------------------------------------------------------------

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const base = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

export const titleCase = (s: string): string =>
  s
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * One line of plain words: no markdown marks, no run of spaces, never JSON. Undefined when nothing readable is left.
 * An underscore is a mark only around words (`_this_`, `__this__`); inside a name (`run_01`, `my_file.md`) it stays.
 */
export function plain(text: string | undefined): string | undefined {
  if (!text) return undefined;
  if (/^\s*[[{]/.test(text)) return undefined;
  const t = text
    .replace(/(^|[^\w])(_{1,2})(?=[^\s_])([^_\n]*?[^\s_])\2(?!\w)/g, '$1$3')
    .replace(/[`*]+/g, '')
    .replace(/(^|\n)[ \t]*#{1,6}[ \t]+/g, '$1')
    .replace(/(^|\n)[ \t]*>[ \t]?/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return t || undefined;
}

/** Shortened to about `max` characters with an ellipsis. */
export function truncate(text: string, max = 140): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

const quote = (text: string | undefined): string | undefined => {
  const t = plain(text);
  return t ? `“${truncate(t)}”` : undefined;
};

const sentence = (t: string): string => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);

/** "1 min", "45 s", "2 hr": a stretch of time as a person would say it. */
export function formatSpan(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 36 ? `${h} hr` : `${Math.round(h / 24)} days`;
}

export const backendLabel = (b: string | undefined): string | undefined =>
  b ? b.replace(/^a2a-/, '') : undefined;

export const STATE_LABEL: Record<AgentState, string> = {
  idle: 'idle',
  working: 'working',
  waiting: 'waiting for you',
  sleeping: 'sleeping',
  failed: 'stopped with a problem',
  done: 'done',
};

// ---- The team ------------------------------------------------------------------------------------------------------

/** The first string `model` found one level into an agent's backend config, which is where the packs put it. */
function modelOf(config: Record<string, unknown> | undefined): string | undefined {
  if (!config) return undefined;
  for (const v of Object.values(config)) {
    const m = str(rec(v)?.['model']);
    if (m) return m;
  }
  return undefined;
}

/** The people on a run, from its pack: the orchestrator, then everyone it can call. Empty when the pack says nothing. */
export function teamFromPack(
  pack: Pack | undefined,
  run?: Pick<Run, 'orchestrator'>,
): TeamMember[] {
  const agents = pack?.agents;
  const leadId = pack?.orchestrator;
  if (agents && leadId && agents[leadId]) {
    const out: TeamMember[] = [];
    const seen = new Set<string>();
    const queue = [leadId];
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const a = agents[id];
      if (!a) continue;
      const lead = id === leadId;
      out.push({
        id,
        role: lead ? 'orchestrator' : (a.role ?? id),
        label: lead ? 'Lead' : titleCase(a.role ?? id),
        lead,
        backend: lead ? run?.orchestrator.backend : undefined,
        model: (lead ? run?.orchestrator.model : undefined) ?? modelOf(a.config),
        description: a.description,
      });
      for (const s of a.subAgents ?? []) queue.push(s.agent);
    }
    return out;
  }
  if (pack?.roster?.length) {
    return [
      {
        id: 'lead',
        role: 'orchestrator',
        label: 'Lead',
        lead: true,
        backend: run?.orchestrator.backend,
        model: run?.orchestrator.model,
      },
      ...pack.roster.map((r) => ({
        id: r.role,
        role: r.role,
        label: titleCase(r.role),
        lead: false,
      })),
    ];
  }
  return [];
}

// ---- Reading one activity item --------------------------------------------------------------------------------------

/** `"key":"value"` out of text that may be cut off before it is valid JSON. */
function scrape(text: string, key: string): string | undefined {
  const m = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  if (!m) return undefined;
  try {
    return str(JSON.parse(`"${m[1]}"`));
  } catch {
    return str(m[1]);
  }
}

interface Info {
  tool?: string | undefined;
  server?: string | undefined;
  toolKind?: string | undefined;
  itemId?: string | undefined;
  eventType?: string | undefined;
  state?: string | undefined;
  model?: string | undefined;
  kind?: string | undefined;
  delegation: boolean;
  inputRequired: boolean;
  /** What a tool answered, as text (the part that is JSON is read when it can be). */
  outputText?: string | undefined;
  outputState?: string | undefined;
  until?: string | undefined;
  note?: string | undefined;
  paths: string[];
  /** The words of a request or reply, when the feed records them. The real feed does not. */
  said?: string | undefined;
  /** A shell command, for a call that runs one. */
  command?: string | undefined;
  /** The name a saved file was given, from `store_artifact`'s answer. */
  savedName?: string | undefined;
}

const SAID_KEYS = ['message', 'text', 'prompt', 'task', 'instruction', 'description', 'content'];

function readInfo(item: ActivityItem): Info {
  const rawValue = rec(item.data)?.['raw'];
  let obj: Record<string, unknown> | undefined;
  let text: string | undefined;
  if (typeof rawValue === 'string') {
    text = rawValue;
    try {
      obj = rec(JSON.parse(rawValue));
    } catch {
      obj = undefined;
    }
  } else obj = rec(rawValue);
  const g = (k: string): string | undefined =>
    obj ? str(obj[k]) : text ? scrape(text, k) : undefined;

  let tool = g('tool') ?? item.toolName;
  let server = g('server');
  const mcp = tool ? /^mcp__(.+?)__(.+)$/.exec(tool) : null;
  if (mcp) {
    server ??= mcp[1];
    tool = mcp[2];
  }

  const output = obj ? str(obj['output']) : undefined;
  let outObj: Record<string, unknown> | undefined;
  if (output) {
    try {
      outObj = rec(JSON.parse(output));
    } catch {
      outObj = undefined;
    }
  }
  const input = obj?.['input'];
  const inputObj = rec(input);
  const said =
    typeof input === 'string'
      ? input
      : SAID_KEYS.map((k) => str(inputObj?.[k])).find((v) => v !== undefined);
  const changes = Array.isArray(obj?.['changes']) ? (obj!['changes'] as unknown[]) : [];
  return {
    tool,
    server,
    toolKind: g('toolKind'),
    itemId: g('itemId'),
    eventType: g('eventType'),
    state: g('state'),
    model: g('model'),
    kind: g('kind'),
    delegation: obj?.['delegation'] === true || (!obj && !!text && /"delegation":true/.test(text)),
    // A cut-off result cannot be parsed, but the marker is near its start.
    inputRequired: (output ?? text ?? '').includes('input-required'),
    outputText: outObj ? str(outObj['text']) : undefined,
    outputState: outObj ? str(outObj['status']) : undefined,
    until: outObj ? str(outObj['until']) : undefined,
    note: outObj ? str(outObj['note']) : undefined,
    paths: changes.map((c) => str(rec(c)?.['path'])).filter((p): p is string => !!p),
    said,
    command: g('command') ?? str(inputObj?.['command']),
    savedName: outObj ? str(outObj['name']) : undefined,
  };
}

/** The tool a call or result names, wherever the feed keeps it: `toolName`, or inside the recorded `raw` payload. */
export const toolOf = (item: ActivityItem): string | undefined =>
  item.toolName ?? readInfo(item).tool;

// ---- What a tool is called in plain words ---------------------------------------------------------------------------

interface ToolWords {
  /** After the name: "is writing", "checked the run status". */
  text: string;
  /** Names the file or thing worked on, when one is known. */
  object?: string;
  /** Present tense ends with an ellipsis, past tense with a full stop. */
  now?: boolean;
}

/** Tools the stage knows by name. Anything else reads "Writer used <tool>". */
export const TOOL_WORDS: Record<string, ToolWords> = {
  // Krama's own tools, used by the orchestrator.
  get_run: { text: 'checked the run status' },
  query_agents: { text: 'looked at who is on the team' },
  record_phase_outcome: { text: 'recorded how a step went' },
  get_budget: { text: 'checked the budget' },
  store_artifact: { text: 'saved a file to the run' },
  get_artifact: { text: 'opened a saved file' },
  request_decision: { text: 'prepared a question for you' },
  schedule_create: { text: 'set up a schedule' },
  schedule_list: { text: 'looked at the schedules' },
  schedule_cancel: { text: 'cancelled a schedule' },
  // What an agent does with its own hands.
  Write: { text: 'is writing', object: 'a file', now: true },
  Edit: { text: 'is editing', object: 'a file', now: true },
  MultiEdit: { text: 'is editing', object: 'a file', now: true },
  Read: { text: 'is reading', object: 'a file', now: true },
  Bash: { text: 'is running a command', now: true },
  Glob: { text: 'is looking for files', now: true },
  Grep: { text: 'is searching the files', now: true },
  WebSearch: { text: 'is searching the web', now: true },
  WebFetch: { text: 'is reading a web page', now: true },
  TodoWrite: { text: 'is updating its to-do list', now: true },
  Task: { text: 'is working with a helper', now: true },
};

/**
 * Calls that are the agent's own plumbing and tell a person nothing. `tell_person` is how the lead sends a note to the
 * person; the note itself arrives as a message, which is the moment.
 */
const HIDDEN_TOOLS = new Set(['ToolSearch', 'tell_person']);

/** The sentence for a tool call. `file` is the file the agent is known to be on. */
export function toolCaption(who: string, tool: string, file?: string): string {
  const w = TOOL_WORDS[tool];
  if (!w) return `${who} used ${tool}.`;
  const object = w.object ? ` ${file ?? w.object}` : '';
  return w.now ? `${who} ${w.text}${object}…` : `${who} ${w.text}.`;
}

// ---- Building the story ---------------------------------------------------------------------------------------------

type FollowUp = NonNullable<Run['followUps']>[number];
type Ev =
  | { at: number; seq: number; item: ActivityItem }
  | { at: number; seq: number; decision: Decision; phase: 'asked' | 'closed' }
  | { at: number; seq: number; followUp: FollowUp; n: number };

/** Run states in which nothing is going on, so no one is shown working. */
const CALM: Run['status'][] = [
  'completed',
  'failed',
  'stopped',
  'paused',
  'interrupted',
  'blocked',
];

export function buildStage(input: StageInput): StageModel {
  const { run } = input;
  const decisions = input.decisions ?? [];
  const members: TeamMember[] = [];
  let teamDerived = false;
  const given = input.team ?? [];
  const givenLead = given.find((m) => m.lead);
  const lead: TeamMember = givenLead
    ? { ...givenLead, backend: givenLead.backend ?? run.orchestrator.backend }
    : {
        id: 'lead',
        role: 'orchestrator',
        label: 'Lead',
        lead: true,
        backend: run.orchestrator.backend,
        model: run.orchestrator.model,
      };
  members.push(lead);
  for (const m of given) if (!m.lead) members.push({ ...m });
  if (given.length === 0) teamDerived = true;

  const byId = (id: string) => members.find((m) => m.id === id);
  const add = (id: string, role: string): TeamMember => {
    const m: TeamMember = { id, role, label: titleCase(role), lead: false };
    members.push(m);
    return m;
  };
  const resolveRef = (ref: ActivityItem['agent']): string => {
    if (!ref) return lead.id;
    if (
      ref.role === 'orchestrator' ||
      (run.orchestrator.agentId && ref.id === run.orchestrator.agentId)
    )
      return lead.id;
    const m =
      members.find((x) => !x.lead && (x.role === ref.role || x.id === ref.role)) ??
      add(ref.role, ref.role);
    m.backend ??= ref.backend;
    return m.id;
  };
  const resolveName = (name: string): string =>
    (members.find((x) => !x.lead && (x.id === name || x.role === name)) ?? add(name, name)).id;

  const items = [...input.items].sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const decisionTitles = new Set(decisions.map((d) => d.title));

  const evs: Ev[] = items.map((item, i) => ({ at: Date.parse(item.at), seq: i, item }));
  decisions.forEach((d, i) => {
    evs.push({ at: Date.parse(d.createdAt), seq: items.length + i, decision: d, phase: 'asked' });
    const closedAt = d.resolution?.at ?? d.resolvedAt;
    if (closedAt && d.status !== 'pending')
      evs.push({ at: Date.parse(closedAt), seq: items.length + i, decision: d, phase: 'closed' });
  });
  // What a person asked for after the run had finished: each one opened another round of work.
  (run.followUps ?? []).forEach((f, i) =>
    evs.push({
      at: Date.parse(f.at),
      seq: items.length + decisions.length + i,
      followUp: f,
      n: i + 1,
    }),
  );
  evs.sort((a, b) => a.at - b.at || a.seq - b.seq);

  const state: States = { [YOU]: 'idle', [lead.id]: 'idle' };
  for (const m of members) state[m.id] = 'idle';
  const beats: Beat[] = [];
  const snaps: States[] = [];
  const set = (id: string, s: AgentState) => {
    state[id] = s;
  };
  const emit = (b: Beat) => {
    beats.push(b);
    snaps.push({ ...state });
  };
  const nameOf = (id: string) => (id === YOU ? 'You' : (byId(id)?.label ?? titleCase(id)));
  const lastFile = new Map<string, string>();
  let lastDelegate: string | undefined;
  let openDecisions = 0;
  const calls = new Map<
    string,
    { target?: string; sleep?: Beat; actor: string; delegation: boolean; save?: boolean }
  >();
  /** When each file name was last said to be saved, so one save is one moment whichever record comes first. */
  const saved = new Map<string, number>();
  const save = (actor: string, name: string | undefined, item: ActivityItem) => {
    const t = Date.parse(item.at);
    if (name) {
      const before = saved.get(name);
      if (before !== undefined && Math.abs(t - before) < 120_000) return;
      saved.set(name, t);
    }
    set(actor, 'working');
    emit({
      id: `b:${item.id}`,
      at: item.at,
      from: actor,
      to: actor === lead.id ? YOU : lead.id,
      kind: 'note',
      caption: name ? `${nameOf(actor)} saved ${name}.` : `${nameOf(actor)} saved a file.`,
      say: name ?? 'a file',
      itemIds: [item.id],
    });
  };
  let lastSleep: Beat | undefined;
  let lastSleepNote: string | undefined;

  const work = (actor: string, caption: string, item: ActivityItem) => {
    set(actor, 'working');
    const last = beats[beats.length - 1];
    if (last && last.kind === 'work' && last.from === actor && !last.say) {
      // The beat says what the agent is doing now, so it is stamped when that started.
      last.caption = caption;
      last.at = item.at;
      last.itemIds.push(item.id);
      snaps[snaps.length - 1] = { ...state };
    } else
      emit({
        id: `b:${item.id}`,
        at: item.at,
        from: actor,
        kind: 'work',
        caption,
        itemIds: [item.id],
      });
  };

  const nextOther = (from: number, actor: string): string | undefined => {
    for (let j = from + 1; j < items.length; j++) {
      const r = items[j]!;
      if (!r.agent) continue;
      const id = resolveRef(r.agent);
      if (id !== actor) return id;
    }
    return undefined;
  };

  for (const ev of evs) {
    if ('followUp' in ev) {
      const text = plain(ev.followUp.text);
      // A new round: whoever was shown finished is at work again.
      for (const k of Object.keys(state)) if (state[k] === 'done') set(k, 'idle');
      set(YOU, 'idle');
      set(lead.id, 'working');
      emit({
        id: `fu:${ev.n}`,
        at: ev.followUp.at,
        from: YOU,
        to: lead.id,
        kind: 'you_asked',
        caption: text ? `You asked: “${truncate(text)}”` : 'You asked for a change.',
        say: text ?? 'a change',
        itemIds: [],
      });
      continue;
    }
    if ('decision' in ev) {
      const d = ev.decision;
      if (ev.phase === 'asked') {
        openDecisions++;
        set(YOU, 'waiting');
        set(lead.id, 'idle');
        emit({
          id: `dec:${d.id}:asked`,
          at: d.createdAt,
          from: lead.id,
          to: YOU,
          kind: 'need_you',
          caption: `${lead.label} needs you: ${plain(d.title) ?? 'a decision'}`,
          say: plain(d.title) ?? 'a decision',
          itemIds: [d.id],
        });
      } else {
        openDecisions = Math.max(0, openDecisions - 1);
        if (openDecisions === 0) set(YOU, 'idle');
        const chose = d.resolution
          ? (d.options.find((o) => o.id === d.resolution!.optionId)?.label ?? d.resolution.optionId)
          : undefined;
        if (d.resolution) set(lead.id, 'working');
        emit({
          id: `dec:${d.id}:closed`,
          at: ev.decision.resolution?.at ?? ev.decision.resolvedAt ?? ev.decision.createdAt,
          from: d.resolution ? YOU : lead.id,
          ...(d.resolution ? { to: lead.id } : {}),
          kind: d.resolution ? 'you_answered' : 'note',
          caption: chose
            ? `You answered: ${plain(chose) ?? chose}.`
            : `The question “${truncate(plain(d.title) ?? '', 60)}” ${d.status === 'expired' ? 'expired' : 'was withdrawn'}.`,
          ...(chose ? { say: plain(chose) ?? chose } : {}),
          itemIds: [d.id],
        });
      }
      continue;
    }

    const item = ev.item;
    const idx = ev.seq;
    const info = readInfo(item);
    const actor = resolveRef(item.agent);
    const who = nameOf(actor);

    switch (item.type) {
      case 'status': {
        if (info.eventType === 'agent_started' || item.text === 'agent started') {
          const m = byId(actor);
          if (m && info.model) m.model = info.model;
          if (actor !== lead.id) work(actor, `${who} is getting started…`, item);
          else set(actor, 'working');
        } else if (info.eventType === 'agent_finished' || item.text === 'agent finished') {
          if (state[actor] !== 'sleeping') set(actor, 'idle');
        } else if (info.eventType === 'agent_error' || item.text === 'agent error') {
          set(actor, 'failed');
          emit({
            id: `b:${item.id}`,
            at: item.at,
            from: actor,
            kind: 'failed',
            caption: `${who} ran into a problem.`,
            itemIds: [item.id],
          });
        } else if (info.eventType === 'decision') {
          const names = [...new Set(info.paths.map(base))];
          if (names.length || info.kind === 'file_change') {
            // A record of files the worker has already changed: it reports what it did, it does not ask.
            if (names[0]) lastFile.set(actor, names[0]);
            const what = names.length
              ? `${names[0]}${names.length > 1 ? ` and ${names.length - 1} more` : ''}`
              : 'some files';
            set(actor, 'working');
            emit({
              id: `b:${item.id}`,
              at: item.at,
              from: actor,
              kind: 'work',
              caption: `${who} wrote ${what}.`,
              say: `Wrote ${what}`,
              itemIds: [item.id],
            });
          } else if (info.kind && /permission|approv|access|consent/i.test(info.kind)) {
            // A real request for leave to go on.
            emit({
              id: `b:${item.id}`,
              at: item.at,
              from: actor,
              to: lead.id,
              kind: 'note',
              caption: `${who} asks permission to go on.`,
              say: 'May I go on?',
              itemIds: [item.id],
            });
          }
        } else if (info.state && /lifecycle/.test(item.text ?? '')) {
          if (info.state === 'started') {
            const m = byId(actor);
            if (m && info.model) m.model = info.model;
            if (state[actor] === 'sleeping') {
              const note = lastSleepNote ? plain(lastSleepNote) : undefined;
              set(actor, 'working');
              emit({
                id: `b:${item.id}`,
                at: item.at,
                from: actor,
                kind: 'wake',
                caption: note ? `${who} wakes up: ${truncate(note)}` : `${who} wakes up.`,
                say: note ?? 'I am back',
                itemIds: [item.id],
              });
            } else set(actor, 'working');
          } else if (info.state === 'finished') {
            if (state[actor] !== 'sleeping') set(actor, 'idle');
          } else if (info.state === 'error' || info.state === 'failed') {
            set(actor, 'failed');
            emit({
              id: `b:${item.id}`,
              at: item.at,
              from: actor,
              kind: 'failed',
              caption: `${who} ran into a problem.`,
              itemIds: [item.id],
            });
          }
        }
        break;
      }
      case 'tool_call': {
        const tool = info.tool;
        if (!tool && (info.toolKind === 'shell' || info.command)) {
          // A shell command: what it does is read from the command when that is safe, else it is "a command".
          const act = shellAction(info.command);
          if (act.file) lastFile.set(actor, act.file);
          work(
            actor,
            act.verb === 'write'
              ? `${who} is writing ${act.file}…`
              : act.verb === 'read'
                ? `${who} is reading ${act.file}…`
                : `${who} is running a command…`,
            item,
          );
          break;
        }
        if (tool === 'request_decision') {
          // The question itself is the moment ("Lead needs you"); preparing it is not another one.
          set(actor, 'working');
          break;
        }
        if (tool === 'store_artifact') {
          // The saved file's own record says which file it was, at the moment it was saved.
          set(actor, 'working');
          if (info.itemId) calls.set(info.itemId, { actor, delegation: false, save: true });
          break;
        }
        if (!tool || HIDDEN_TOOLS.has(tool)) {
          if (state[actor] === 'idle') set(actor, 'working');
          break;
        }
        const subagent =
          info.server === 'a2a-subagents' || info.toolKind === 'a2a_subagent' || info.delegation;
        const quoted = quote(info.said);
        if (subagent && tool.includes('__')) {
          const [name = '', skill = ''] = tool.split('__');
          const target = resolveName(name);
          lastDelegate = target;
          set(actor, 'working');
          set(target, 'working');
          const ask: Beat = {
            id: `b:${item.id}`,
            at: item.at,
            from: actor,
            to: target,
            kind: 'ask',
            caption: quoted
              ? `${who} asks ${nameOf(target)}: ${quoted}`
              : `${who} hands ${nameOf(target)} a task${skill ? ` (${skill})` : ''}.`,
            say: plain(info.said) ?? (skill ? `a task: ${skill}` : 'a task'),
            itemIds: [item.id],
          };
          emit(ask);
          if (info.itemId) calls.set(info.itemId, { target, actor, delegation: true });
        } else if (subagent && (tool === 'task_reply' || tool === 'task_cancel')) {
          const target = lastDelegate;
          const t = target ? nameOf(target) : 'a teammate';
          if (tool === 'task_reply') {
            set(actor, 'working');
            if (target) set(target, 'working');
            emit({
              id: `b:${item.id}`,
              at: item.at,
              from: actor,
              ...(target ? { to: target } : {}),
              kind: 'ask',
              caption: quoted ? `${who} answers ${t}: ${quoted}` : `${who} answers ${t}.`,
              say: plain(info.said) ?? 'an answer',
              itemIds: [item.id],
            });
            if (info.itemId)
              calls.set(info.itemId, { ...(target ? { target } : {}), actor, delegation: true });
          } else {
            emit({
              id: `b:${item.id}`,
              at: item.at,
              from: actor,
              ...(target ? { to: target } : {}),
              kind: 'note',
              caption: `${who} stops ${t}’s task.`,
              itemIds: [item.id],
            });
            if (target) set(target, 'idle');
          }
        } else if (tool === 'delegate_to_agent') {
          // Krama's own delegation: the role is in the call's input, which the feed does not record, so the worker is
          // the next agent heard from.
          const said = rec(rec(rec(item.data)?.['raw'])?.['input']);
          const named = str(said?.['role']);
          const target = named
            ? resolveName(named)
            : (nextOther(idx, actor) ?? members.find((m) => !m.lead)?.id);
          if (target) lastDelegate = target;
          set(actor, 'working');
          if (target) set(target, 'working');
          const t = target ? nameOf(target) : 'a teammate';
          emit({
            id: `b:${item.id}`,
            at: item.at,
            from: actor,
            ...(target ? { to: target } : {}),
            kind: 'ask',
            caption: quoted ? `${who} asks ${t}: ${quoted}` : `${who} hands ${t} a task.`,
            say: plain(info.said) ?? 'a task',
            itemIds: [item.id],
          });
          if (info.itemId)
            calls.set(info.itemId, { ...(target ? { target } : {}), actor, delegation: true });
        } else if (tool === 'set_plan') {
          set(actor, 'working');
          emit({
            id: `b:${item.id}`,
            at: item.at,
            from: actor,
            kind: 'plan',
            caption: `${who} is planning the work.`,
            say: 'a plan',
            itemIds: [item.id],
          });
        } else if (tool === 'sleep_until') {
          set(actor, 'sleeping');
          const b: Beat = {
            id: `b:${item.id}`,
            at: item.at,
            from: actor,
            kind: 'sleep',
            caption: `${who} is going to sleep.`,
            say: 'a nap',
            itemIds: [item.id],
          };
          emit(b);
          lastSleep = b;
          lastSleepNote = undefined;
          if (info.itemId) calls.set(info.itemId, { sleep: b, actor, delegation: false });
        } else {
          work(actor, toolCaption(who, tool, lastFile.get(actor)), item);
        }
        break;
      }
      case 'tool_result': {
        const call = info.itemId ? calls.get(info.itemId) : undefined;
        if (!call) break;
        if (call.save) {
          // Only when the file's own record has not said it already.
          if (info.savedName && !saved.has(info.savedName)) save(call.actor, info.savedName, item);
          break;
        }
        if (call.sleep) {
          const b = call.sleep;
          const until = info.until;
          if (until) {
            b.until = until;
            const span = formatSpan(Date.parse(until) - Date.parse(b.at));
            const note = plain(info.note);
            b.caption = `Sleeping for ${span}${note ? `: ${truncate(note)}` : '.'}`;
            b.say = note ?? `back in ${span}`;
            if (note) lastSleepNote = info.note;
            b.itemIds.push(item.id);
            const at = beats.indexOf(b);
            if (at === beats.length - 1) snaps[at] = { ...state };
          }
        } else if (call.delegation && call.target && !info.inputRequired) {
          const target = call.target;
          const text = plain(info.outputText);
          set(target, 'idle');
          set(call.actor, 'working');
          emit({
            id: `b:${item.id}`,
            at: item.at,
            from: target,
            to: call.actor,
            kind: 'handback',
            caption: text
              ? `${nameOf(target)} hands back: ${truncate(text)}`
              : `${nameOf(target)} is done.`,
            say: text ?? 'done',
            itemIds: [item.id],
          });
        }
        break;
      }
      case 'message': {
        const text = plain(item.text);
        if (!text) break;
        const toYou = actor === lead.id;
        emit({
          id: `b:${item.id}`,
          at: item.at,
          from: actor,
          to: toYou ? YOU : lead.id,
          kind: 'note',
          // The lead's notes to the person are plain sentences about the work: they read best as said.
          caption: toYou ? `${who}: ${truncate(text)}` : `${who} says: “${truncate(text)}”`,
          say: text,
          itemIds: [item.id],
        });
        break;
      }
      case 'artifact': {
        save(actor, item.text?.trim() || undefined, item);
        break;
      }
      case 'decision': {
        // The decision list is the source of truth; this row only stands in when the list does not have it.
        if (item.text && decisionTitles.has(item.text)) break;
        openDecisions++;
        set(YOU, 'waiting');
        emit({
          id: `b:${item.id}`,
          at: item.at,
          from: lead.id,
          to: YOU,
          kind: 'need_you',
          caption: `${lead.label} needs you: ${plain(item.text) ?? 'a decision'}`,
          say: plain(item.text) ?? 'a decision',
          itemIds: [item.id],
        });
        break;
      }
      default:
        // Thinking only shows as the agent being busy.
        if (item.type === 'thinking' && state[actor] === 'idle') set(actor, 'working');
    }
  }

  // The run's own ending, when it has one.
  const last = beats[beats.length - 1];
  const stamp = (iso: string | undefined): string => {
    const t = Math.max(Date.parse(iso ?? run.updatedAt), last ? Date.parse(last.at) : 0);
    return new Date(t).toISOString();
  };
  const reason = run.statusReason ? sentence(run.statusReason) : undefined;
  const end = (kind: BeatKind, caption: string, id: string, who?: string) => {
    for (const k of Object.keys(state))
      if (state[k] === 'working' || state[k] === 'waiting') set(k, 'idle');
    if (kind === 'done' && run.status === 'completed') set(lead.id, 'done');
    if (kind === 'failed') set(who ?? lead.id, 'failed');
    emit({ id, at: stamp(run.endedAt), from: lead.id, kind, caption, itemIds: [] });
  };
  switch (run.status) {
    case 'completed':
      end('done', 'Done.', 'run:done');
      break;
    case 'stopped':
      end('done', 'Stopped.', 'run:stopped');
      break;
    case 'failed':
      end('failed', reason ? `Failed: ${reason}` : 'The run failed.', 'run:failed');
      break;
    case 'blocked':
      end('failed', reason ? `Blocked: ${reason}` : 'The run is blocked.', 'run:blocked');
      break;
    case 'paused':
      end('note', 'Paused.', 'run:paused');
      break;
    case 'interrupted':
      end('note', reason ? `Interrupted: ${reason}` : 'Interrupted.', 'run:interrupted');
      break;
    default:
  }

  // How things stand now follows the run, whatever the last beat left behind.
  const now: States = { ...state };
  for (const m of members) now[m.id] ??= 'idle';
  const decisionOpen =
    decisions.some((d) => d.status === 'pending') ||
    (decisions.length === 0 && run.pendingDecisions > 0);
  if (CALM.includes(run.status)) {
    for (const k of Object.keys(now))
      if (now[k] === 'working' || now[k] === 'waiting') now[k] = 'idle';
  }
  if (run.status === 'waiting') {
    for (const k of Object.keys(now)) if (now[k] === 'working') now[k] = 'idle';
    now[lead.id] = 'sleeping';
    if (run.wake && lastSleep) lastSleep.until = run.wake.at;
  } else if (now[lead.id] === 'sleeping') {
    // The run is not asleep any more.
    now[lead.id] = ['planning', 'running'].includes(run.status) ? 'working' : 'idle';
  }
  if (run.status === 'awaiting_decision' || decisionOpen) now[YOU] = 'waiting';
  else if (now[YOU] === 'waiting') now[YOU] = 'idle';
  if (beats.length === 0 && (run.status === 'planning' || run.status === 'running'))
    now[lead.id] = 'working';
  if (beats.length) snaps[snaps.length - 1] = now;

  const links: [string, string][] = [];
  const addLink = (a: string, b: string) => {
    if (a === b) return;
    if (!links.some(([x, y]) => (x === a && y === b) || (x === b && y === a))) links.push([a, b]);
  };
  addLink(lead.id, YOU);
  for (const m of members) if (!m.lead) addLink(lead.id, m.id);
  for (const b of beats) if (b.to && b.from !== YOU && b.to !== YOU) addLink(b.from, b.to);

  return { agents: members, links, beats, states: snaps, initial: now, teamDerived };
}

// ---- Reading the story ----------------------------------------------------------------------------------------------

/** How every agent stood after beat `index` (-1: before anything). */
export function statesAt(model: StageModel, index: number): States {
  const s =
    index < 0
      ? model.initial
      : (model.states[Math.min(index, model.states.length - 1)] ?? model.initial);
  return s;
}

export const stateOf = (s: States, id: string): AgentState => s[id] ?? 'idle';

/** What one agent is doing at beat `index`, in a sentence. */
export function doingNow(model: StageModel, index: number, id: string): string {
  const s = stateOf(statesAt(model, index), id);
  const m = model.agents.find((a) => a.id === id);
  const name = id === YOU ? 'You' : (m?.label ?? id);
  if (s === 'working') {
    for (let i = Math.min(index, model.beats.length - 1); i >= 0; i--) {
      const b = model.beats[i]!;
      if (b.from === id || b.to === id) return b.caption;
    }
    return `${name} is working.`;
  }
  if (s === 'waiting') return id === YOU ? 'Waiting for your answer.' : `${name} is waiting.`;
  if (s === 'sleeping') return `${name} is asleep.`;
  if (s === 'failed') return `${name} stopped with a problem.`;
  if (s === 'done') return `${name} has finished.`;
  return id === YOU ? 'Nothing needs you right now.' : `${name} is not doing anything right now.`;
}

/** The beats an agent took part in, newest last. */
export const beatsOf = (model: StageModel, id: string): Beat[] =>
  model.beats.filter((b) => b.from === id || b.to === id);

/** The sentence that describes the whole picture, for the stage's title. */
export function describeStage(model: StageModel, index: number): string {
  const s = statesAt(model, index);
  const parts = model.agents.map((a) => `${a.label} is ${STATE_LABEL[stateOf(s, a.id)]}`);
  parts.push(`You are ${stateOf(s, YOU) === 'waiting' ? 'needed' : 'not needed right now'}`);
  return parts.join('. ') + '.';
}

/** The words in a speech bubble: the body of the beat, cut to about 60 characters. Nothing for a beat that says nothing. */
export function bubbleText(beat: Beat | undefined, max = 60): string | undefined {
  const t = plain(beat?.say);
  return t ? truncate(t, max) : undefined;
}
