import { z } from 'zod';

import { API_BASE_PATH } from './primitives.js';
import {
  agentInstanceId,
  humanMessage,
  requestId,
  runId,
  runnerStreamId,
  serverStreamId,
  seq,
  streamAbortCode,
  streamId,
} from './common.js';
import { logicalEndpoint } from './control.js';
import { CHANGES_OBJECT_PATH } from './changes.js';

/**
 * Endpoints only the runner itself calls, for its own business: never named in a spawn, never given a stand-in, never
 * reachable by an agent. `changes` takes the bodies of a turn's workspace changes (feature `workspace.changes`).
 */
export const RUNNER_ONLY_ENDPOINTS = ['changes'] as const;
export const streamEndpoint = z.enum([...logicalEndpoint.options, ...RUNNER_ONLY_ENDPOINTS]);
export type StreamEndpoint = z.infer<typeof streamEndpoint>;
export const isRunnerOnlyEndpoint = (e: string): boolean =>
  (RUNNER_ONLY_ENDPOINTS as readonly string[]).includes(e);

/**
 * HTTP streams: one HTTP exchange carried over the link. Not a tunnel. The control plane may open a stream only to an
 * agent, named by instance id; a runner may open one only to a named endpoint of the control plane or, with the
 * `relay.agent` feature, to another agent of the same run, named by instance id. No frame has a field for a host, a
 * port or a URL.
 */

// ---- Headers ---------------------------------------------------------------

/** Request headers that cross the link. Anything else is dropped by the sender and refused by the receiver. */
export const REQUEST_HEADERS = [
  'accept',
  'content-type',
  'cache-control',
  'last-event-id',
  'mcp-session-id',
  'mcp-protocol-version',
  'a2a-version',
  'a2a-extensions',
  'x-a2a-extensions',
  'traceparent',
  'tracestate',
  'x-request-id',
] as const;

/** Response headers that cross the link. */
export const RESPONSE_HEADERS = [
  'content-type',
  'cache-control',
  'mcp-session-id',
  'mcp-protocol-version',
  'a2a-version',
  'a2a-extensions',
  'x-a2a-extensions',
  'retry-after',
  'allow',
  'traceparent',
  'x-request-id',
] as const;

const headerValue = z
  .string()
  .max(8192)
  .refine((v) => !/[\r\n\0]/.test(v), { message: 'a header value has no line breaks' });

/** Name and value pairs, names in lower case, in order. A name may repeat. */
const headerList = (allowed: readonly string[]) =>
  z
    .array(
      z.tuple([
        z.string().refine((n) => allowed.includes(n), {
          message: 'this header does not cross the link',
        }),
        headerValue,
      ]),
    )
    .max(64)
    .default([]);

export const requestHeaders = headerList(REQUEST_HEADERS);
export const responseHeaders = headerList(RESPONSE_HEADERS);
export type HeaderList = [string, string][];

// ---- Paths -----------------------------------------------------------------

const hasDotSegment = (path: string): boolean => {
  const bare = path.split('?')[0]!;
  let decoded: string;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    return true;
  }
  return decoded.split(/[\\/]/).some((s) => s === '..' || s === '.');
};

/**
 * A path on the target's own listener, in origin form (`/x/y?z`). It cannot name another host: no scheme, no
 * authority, no `//`, no backslash, no dot segments.
 */
export const originPath = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (p) =>
      p.startsWith('/') &&
      !p.startsWith('//') &&
      !p.includes('\\') &&
      !p.includes('#') &&
      !/[\0-\x20\x7f]/.test(p) &&
      !hasDotSegment(p),
    { message: 'must be an absolute path on the target, with no host and no dot segments' },
  );

/** What an agent may be asked over A2A: any path of its own listener, read or post. */
export const AGENT_METHODS = ['GET', 'POST'] as const;

/** What a runner may ask of each endpoint. */
export const ENDPOINT_RULES: Record<
  StreamEndpoint,
  { methods: readonly string[]; path: RegExp; description: string }
> = {
  mcp: {
    methods: ['GET', 'POST', 'DELETE'],
    path: /^\/mcp$/,
    description: 'The MCP endpoint of the run (streamable HTTP).',
  },
  events: {
    methods: ['POST'],
    path: /^\/agent-events$/,
    description: 'The event sink: activity and usage events of an agent.',
  },
  artifacts: {
    methods: ['GET'],
    path: new RegExp(`^${API_BASE_PATH}/artifacts/[A-Za-z0-9_-]{1,128}/content(\\?[^#]*)?$`),
    description:
      'Content of an artifact the run was given: by a one-use ticket (a link an agent was handed), or, with none, an attachment the spawn named in `inputs`.',
  },
  changes: {
    methods: ['POST'],
    path: CHANGES_OBJECT_PATH,
    description:
      "One body of a turn's workspace changes, addressed by the sha256 of its bytes (feature `workspace.changes`). The runner calls it, never an agent.",
  },
};

// ---- Frames ----------------------------------------------------------------

/**
 * Whether the opener may ever open this request again. `never`: the request does something (an A2A message, an MCP
 * tool call), so it is opened once; if its fate is unknown the opener finds out another way and does not repeat it.
 * `idempotent`: reading, or a write the receiver de-duplicates (events carry their own id), so it may be opened again
 * under the same `requestId`.
 */
export const replayPolicy = z.enum(['never', 'idempotent']);
export type ReplayPolicy = z.infer<typeof replayPolicy>;

const openCommon = {
  t: z.literal('http.open'),
  seq,
  requestId,
  replay: replayPolicy,
  headers: requestHeaders,
  /** No body follows: the opener sends nothing more on this stream except, perhaps, an abort. */
  noBody: z.boolean().default(false),
};

/** Control plane to runner: an A2A request for one agent this runner started for this run. */
export const agentStreamOpen = z.object({
  ...openCommon,
  stream: serverStreamId,
  target: z.object({ kind: z.literal('agent'), agentInstanceId }),
  /** The run the request is for. The runner refuses when the agent was not started for it. */
  runId,
  method: z.enum(AGENT_METHODS),
  path: originPath,
});
export type AgentStreamOpen = z.infer<typeof agentStreamOpen>;

const endpointTarget = z.object({ kind: z.literal('endpoint'), endpoint: streamEndpoint });
/** The agent that is called. An instance id, never an address. */
const agentTarget = z.object({ kind: z.literal('agent'), agentInstanceId });
/** Who is calling: the agent whose stand-in received the request, and its run. Stated by the runner, not by the agent. */
const callerBinding = z.object({ runId, agentInstanceId });

type RefineCtx = { addIssue: (issue: { code: 'custom'; path: string[]; message: string }) => void };

/** The methods and paths of the endpoint a stream names. */
function checkEndpointOpen(
  open: { target: { endpoint: StreamEndpoint }; method: string; path: string },
  ctx: RefineCtx,
): void {
  const rule = ENDPOINT_RULES[open.target.endpoint];
  if (!rule.methods.includes(open.method))
    ctx.addIssue({
      code: 'custom',
      path: ['method'],
      message: `${open.method} is not allowed on the ${open.target.endpoint} endpoint`,
    });
  if (!rule.path.test(open.path))
    ctx.addIssue({
      code: 'custom',
      path: ['path'],
      message: `not a path of the ${open.target.endpoint} endpoint`,
    });
}

/** Runner to control plane: a request an agent made to a stand-in. */
export const endpointStreamOpen = z
  .object({
    ...openCommon,
    stream: runnerStreamId,
    target: endpointTarget,
    binding: callerBinding,
    method: z.enum(['GET', 'POST', 'DELETE']),
    path: originPath,
  })
  .superRefine(checkEndpointOpen);
export type EndpointStreamOpen = z.infer<typeof endpointStreamOpen>;

/**
 * Runner to control plane, with the `relay.agent` feature: an A2A request an agent made to the stand-in of a peer that
 * runs on another runner. The control plane relays it to the runner that holds the peer if, and only if, its own
 * records say so (`authorizeRelayStream`): caller and callee are agents of the same run and organisation, and the
 * caller's spawn named the callee as a peer.
 */
export const relayStreamOpen = z.object({
  ...openCommon,
  stream: runnerStreamId,
  target: agentTarget,
  binding: callerBinding,
  method: z.enum(AGENT_METHODS),
  path: originPath,
});
export type RelayStreamOpen = z.infer<typeof relayStreamOpen>;

export type RunnerStreamOpen = EndpointStreamOpen | RelayStreamOpen;

/**
 * Either stream a runner may open, as one frame: the target says which (`endpoint`: an endpoint of the control plane;
 * `agent`: an agent on another runner, relayed). What it parses is an `EndpointStreamOpen` or a `RelayStreamOpen`.
 */
export const runnerStreamOpen = z
  .object({
    ...openCommon,
    stream: runnerStreamId,
    target: z.discriminatedUnion('kind', [endpointTarget, agentTarget]),
    binding: callerBinding,
    method: z.enum(['GET', 'POST', 'DELETE']),
    path: originPath,
  })
  .superRefine((open, ctx) => {
    if (open.target.kind === 'endpoint')
      return checkEndpointOpen({ ...open, target: open.target }, ctx);
    if (!(AGENT_METHODS as readonly string[]).includes(open.method))
      ctx.addIssue({
        code: 'custom',
        path: ['method'],
        message: `${open.method} is not sent to an agent`,
      });
  });

/** The answer's status and headers. Sent once, by the end that did not open the stream. */
export const httpHead = z.object({
  t: z.literal('http.head'),
  seq,
  stream: streamId,
  status: z.int().min(200).max(599),
  headers: responseHeaders,
});
export type HttpHead = z.infer<typeof httpHead>;

/** A piece of a body: the request's when the opener sends it, the response's otherwise. It uses stream credit. */
export const httpData = z
  .object({
    t: z.literal('http.data'),
    seq,
    stream: streamId,
    /** `utf8` for text that ends on a character boundary; `base64` for anything else. */
    encoding: z.enum(['utf8', 'base64']),
    data: z.string().min(1),
  })
  .refine((f) => f.encoding !== 'base64' || z.base64().safeParse(f.data).success, {
    path: ['data'],
    message: 'not base64',
  });
export type HttpData = z.infer<typeof httpData>;

/** This end has sent its whole body. A stream is finished when both ends have sent `http.end`. */
export const httpEnd = z.object({ t: z.literal('http.end'), seq, stream: streamId });
export type HttpEnd = z.infer<typeof httpEnd>;

/** The stream is over, now, in both directions. Either end may send it. */
export const httpAbort = z.object({
  t: z.literal('http.abort'),
  seq,
  stream: streamId,
  code: streamAbortCode,
  message: humanMessage.optional(),
  /**
   * From the end that received the request: `false` promises that none of it reached the agent or endpoint, so opening
   * it again is safe even with `replay: never`. Absent or `true`: it may have been delivered.
   */
  dispatched: z.boolean().optional(),
});
export type HttpAbort = z.infer<typeof httpAbort>;

/** Body bytes a `http.data` frame counts against the stream's credit: its size before encoding. */
export function httpDataBytes(frame: Pick<HttpData, 'encoding' | 'data'>): number {
  if (frame.encoding === 'utf8') return new TextEncoder().encode(frame.data).length;
  const s = frame.data;
  const padding = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.floor((s.length * 3) / 4) - padding;
}
