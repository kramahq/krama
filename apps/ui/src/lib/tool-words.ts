import type {
  ToolApproval,
  ToolOrigin,
  ToolPlace,
  ToolRisk,
  ToolRuns,
  ToolStatus,
} from '@kramahq/contract';
import type { Tone } from './status';

/*
 * The plain words for a tool in the catalogue. Never show the raw value from the API (`send`, `candidate`, `stdio`):
 * a person who knows the work and not the plumbing reads these.
 */

export const RISK: Record<ToolRisk, { label: string; tone: Tone; sentence: string }> = {
  read: {
    label: 'Only reads',
    tone: 'ok',
    sentence: 'It only reads. It cannot change anything.',
  },
  write: {
    label: 'Can change things',
    tone: 'warn',
    sentence: 'It can change things, such as files, records or pages.',
  },
  send: {
    label: 'Can send data out',
    tone: 'bad',
    sentence: 'It can send what the agent gives it to places this organisation does not choose.',
  },
};

export const STATUS: Record<ToolStatus, { label: string; tone: Tone }> = {
  allowed: { label: 'Allowed', tone: 'ok' },
  candidate: { label: 'Not allowed yet', tone: 'neutral' },
  blocked: { label: 'Blocked', tone: 'bad' },
};

export const ORIGIN: Record<ToolOrigin, string> = {
  krama: "Krama's own",
  reviewed: 'Reviewed by Krama',
  org: 'Added here',
};

export const RUNS: Record<ToolRuns, string> = {
  server: 'Runs inside Krama',
  agent: 'Runs on the machine the agent runs on',
  remote: "Runs on someone else's server",
};

export const APPROVAL: Record<ToolApproval, string> = {
  unattended: 'Agents may use it without asking',
  ask: 'A person is asked before each use',
};

export const VERDICT: Record<ToolPlace['verdict'], { label: string; tone: Tone }> = {
  yes: { label: 'Can run', tone: 'ok' },
  no: { label: 'Cannot run', tone: 'bad' },
  unknown: { label: 'Check first', tone: 'warn' },
};

/** The backends a tool can be written for, by the words a person knows them by. */
export const TOOL_BACKENDS: readonly { id: string; label: string }[] = [
  { id: 'a2a-claude', label: 'Claude' },
  { id: 'a2a-codex', label: 'Codex' },
  { id: 'a2a-copilot', label: 'Copilot' },
  { id: 'a2a-opencode', label: 'OpenCode' },
  { id: 'a2a-antigravity', label: 'Antigravity' },
];

/** A list said as a sentence: "a, b and c". */
export function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** An id from a name: "Web search" is `web-search`. Starts with a letter, at most 63 characters. */
export function toolIdFrom(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .slice(0, 63)
    .replace(/-+$/, '');
}

/** Lines of a textarea, trimmed, without the empty ones. */
export const linesOf = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/** Who has a tool, in a sentence: "3 agents have it: writer in blog-pack, ...". Names at most five. */
export function usedBySentence(uses: readonly { agent: string; pack: string }[]): string {
  if (uses.length === 0) return 'No agent has it yet.';
  const named = uses.slice(0, 5).map((u) => `${u.agent} in ${u.pack}`);
  const more = uses.length > 5 ? `, and ${uses.length - 5} more` : '';
  const head = uses.length === 1 ? '1 agent has it' : `${uses.length} agents have it`;
  return `${head}: ${named.join(', ')}${more}.`;
}
