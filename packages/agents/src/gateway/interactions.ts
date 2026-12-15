type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Where the wrappers announce structured permission and question requests, and expect the replies. */
export const INTERACTION_EXTENSION = 'urn:a2a-wrapper:interaction:v1';

export interface InteractionOption {
  id: string;
  label: string;
  /** Only for a question's choices. */
  description?: string;
  /** `allow_once`, `allow_always`, `reject_once`, `reject_always`; other values are passed on as they came. */
  kind?: string;
  /** How far an `allow_*` reaches (`call`, `session`, `project`, ...). */
  scope?: string;
  /** A reject may carry text for the model. */
  allowsFeedback?: boolean;
  /** Choosing it also stops the turn. */
  interrupts?: boolean;
}

/** One entry of a `question` request (`AskUserQuestion`, `ask_user`, OpenCode's `question`). */
export interface InteractionQuestion {
  id: string;
  header?: string;
  prompt: string;
  options: { id: string; label: string; description?: string }[];
  multi?: boolean;
  allowFreeform?: boolean;
  /** The answer must never be logged or stored in clear. */
  secret?: boolean;
}

/**
 * A request an agent made to a person, in one shape for every wrapper. It comes from the `urn:a2a-wrapper:interaction:v1`
 * data part of an `input-required` (or `auth-required`) status.
 */
export interface InteractionRequest {
  /** The wrapper's id for it; a reply must name it. */
  id: string;
  /** `permission`, `confirm`, `question`, `form`, `auth`, or a kind this version does not know. */
  kind: 'permission' | 'question' | (string & {});
  title?: string;
  /** The longer description. */
  text?: string;
  /** What the agent wants to run, when the request is about a tool call. */
  tool?: { name: string; input?: unknown };
  /** `low`, `medium` or `high`, the same on every wrapper. */
  risk?: string;
  /** Choices of a permission or confirm. Empty for a question, which has `questions`. */
  options: InteractionOption[];
  questions?: InteractionQuestion[];
  /** A flat JSON schema, for a `form`. */
  schema?: unknown;
  /** A sign-in the person has to do elsewhere. */
  auth?: { service: string; url?: string; userCode?: string; instructions?: string };
  /** The code a text reply needs to approve (`1 K7M2`). Structured replies do not need it. */
  replyCode?: string;
  /** ISO time after which the wrapper treats the request as unanswered. */
  expiresAt?: string;
  /** The data part as it arrived. */
  raw: unknown;
}

const options = (v: unknown): InteractionOption[] =>
  (Array.isArray(v) ? v : []).flatMap((x) => {
    const o = obj(x);
    const id = str(o?.id);
    const label = str(o?.label);
    if (!o || !id || !label) return [];
    return [
      {
        id,
        label,
        ...(str(o.description) ? { description: str(o.description)! } : {}),
        ...(str(o.kind) ? { kind: str(o.kind)! } : {}),
        ...(str(o.scope) ? { scope: str(o.scope)! } : {}),
        ...(typeof o.allowsFeedback === 'boolean' ? { allowsFeedback: o.allowsFeedback } : {}),
        ...(typeof o.interrupts === 'boolean' ? { interrupts: o.interrupts } : {}),
      },
    ];
  });

const questions = (v: unknown): InteractionQuestion[] =>
  (Array.isArray(v) ? v : []).flatMap((x) => {
    const q = obj(x);
    const id = str(q?.id);
    const prompt = str(q?.prompt);
    if (!q || !id || !prompt) return [];
    return [
      {
        id,
        ...(str(q.header) ? { header: str(q.header)! } : {}),
        prompt,
        options: options(q.options).map(({ id: oid, label, description }) => ({
          id: oid,
          label,
          ...(description ? { description } : {}),
        })),
        ...(typeof q.multi === 'boolean' ? { multi: q.multi } : {}),
        ...(typeof q.allowFreeform === 'boolean' ? { allowFreeform: q.allowFreeform } : {}),
        ...(typeof q.secret === 'boolean' ? { secret: q.secret } : {}),
      },
    ];
  });

/** The message parts of whatever was passed: a stream event, a task, a status, a message or a list of parts. */
function partsOf(input: unknown): unknown[] {
  if (Array.isArray(input)) return input;
  const o = obj(input);
  if (!o) return [];
  if (Array.isArray(o.parts)) return o.parts;
  const status = obj(o.status) ?? (o.message !== undefined ? o : undefined);
  const message = obj(status?.message);
  return Array.isArray(message?.parts) ? message.parts : [];
}

/**
 * Reads the structured request of an `input-required` status: the data part `{ version: 1, interactionId, interaction }`
 * next to the text. Takes a stream event or task in the codec's plain shape, a status, a message or its parts. Returns
 * `undefined` for a status without one (a plain question in text, an older wrapper) and for one that cannot be answered
 * (no id, a permission without options, a question without questions): the text is then all there is.
 */
export function decodeInteraction(input: unknown): InteractionRequest | undefined {
  for (const p of partsOf(input)) {
    const part = obj(p);
    if (!part || (part.kind !== 'data' && part.data === undefined)) continue;
    const payload = obj(part.data);
    const i = obj(payload?.interaction);
    if (!payload || !i) continue;
    // A version this code does not know may have moved fields; better the text than a wrong reading.
    if (payload.version !== undefined && payload.version !== 1) continue;
    const id = str(i.id) ?? str(payload.interactionId);
    const kind = str(i.kind);
    if (!id || !kind) continue;

    const opts = options(i.options);
    const qs = questions(i.questions);
    const schema = obj(i.schema);
    const auth = obj(i.auth);
    const optionBased = kind === 'permission' || kind === 'confirm';
    if (optionBased && opts.length === 0) continue;
    if (kind === 'question' && qs.length === 0) continue;
    if (kind === 'form' && !obj(schema?.properties)) continue;
    if (kind === 'auth' && !str(auth?.service)) continue;

    const s = obj(i.subject);
    const toolName = str(s?.tool) ?? str(s?.mcpTool) ?? str(s?.action) ?? str(s?.command);
    const rest = Object.fromEntries(Object.entries(s ?? {}).filter(([k]) => k !== 'tool'));
    return {
      id,
      kind,
      ...(str(i.title) ? { title: str(i.title)! } : {}),
      ...(str(i.description) ? { text: str(i.description)! } : {}),
      ...(toolName
        ? { tool: { name: toolName, ...(Object.keys(rest).length ? { input: rest } : {}) } }
        : {}),
      ...(str(s?.risk) ? { risk: str(s?.risk)! } : {}),
      options: opts,
      ...(qs.length ? { questions: qs } : {}),
      ...(schema ? { schema } : {}),
      ...(auth && str(auth.service)
        ? {
            auth: {
              service: str(auth.service)!,
              ...(str(auth.url) ? { url: str(auth.url)! } : {}),
              ...(str(auth.userCode) ? { userCode: str(auth.userCode)! } : {}),
              ...(str(auth.instructions) ? { instructions: str(auth.instructions)! } : {}),
            },
          }
        : {}),
      ...(str(i.replyCode) ? { replyCode: str(i.replyCode)! } : {}),
      ...(str(i.expiresAt) ? { expiresAt: str(i.expiresAt)! } : {}),
      raw: payload,
    };
  }
  return undefined;
}

/** What `replyInteraction` sends. Give one of `optionId`, `answers`, `values`, `declined`, `dismissed` or `text`. */
export interface InteractionReply {
  /** The task that is waiting, from the `input-required` state. */
  taskId: string;
  contextId?: string;
  /** `InteractionRequest.id`. */
  interactionId: string;
  /** A permission's choice. Needs no reply code. */
  optionId?: string;
  /** Answers of a `question`, by question id. Free text goes in `text` or `freeText`. */
  answers?: Record<string, { optionIds?: string[]; text?: string; freeText?: string }>;
  /** Values of a `form`. */
  values?: Record<string, unknown>;
  declined?: boolean;
  dismissed?: boolean;
  /** With `optionId` or `declined`: what the model is told. Alone: a text reply (`1 K7M2`, `no`, a free answer). */
  text?: string;
  /** Fixed message id, so a repeat of the same reply is recognisable to the agent. */
  messageId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * The reply message parts, in the plain JSON the SDK reads. A structured reply is one data part naming the interaction
 * (the wrapper ignores a text part next to it). Text alone is only a reply when it is an option number, id or label, an
 * `allow` with the reply code, or a free answer to a single question.
 */
export function replyParts(r: InteractionReply): Json[] {
  const structured: Json = { interactionId: r.interactionId };
  if (r.optionId !== undefined) {
    structured.optionId = r.optionId;
    if (r.text) structured.feedback = r.text;
  } else if (r.answers !== undefined) structured.answers = r.answers;
  else if (r.values !== undefined) structured.values = r.values;
  else if (r.declined) {
    structured.declined = true;
    if (r.text) structured.feedback = r.text;
  } else if (r.dismissed) structured.dismissed = true;
  else if (r.text) return [{ text: r.text, mediaType: 'text/plain' }];
  else throw new TypeError('A reply needs optionId, answers, values, declined, dismissed or text');
  return [{ data: structured, mediaType: 'application/json' }];
}
