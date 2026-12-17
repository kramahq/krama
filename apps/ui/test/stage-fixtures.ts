import type { ActivityItem } from '@kramahq/sdk';
import type { Decision, Pack, Run } from '@kramahq/contract';
import { decision, run } from './fixtures';

/**
 * A finished real two-agent run, as the server recorded it, shortened and with the ids and paths made up. What matters is
 * the shape: tool, server and lifecycle live inside `data.raw` (a JSON string, cut off at about 2,000 characters); a tool
 * call carries no input; a delegation is a call of the `a2a-subagents` server named `<agent>__<skill>`; a worker's file
 * permission prompt is a `status` item with `eventType: 'decision'`; the answer to a delegation is a `tool_result` of the
 * orchestrator, paired with its call by `itemId`.
 */
export const LEAD = { id: 'agt_lead', role: 'orchestrator', backend: 'a2a-claude' };
export const WRITER = { id: 'agt_writer', role: 'writer', backend: 'a2a-claude' };

const T0 = Date.parse('2026-12-15T15:29:30.000Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

let n = 0;
const nextId = () => String(++n).padStart(9, '0');

type Agent = typeof LEAD;
export function row(
  type: ActivityItem['type'],
  s: number,
  agent: Agent | undefined,
  text: string | undefined,
  raw: unknown,
  id = nextId(),
  channel = 'a2a',
): ActivityItem {
  return {
    id,
    at: at(s),
    type,
    runId: 'run_1',
    ...(agent ? { agent } : {}),
    ...(text ? { text } : {}),
    ...(raw === undefined
      ? {}
      : { data: { channel, raw: typeof raw === 'string' ? raw : JSON.stringify(raw) } }),
  } as ActivityItem;
}

const lead = { agent_id: 'lead', agent_name: 'lead', backend: 'claude' };
export const lifecycle = (s: number, state: 'started' | 'finished', agent: Agent = LEAD) =>
  row('status', s, agent, 'trace.lifecycle', {
    name: 'trace.lifecycle',
    ...lead,
    state,
    ...(state === 'started' ? { model: 'claude-sonnet-5-5' } : { totalCostUsd: 0.09, numTurns: 9 }),
  });
export const builtin = (
  s: number,
  tool: string,
  agent: Agent = LEAD,
  itemId = `toolu_${tool}${s}`,
) =>
  row('tool_call', s, agent, 'tool call', {
    ...lead,
    backend: 'claude',
    toolKind: 'builtin',
    tool,
    itemId,
  });
export const kramaTool = (s: number, tool: string, itemId = `toolu_${tool}${s}`) =>
  row('tool_call', s, LEAD, 'tool call', {
    ...lead,
    toolKind: 'mcp',
    server: 'krama',
    tool,
    itemId,
  });
export const delegate = (s: number, tool: string, itemId: string) =>
  row('tool_call', s, LEAD, 'tool call', {
    ...lead,
    toolKind: 'a2a_subagent',
    server: 'a2a-subagents',
    tool,
    itemId,
    delegation: true,
  });
export const result = (s: number, agent: Agent, itemId: string, output: string) =>
  row('tool_result', s, agent, 'tool result', { ...lead, itemId, output, status: 'completed' });
export const workerStarted = (s: number) =>
  row(
    'status',
    s,
    WRITER,
    'agent started',
    { eventType: 'agent_started', model: 'claude-haiku-5-5' },
    nextId(),
    'http',
  );
export const workerFinished = (s: number) =>
  row(
    'status',
    s,
    WRITER,
    'agent finished',
    { eventType: 'agent_finished', totalCostUsd: 0.002 },
    nextId(),
    'http',
  );
export const workerAsksToWrite = (s: number) =>
  row(
    'status',
    s,
    WRITER,
    'decision',
    {
      eventType: 'decision',
      kind: 'file_change',
      changes: [{ path: 'C:\\work\\runs\\run_1\\shared\\note.txt', kind: 'write' }],
    },
    nextId(),
    'http',
  );
/** A shell command as the real feed records it: no tool name, `toolKind: "shell"` and the command. */
export const shell = (s: number, command: string, agent: Agent = WRITER, itemId = `toolu_sh${s}`) =>
  row('tool_call', s, agent, 'tool call', {
    backend: 'claude',
    toolKind: 'shell',
    command,
    itemId,
  });
/** The run's own record of a saved file: no agent, the name as its text. */
export const savedFile = (s: number, name: string) =>
  row('artifact', s, undefined, name, undefined);
export const thinking = (s: number) =>
  row('thinking', s, LEAD, undefined, { ...lead, content: 'I will allow it.' });

/** The whole run, in the order the server recorded it. */
export function realItems(): ActivityItem[] {
  n = 0;
  const truncated =
    '{"agent_id":"lead","itemId":"toolu_ask1","output":"{\\"status\\":\\"success\\",\\"text\\":\\"The agent \\\\\\"writer\\\\\\" paused task and is waiting for input\\",\\"taskState\\":\\"input-required\\",\\"agent\\":\\"writer\\",\\"waiting\\":{\\"message\\":\\"Use Write\\\\nnote.txt\\\\nTool: Write\\\\n… (1668 more)';
  return [
    lifecycle(0, 'started'),
    builtin(1, 'ToolSearch'),
    kramaTool(2, 'get_run'),
    result(2.1, LEAD, 'toolu_get_run2', '{"runId":"run_1","status":"running"}'),
    kramaTool(4, 'set_plan'),
    delegate(6, 'writer__write', 'toolu_ask1'),
    workerStarted(6.4),
    workerAsksToWrite(8),
    row('tool_result', 8.1, LEAD, 'tool result', truncated),
    thinking(10),
    delegate(12, 'task_reply', 'toolu_reply1'),
    row('tool_result', 12.1, WRITER, 'tool result', {
      itemId: 'toolu_inner',
      output: 'File created successfully at: C:\\work\\runs\\run_1\\shared\\note.txt',
      status: 'completed',
    }),
    workerFinished(13),
    result(
      13.2,
      LEAD,
      'toolu_reply1',
      JSON.stringify({
        status: 'success',
        text: 'Created `note.txt` in the shared workspace with the exact text you gave.',
        taskState: 'completed',
      }),
    ),
    kramaTool(15, 'record_phase_outcome'),
    kramaTool(16, 'sleep_until', 'toolu_sleep1'),
    result(
      16.1,
      LEAD,
      'toolu_sleep1',
      JSON.stringify({
        status: 'waiting',
        until: at(76),
        note: 'check that note.txt exists and record the check phase',
      }),
    ),
    lifecycle(17, 'finished'),
    lifecycle(77, 'started'),
    kramaTool(78, 'get_run'),
    delegate(79, 'writer__write', 'toolu_ask2'),
    workerStarted(79.5),
    builtin(80, 'Read', WRITER),
    row('tool_result', 80.1, WRITER, 'tool result', {
      itemId: 'toolu_Read80',
      output: '1\tTea is a comforting drink.',
      status: 'completed',
    }),
    workerFinished(81),
    result(
      81.2,
      LEAD,
      'toolu_ask2',
      JSON.stringify({
        status: 'success',
        text: 'Tea is a comforting drink made by steeping leaves in hot water.',
      }),
    ),
    kramaTool(83, 'record_phase_outcome'),
    row('decision', 83.1, undefined, 'Final approval', undefined),
    lifecycle(84, 'finished'),
  ];
}

export const FINAL_DECISION: Decision = decision({
  id: 'dec_final',
  kind: 'approval',
  title: 'Final approval',
  question: 'Every phase is done. Approve to complete the run.',
  createdAt: at(83),
  options: [
    { id: 'approve', label: 'Approve and complete', style: 'primary', effect: 'Completes the run' },
    {
      id: 'reject',
      label: 'Reject',
      style: 'danger',
      effect: 'Stops the run',
      input: { kind: 'text', label: 'Reason', required: false },
    },
  ],
} as never);

export const answered = (): Decision =>
  decision({
    id: 'dec_final',
    status: 'resolved',
    title: 'Final approval',
    createdAt: at(83),
    options: FINAL_DECISION.options,
    resolution: {
      optionId: 'approve',
      by: { type: 'user', id: 'u_local', name: 'Local user' },
      at: at(95),
    },
  } as never);

/** The pack of that run: a lead that calls one worker. */
export const notePack = {
  id: 'pack_note',
  name: 'note',
  version: '0.1.0',
  orchestrator: 'lead',
  agents: {
    lead: {
      role: 'orchestrator',
      description: 'Runs the writing of one note.',
      config: { claude: { model: 'claude-sonnet-5-5' } },
      subAgents: [{ agent: 'writer', hint: 'Writes and reads files in the workspace.' }],
    },
    writer: {
      role: 'writer',
      description: 'Writes and reads small files.',
      config: { claude: { model: 'claude-haiku-5-5' } },
    },
  },
} as unknown as Pack;

export const awaiting = (over: Partial<Run> = {}): Run =>
  run({
    status: 'awaiting_decision',
    pendingDecisions: 1,
    orchestrator: {
      definitionId: 'orchestrator/default',
      backend: 'a2a-claude',
      model: 'claude-sonnet-5-5',
      delegation: 'native',
    },
    ...over,
  } as Partial<Run>);

export { at as secondsIn };
