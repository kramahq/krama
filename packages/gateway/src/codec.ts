import type { Spend, Usage } from '@kramahq/contract';
import {
  cacheTokensBeside,
  mapUsageSummary,
  type AgentInteraction,
  type GatewayEvent,
  type TaskState,
} from '@kramahq/engine';
import { decodeInteraction, type InteractionRequest } from './interactions.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Task state names across A2A 0.3 (`input-required`) and 1.0 (`TASK_STATE_INPUT_REQUIRED`). */
export function mapState(raw: unknown): TaskState {
  const s = String(raw ?? '')
    .toLowerCase()
    .replace(/^task_state_/, '')
    .replace(/_/g, '-');
  switch (s) {
    case 'completed':
      return 'completed';
    case 'failed':
    case 'rejected':
      return 'failed';
    case 'canceled':
    case 'cancelled':
      return 'canceled';
    case 'input-required':
    case 'auth-required':
      return 'input_required';
    default:
      return 'working'; // submitted, working, unknown
  }
}

export const isTerminal = (s: TaskState): boolean =>
  s === 'completed' || s === 'failed' || s === 'canceled' || s === 'timed_out';

const partsText = (parts: unknown): string =>
  (Array.isArray(parts) ? parts : [])
    .map((p) => obj(p))
    .filter((p) => p && (p.kind === 'text' || p.text !== undefined))
    .map((p) => str(p!.text) ?? '')
    .join('');

// The mapping is shared with the HTTP event sink so both channels count usage the same way.
export { mapUsageSummary };

/** Where the wrappers' core puts usage (and the unversioned key older stored tasks used, read but never written). */
const USAGE_V1 = 'urn:a2a-wrapper:usage:v1';
const USAGE_V1_LEGACY = 'urn:a2a-wrapper:usage';

/** What a backend's reported cost number means: money, or units of a plan quota. */
export type CostUnit = 'usd' | 'credits';

/**
 * a2a-copilot reports GitHub's premium-request count in the cost field (1 for an ordinary reply), not dollars. Seen on a
 * real run 2026-12-15, where one short answer would otherwise have been booked as 1 USD. Every other wrapper reports USD.
 */
export const defaultCostUnit = (backend: string): CostUnit =>
  backend === 'a2a-copilot' ? 'credits' : 'usd';

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

/**
 * One `urn:a2a-wrapper:usage:v1` reading as contract units. Only a `delta` reading is counted: a `cumulative` one is a
 * running total, and adding it to what was already counted would count the same tokens again, so it is left out (the
 * legacy summary of the same turn, if any, is used instead). Cost is the provider's `costUsd`; `null` or absent stays
 * `null` ("not reported"), never an estimate.
 */
export function mapUsageV1(x: unknown): { usage: Usage[]; cost: Spend } | undefined {
  const u = obj(x);
  const tokens = obj(u?.tokens);
  if (!u || !tokens || u.scope !== 'delta') return undefined;
  // `total` is input + output in core; it only stands in when the parts are missing.
  const parts = count(tokens.input) + count(tokens.output) + count(tokens.reasoning);
  const cached = count(tokens.cacheRead) + count(tokens.cacheWrite);
  const quantity = (parts || count(tokens.total)) + cacheTokensBeside(count(tokens.input), cached);
  const cost = typeof u.costUsd === 'number' && Number.isFinite(u.costUsd) && u.costUsd >= 0;
  return {
    usage: quantity ? [{ unit: 'tokens', quantity }] : [],
    cost: cost ? { amount: u.costUsd as number, currency: 'USD' } : null,
  };
}

/**
 * The usage of one event, preferring the namespaced reading over the legacy `x-usage` summary of the same turn (a wrapper
 * sends both on one status). Tokens and USD cost come from `urn:a2a-wrapper:usage:v1` when it is there. What it has no
 * field for still comes from the legacy summary: `calls`, and `credits` while the v1 reading reports no USD cost (the
 * provider's billing weight is then the only cost signal; next to a USD cost it would be the same money twice).
 * `st.usageV1` remembers that the stream has v1 readings, so a later legacy-only event adds no tokens again.
 */
function usageOf(meta: Json | undefined, st: DecodeState): GatewayEvent[] {
  const v1 = mapUsageV1(meta?.[USAGE_V1] ?? meta?.[USAGE_V1_LEGACY]);
  const legacy = mapUsageSummary(meta?.['x-usage'])?.usage ?? [];
  if (v1) st.usageV1 = true;
  const usage: Usage[] = v1 ? [...v1.usage] : [];
  // A quota count is usage, not money: it goes out as `credits` and the cost stays `not reported`.
  const quota = st.costUnit === 'credits';
  if (quota && v1?.cost) usage.push({ unit: 'credits', quantity: v1.cost.amount });
  for (const u of legacy) {
    if (st.usageV1 && u.unit === 'tokens') continue;
    if (v1?.cost && u.unit === 'credits') continue;
    usage.push(u);
  }
  const cost = quota ? null : (v1?.cost ?? null);
  return usage.length || cost ? [{ kind: 'usage', usage, cost }] : [];
}

/** The agent's own reason for a failure, from the metadata of the failed status (`code`, and `retryable` when it said). */
function failureOf(meta: Json | undefined): { code?: string; retryable?: boolean } {
  const code = str(meta?.code)?.trim();
  return {
    ...(code ? { code } : {}),
    ...(typeof meta?.retryable === 'boolean' ? { retryable: meta.retryable } : {}),
  };
}

/** Accumulates streamed artifact chunks so each artifact is emitted once, complete. */
export class ArtifactAssembler {
  private bufs = new Map<
    string,
    { name: string; text: string[]; data: unknown[]; files: Uint8Array[]; mediaType?: string }
  >();

  /** Returns events for a finished artifact, or nothing while chunks are still arriving. */
  push(event: Json): GatewayEvent[] {
    const a = obj(event.artifact);
    if (!a) return [];
    const id = str(a.artifactId) ?? str(a.name) ?? 'artifact';
    // A fresh (non-append) chunk for an id still being assembled closes the earlier one instead of overwriting it.
    const earlier = event.append === true ? [] : this.flush(id);
    const cur = event.append === true ? this.bufs.get(id) : undefined;
    const buf = cur ?? { name: str(a.name) ?? id, text: [], data: [], files: [] };
    for (const p of Array.isArray(a.parts) ? a.parts : []) {
      const part = obj(p);
      if (!part) continue;
      if (part.kind === 'text' || typeof part.text === 'string')
        buf.text.push(str(part.text) ?? '');
      else if (part.kind === 'data' || part.data !== undefined) buf.data.push(part.data);
      else if (part.kind === 'file' || part.file !== undefined || part.raw !== undefined) {
        const f = obj(part.file) ?? part;
        const b64 = str(f.bytes) ?? str(f.raw);
        if (b64) buf.files.push(Uint8Array.from(Buffer.from(b64, 'base64')));
        buf.mediaType = str(f.mimeType) ?? str(f.mediaType) ?? buf.mediaType;
      }
    }
    this.bufs.set(id, buf);
    return [...earlier, ...(event.lastChunk === false ? [] : this.flush(id))];
  }

  flush(id?: string): GatewayEvent[] {
    const out: GatewayEvent[] = [];
    for (const [key, b] of [...this.bufs]) {
      if (id !== undefined && key !== id) continue;
      this.bufs.delete(key);
      const text = b.text.join('');
      if (text)
        out.push({
          kind: 'artifact',
          name: b.name,
          mediaType: 'text/plain',
          bytes: new TextEncoder().encode(text),
        });
      for (const d of b.data)
        out.push({ kind: 'artifact', name: b.name, mediaType: 'application/json', data: d });
      for (const f of b.files)
        out.push({
          kind: 'artifact',
          name: b.name,
          mediaType: b.mediaType ?? 'application/octet-stream',
          bytes: f,
        });
    }
    return out;
  }
}

export interface DecodeState {
  taskId?: string;
  contextId?: string;
  assembler: ArtifactAssembler;
  lastState?: TaskState;
  /** A `urn:a2a-wrapper:usage:v1` reading was seen on this stream, so legacy token counts are not added again. */
  usageV1?: boolean;
  /** What this agent's reported cost is counted in. Absent means USD. */
  costUnit?: CostUnit;
  /** Called once per request the agent put to a person, before the `input_required` state that carries it is returned. */
  onInteraction?: (e: { taskId: string; contextId?: string; request: InteractionRequest }) => void;
  /** Requests already reported on this stream, so a repeated status or a task snapshot does not report one twice. */
  seenInteractions?: Set<string>;
  /**
   * Requests this stream is the answer to. A wrapper opens the stream of a reply with a snapshot of the stored task, which
   * still reads `input-required` with the answered request, so that one is not a new question and is left out.
   */
  answeredInteractions?: Set<string>;
}

/** Sideband artifact names the wrappers publish (`trace.*`). Unknown ones are kept as status events, never dropped. */
function decodeTrace(name: string, event: Json): GatewayEvent[] {
  const a = obj(event.artifact);
  const dataPart = (Array.isArray(a?.parts) ? a!.parts : [])
    .map(obj)
    .find((p) => p && (p.kind === 'data' || p.data !== undefined));
  const data = obj(dataPart?.data) ?? {};
  const text = partsText(a?.parts);
  const tool = str(data.toolName);
  switch (name) {
    case 'trace.mcp.start':
      return [
        {
          kind: 'sideband',
          type: 'tool_call',
          ...(tool ? { toolName: tool } : {}),
          text: tool ?? 'tool call',
          raw: data,
        },
      ];
    case 'trace.mcp':
      return [
        {
          kind: 'sideband',
          type: 'tool_result',
          ...(tool ? { toolName: tool } : {}),
          ...(typeof data.isError === 'boolean' ? { isError: data.isError } : {}),
          ...(typeof data.durationMs === 'number' ? { durationMs: data.durationMs } : {}),
          text: tool ?? 'tool result',
          raw: data,
        },
      ];
    case 'trace.thinking':
    case 'trace.thought':
      return [
        {
          kind: 'sideband',
          type: 'thinking',
          text: text || str(data.text) || str(data.thought) || '',
          raw: data,
        },
      ];
    case 'trace.usage':
      return []; // per-call usage; the final `x-usage` summary is the single source of truth (avoids double counting)
    default:
      return [{ kind: 'sideband', type: 'status', text: text || name, raw: { name, ...data } }];
  }
}

/** One A2A stream event or task snapshot → zero or more gateway events. */
export function decodeEvent(event: Json, st: DecodeState): GatewayEvent[] {
  const out: GatewayEvent[] = [];
  st.taskId = str(event.taskId) ?? (event.kind === 'task' ? str(event.id) : undefined) ?? st.taskId;
  st.contextId = str(event.contextId) ?? st.contextId;
  const kind = str(event.kind);

  if (kind === 'artifact-update' || (kind === undefined && event.artifact)) {
    const name = str(obj(event.artifact)?.name) ?? '';
    return name.startsWith('trace.') ? decodeTrace(name, event) : st.assembler.push(event);
  }

  if (kind === 'message') {
    const text = partsText(event.parts);
    if (text)
      out.push({
        kind: 'artifact',
        name: 'message',
        mediaType: 'text/plain',
        bytes: new TextEncoder().encode(text),
      });
    st.taskId ??= `msg_${str(event.messageId) ?? 'reply'}`;
    out.push({
      kind: 'state',
      state: 'completed',
      taskId: st.taskId,
      ...(st.contextId ? { contextId: st.contextId } : {}),
    });
    st.lastState = 'completed';
    return out;
  }

  const status = obj(event.status);
  if (status || kind === 'status-update' || kind === 'task') {
    // A full task snapshot may carry finished artifacts.
    for (const art of Array.isArray(event.artifacts) ? event.artifacts : []) {
      const a = obj(art);
      if (a && !String(a.name ?? '').startsWith('trace.'))
        out.push(...st.assembler.push({ artifact: a, lastChunk: true }));
    }
    out.push(...usageOf(obj(event.metadata), st));
    if (status) {
      const state = mapState(status.state);
      const text = partsText(obj(status.message)?.parts);
      // Provisional wire format for a permission request (wrapper task W3): metadata["x-access-request"] = { path, mode? }.
      const ar = obj(obj(event.metadata)?.['x-access-request']);
      const accessPath = str(ar?.path);
      const request = state === 'input_required' ? decodeInteraction(event) : undefined;
      if (request && st.answeredInteractions?.has(request.id)) return out;
      if (st.taskId) {
        // Drain finished artifacts before a terminal state so consumers see them first.
        if (isTerminal(state)) out.unshift(...st.assembler.flush());
        out.push({
          kind: 'state',
          state,
          taskId: st.taskId,
          ...(st.contextId ? { contextId: st.contextId } : {}),
          ...(text ? { text } : {}),
          ...(state === 'failed' ? failureOf(obj(event.metadata)) : {}),
          ...(request ? { interaction: interactionOf(request) } : {}),
          ...(state === 'input_required' && accessPath
            ? {
                request: {
                  type: 'access' as const,
                  path: accessPath,
                  ...(ar?.mode === 'read' || ar?.mode === 'write' ? { mode: ar.mode } : {}),
                },
              }
            : {}),
        });
        st.lastState = state;
        if (request && !(st.seenInteractions ??= new Set()).has(request.id)) {
          st.seenInteractions.add(request.id);
          st.onInteraction?.({
            taskId: st.taskId,
            ...(st.contextId ? { contextId: st.contextId } : {}),
            request,
          });
        }
      }
    }
  }
  return out;
}

/** What the engine's port carries of a decoded request; `raw`, `schema`, `auth` and `replyCode` stay on `onInteraction`. */
function interactionOf(r: InteractionRequest): AgentInteraction {
  return {
    id: r.id,
    kind: r.kind,
    ...(r.title ? { title: r.title } : {}),
    ...(r.text ? { text: r.text } : {}),
    ...(r.tool ? { tool: r.tool } : {}),
    ...(r.risk ? { risk: r.risk } : {}),
    options: r.options.map(({ id, label, description, kind, allowsFeedback }) => ({
      id,
      label,
      ...(description ? { description } : {}),
      ...(kind ? { kind } : {}),
      ...(allowsFeedback ? { allowsFeedback } : {}),
    })),
    ...(r.questions ? { questions: r.questions } : {}),
    ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}),
  };
}

/** Parse SSE bytes into JSON-RPC `result` objects, skipping malformed frames. */
export async function* sseResults(
  body: ReadableStream<Uint8Array>,
  onError: (e: { code?: number; message: string }) => void,
): AsyncGenerator<Json> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const frames = function* (final: boolean) {
    const parts = buf.split(/\r?\n\r?\n/);
    buf = final ? '' : (parts.pop() ?? '');
    for (const part of final ? parts : parts) {
      const data = part
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('');
      if (data) yield data;
    }
  };
  const handle = function* (data: string): Generator<Json> {
    try {
      const env = obj(JSON.parse(data));
      const err = obj(env?.error);
      if (err)
        onError({
          ...(typeof err.code === 'number' ? { code: err.code } : {}),
          message: str(err.message) ?? 'A2A error',
        });
      const result = obj(env?.result);
      if (result) yield result;
    } catch {
      /* malformed frame: skip */
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (const d of frames(false)) yield* handle(d);
    }
    buf += dec.decode();
    for (const d of frames(true)) yield* handle(d);
  } finally {
    reader.releaseLock();
  }
}
