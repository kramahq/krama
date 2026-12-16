/**
 * What the runner can tell of an agent's turns from the A2A traffic it forwards: when a message that starts one goes in,
 * and the state of the task as the agent's answers report it. It reads and never changes what is forwarded. A2A has two
 * spellings of the same things (version 0.3: `message/send`, `working`, `input-required`; version 1: `SendMessage`,
 * `TASK_STATE_WORKING`, ...), and both are understood.
 */

const START_RPC = new Set([
  'SendMessage',
  'SendStreamingMessage',
  'message/send',
  'message/stream',
]);

export interface TurnStart {
  messageId?: string;
  taskId?: string;
}

/** Whether a request to an agent starts a turn (it sends a message), and which message and task it names. */
export function classifyTurnStart(
  method: string,
  path: string,
  body: Uint8Array | undefined,
): TurnStart | undefined {
  if (method !== 'POST') return undefined;
  let json: unknown;
  try {
    json = body && body.length ? JSON.parse(new TextDecoder().decode(body)) : undefined;
  } catch {
    json = undefined;
  }
  const obj = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const name = typeof obj['method'] === 'string' ? obj['method'] : undefined;
  const bare = path.split('?')[0]!;
  const rest = !name && /\/message:(send|stream)$/.test(bare);
  if (!(name && START_RPC.has(name)) && !rest) return undefined;
  const params = (rest ? obj : (obj['params'] as Record<string, unknown> | undefined)) ?? {};
  const message = (params['message'] ?? {}) as Record<string, unknown>;
  const messageId = typeof message['messageId'] === 'string' ? message['messageId'] : undefined;
  const taskId = typeof message['taskId'] === 'string' ? message['taskId'] : undefined;
  return { ...(messageId ? { messageId } : {}), ...(taskId ? { taskId } : {}) };
}

/** A task state as the two versions of A2A spell it, in one spelling: `input-required`, `completed`, `working`. */
export function normaliseState(state: string): string {
  return state
    .toLowerCase()
    .replace(/^task_state_/, '')
    .replaceAll('_', '-')
    .replace('cancelled', 'canceled');
}

/** The states in which the agent has finished, or has stopped to wait for someone: a turn ends there. */
const ENDS_TURN = new Set([
  'completed',
  'failed',
  'canceled',
  'rejected',
  'input-required',
  'auth-required',
]);
export const endsTurn = (state: string): boolean => ENDS_TURN.has(normaliseState(state));

export interface ObservedState {
  taskId?: string;
  state: string;
}

/** Every task state an A2A message mentions (a task, a status update, a stream event), found by shape. */
export function statesIn(value: unknown, depth = 0): ObservedState[] {
  if (!value || typeof value !== 'object' || depth > 6) return [];
  if (Array.isArray(value)) return value.flatMap((v) => statesIn(v, depth + 1));
  const o = value as Record<string, unknown>;
  const out: ObservedState[] = [];
  const status = o['status'];
  if (status && typeof status === 'object') {
    const state = (status as Record<string, unknown>)['state'];
    if (typeof state === 'string') {
      const id =
        typeof o['taskId'] === 'string'
          ? o['taskId']
          : typeof o['id'] === 'string'
            ? o['id']
            : undefined;
      out.push({ ...(id ? { taskId: id } : {}), state: normaliseState(state) });
    }
  }
  for (const [k, v] of Object.entries(o)) {
    // A task's history and artifacts are what the agent said, not states of the task.
    if (k === 'status' || k === 'history' || k === 'artifacts' || k === 'metadata') continue;
    out.push(...statesIn(v, depth + 1));
  }
  return out;
}

const MAX_JSON = 4 * 1024 * 1024;
const MAX_EVENT = 2 * 1024 * 1024;

/**
 * Reads an agent's answer as it is forwarded: one JSON document, or a stream of server-sent events. It keeps only what
 * it needs (the states) and gives up quietly on anything it cannot read.
 */
export class StateScanner {
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private readonly sse: boolean;
  private dead = false;
  readonly states: ObservedState[] = [];

  constructor(
    contentType: string | null | undefined,
    private readonly onState?: (s: ObservedState) => void,
  ) {
    this.sse = /text\/event-stream/i.test(contentType ?? '');
  }

  push(chunk: Uint8Array): void {
    if (this.dead) return;
    this.buffer += this.decoder.decode(chunk, { stream: true });
    if (this.sse) this.drainEvents(false);
    else if (this.buffer.length > MAX_JSON) this.dead = true;
  }

  end(): void {
    if (this.dead) return;
    this.buffer += this.decoder.decode();
    if (this.sse) return this.drainEvents(true);
    this.read(this.buffer);
    this.buffer = '';
  }

  private drainEvents(last: boolean): void {
    const text = this.buffer.replace(/\r\n?/g, '\n');
    const parts = text.split('\n\n');
    this.buffer = last ? '' : (parts.pop() ?? '');
    if (this.buffer.length > MAX_EVENT) this.dead = true;
    for (const part of parts) {
      const data = part
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) this.read(data);
    }
  }

  private read(text: string): void {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return;
    }
    for (const s of statesIn(json)) {
      this.states.push(s);
      this.onState?.(s);
    }
  }
}
