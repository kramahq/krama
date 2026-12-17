import type { EventType, Usage } from '@kramahq/contract';
import type { GatewayEvent } from '../ports/index.js';

/**
 * What an agent reports about its own work, in one shape. Both channels end up here: the A2A stream the gateway reads
 * (`trace.*` artifacts and the final `x-usage`) and the HTTP event sink (`AgentEvent`). Everything downstream, the
 * event log, the activity feed and cost, only ever sees these.
 */
export type Sideband = Extract<GatewayEvent, { kind: 'sideband' }>;
export type UsageSignal = Extract<GatewayEvent, { kind: 'usage' }>;
export type AgentSignal = Sideband | UsageSignal;

/** Payload sizes kept in events; the full content is in artifacts, not the activity feed. */
export const MAX_TEXT = 4000;
const MAX_RAW = 2000;
export const clip = (s: string | undefined, n: number): string | undefined =>
  s && s.length > n ? `${s.slice(0, n)}… (${s.length - n} more)` : s;
/**
 * A payload as JSON of at most about `MAX_RAW` characters. A payload that is too long has its long strings shortened, so
 * what a reader gets is still JSON with every key in place; only a payload too wide for that is cut as text.
 */
export const rawJson = (v: unknown): string | undefined => {
  if (v === undefined) return undefined;
  try {
    const whole = JSON.stringify(v);
    if (!whole || whole.length <= MAX_RAW) return whole;
    let best: string | undefined;
    let lo = 16;
    let hi = MAX_RAW;
    while (lo <= hi) {
      const cap = (lo + hi) >> 1;
      const s = JSON.stringify(v, (_k, x: unknown) => (typeof x === 'string' ? clip(x, cap) : x));
      if (s.length <= MAX_RAW) {
        best = s;
        lo = cap + 1;
      } else hi = cap - 1;
    }
    return best ?? clip(whole, MAX_RAW);
  } catch {
    return undefined;
  }
};

/**
 * Tokens served from or written to a prompt cache that are NOT already part of the input count. Providers differ: OpenAI
 * counts cached tokens inside `input`, Anthropic counts them beside it. When there are more cached tokens than input
 * tokens they cannot be inside it.
 */
export const cacheTokensBeside = (input: number, cached: number): number =>
  cached > input ? cached : 0;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** A wrapper stamps its events with the A2A context id (a UUID) unless a W3C trace (32 hex digits) was propagated to it. */
const CONTEXT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The session total an `agent_finished` event of a2a-claude carries (`totalCostUsd` is the whole session's cost so far),
 * with the session it belongs to. Only when the event's trace id is the A2A context id, which names exactly one session:
 * a propagated trace can span several, and a total that cannot be told apart from another's is not counted at all.
 */
function sessionTotal(
  w: AgentEventWire,
  data: Json,
): { series: string; total: number } | undefined {
  const total = num(data.totalCostUsd);
  if (data.backend !== 'claude' || total === undefined || total < 0) return undefined;
  if (!w.traceId || !CONTEXT_ID.test(w.traceId)) return undefined;
  return { series: w.traceId, total };
}

/** The activity event type and payload for a sideband signal. The one mapping for every channel. */
export function sidebandActivity(e: Sideband): { type: EventType; data: Record<string, unknown> } {
  const type: EventType =
    e.type === 'tool_call'
      ? 'activity.tool_call'
      : e.type === 'tool_result'
        ? 'activity.tool_result'
        : e.type === 'message'
          ? 'activity.message'
          : 'activity.status';
  return {
    type,
    data: {
      kind: e.type,
      ...(e.toolName ? { toolName: e.toolName } : {}),
      ...(e.isError !== undefined ? { isError: e.isError } : {}),
      ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
      ...(e.text ? { text: clip(e.text, MAX_TEXT) } : {}),
      ...(rawJson(e.raw) ? { raw: rawJson(e.raw) } : {}),
    },
  };
}

/**
 * A wrapper's token and billing summary (`metadata["x-usage"]`, or the usage of an `agent_finished` event) as contract
 * units. `cost` is a provider billing weight, never USD.
 */
export function mapUsageSummary(x: unknown): { usage: Usage[] } | undefined {
  const u = obj(x);
  if (!u) return undefined;
  const usage: Usage[] = [];
  const add = (unit: Usage['unit'], v: unknown) => {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) usage.push({ unit, quantity: v });
  };
  const n = (...keys: string[]) => keys.reduce((t, k) => t + (Number(u[k]) || 0), 0);
  // A wrapper's summary is camelCase; the usage of an `agent_finished` event is the provider's own, in snake_case.
  const input = n('inputTokens', 'input_tokens');
  add(
    'tokens',
    input +
      n('outputTokens', 'output_tokens', 'reasoningTokens') +
      cacheTokensBeside(
        input,
        n(
          'cacheReadTokens',
          'cacheWriteTokens',
          'cache_read_input_tokens',
          'cache_creation_input_tokens',
        ),
      ),
  );
  add('calls', u.llmCalls);
  add('credits', u.cost);
  return { usage };
}

/** The envelope the wrapper POSTs to its event sink. Fields are optional because a sink must tolerate any wrapper version. */
export interface AgentEventWire {
  eventId?: string;
  eventType?: string;
  agentId?: string;
  agentName?: string;
  traceId?: string;
  parentAgentId?: string | null;
  timestamp?: string;
  data?: unknown;
  /** The caller's correlation context, once the wrapper stamps it (a2a-wrapper#49). */
  propagated_metadata?: unknown;
}

/** The run a wrapper says an event belongs to, from the caller's correlation context. Provisional until the wrapper fixes the field. */
export function correlationRunId(w: AgentEventWire): string | undefined {
  const meta = obj(w.propagated_metadata) ?? obj(obj(w.data)?.propagated_metadata);
  return str(meta?.run_id) ?? str(meta?.runId);
}

/**
 * One wrapper event as agent signals. Known types map to the same sideband kinds the A2A channel produces; a type this
 * version does not know is kept as a status event with its raw data, never dropped.
 */
export function signalsOfAgentEvent(w: AgentEventWire): AgentSignal[] {
  const data = obj(w.data) ?? {};
  const type = str(w.eventType) ?? 'unknown';
  const tool = str(data.toolName) ?? str(data.name);
  switch (type) {
    case 'tool_call_start':
      return [
        {
          kind: 'sideband',
          type: 'tool_call',
          ...(tool ? { toolName: tool } : {}),
          text: tool ?? 'tool call',
          raw: data,
        },
      ];
    case 'tool_call_end':
      return [
        {
          kind: 'sideband',
          type: 'tool_result',
          ...(tool ? { toolName: tool } : {}),
          ...(typeof data.isError === 'boolean' ? { isError: data.isError } : {}),
          ...(num(data.durationMs) !== undefined ? { durationMs: num(data.durationMs)! } : {}),
          text: tool ?? 'tool result',
          raw: data,
        },
      ];
    case 'thinking':
      return [
        {
          kind: 'sideband',
          type: 'thinking',
          text: str(data.text) ?? str(data.thought) ?? str(data.content) ?? '',
          raw: data,
        },
      ];
    case 'agent_finished': {
      const out: AgentSignal[] = [
        {
          kind: 'sideband',
          type: 'status',
          text: 'agent finished',
          raw: { eventType: type, ...data },
        },
      ];
      // In a usage summary, cost is a provider billing weight (`credits`), never USD. USD is only known from a session total.
      const used = mapUsageSummary(data.usage ?? (data.cost !== undefined ? data : undefined));
      const session = sessionTotal(w, data);
      if (session) out.push({ kind: 'usage', usage: used?.usage ?? [], cost: null, session });
      else if (used && used.usage.length > 0)
        out.push({ kind: 'usage', usage: used.usage, cost: null });
      return out;
    }
    case 'agent_error':
      return [
        {
          kind: 'sideband',
          type: 'status',
          text: str(data.message) ?? str(data.error) ?? 'agent error',
          isError: true,
          raw: { eventType: type, ...data },
        },
      ];
    default:
      return [
        {
          kind: 'sideband',
          type: 'status',
          text: type.replace(/_/g, ' '),
          raw: { eventType: type, ...data },
        },
      ];
  }
}
