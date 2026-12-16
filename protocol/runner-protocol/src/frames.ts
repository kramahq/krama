import { z } from 'zod';

import {
  CONTROL_STREAM,
  closeCode,
  correlationId,
  humanMessage,
  runnerStreamId,
  seq,
  seqPosition,
  serverStreamId,
  streamId,
  type RunnerKind,
} from './common.js';
import {
  RUNNER_EVENTS,
  RUNNER_METHODS,
  SERVER_METHODS,
  controlError,
  type ControlError,
  type ParamsOf,
  type ResultOf,
  type RunnerEvent,
  type RunnerMethod,
  type ServerMethod,
} from './control.js';
import { hello, reject, welcome, type Hello, type Reject, type Welcome } from './handshake.js';
import {
  agentStreamOpen,
  httpAbort,
  httpData,
  httpEnd,
  httpHead,
  runnerStreamOpen,
  type AgentStreamOpen,
  type EndpointStreamOpen,
  type HttpAbort,
  type HttpData,
  type HttpEnd,
  type HttpHead,
  type RelayStreamOpen,
} from './http.js';

/**
 * The frames of the link, per direction. One frame is one JSON text message of the transport. A frame is either part
 * of the handshake, a link frame (no sequence number: it may be lost and nothing depends on it arriving), or a
 * sequenced frame (numbered, acknowledged, and sent again after a drop until acknowledged).
 */

// ---- Link frames -----------------------------------------------------------

/** "I have received, in order, everything up to and including `ack`." Cumulative, so a lost one is harmless. */
export const ack = z.object({ t: z.literal('ack'), ack: seqPosition });
export type Ack = z.infer<typeof ack>;

export const ping = z.object({ t: z.literal('ping'), nonce: z.string().min(1).max(64) });
export const pong = z.object({ t: z.literal('pong'), nonce: z.string().min(1).max(64) });
export type Ping = z.infer<typeof ping>;
export type Pong = z.infer<typeof pong>;

/** The last frame of a connection. The session may still be resumed on a new connection when `reconnect` says so. */
export const close = z.object({
  t: z.literal('close'),
  code: closeCode,
  message: humanMessage.optional(),
  /** Absent: do not reconnect without a change (a new credential, a new version). */
  reconnect: z.object({ afterMs: z.int().nonnegative().default(0) }).optional(),
});
export type Close = z.infer<typeof close>;

/** Lets the other end send `bytes` more body bytes on `stream`. Adds to what it already had. Sequenced, so never lost. */
export const credit = z.object({
  t: z.literal('credit'),
  seq,
  stream: streamId,
  bytes: z.int().positive(),
});
export type Credit = z.infer<typeof credit>;

// ---- Control frames --------------------------------------------------------

const control = { seq, stream: z.literal(CONTROL_STREAM), id: correlationId };

const requests = (methods: Record<string, { params: z.ZodType }>) =>
  Object.entries(methods).map(([method, m]) =>
    z.object({
      t: z.literal('req'),
      ...control,
      method: z.literal(method),
      params: m.params,
      /** The requester stops waiting after this long and treats the outcome as unknown. */
      deadlineMs: z.int().positive().optional(),
    }),
  );

const responses = (methods: Record<string, { result: z.ZodType }>) =>
  Object.entries(methods).map(([method, m]) =>
    z.object({ t: z.literal('res'), ...control, method: z.literal(method), result: m.result }),
  );

const failure = z.object({
  t: z.literal('err'),
  ...control,
  /** The method of the request, as it was sent (it may be one this end does not know). */
  method: z.string().max(64),
  error: controlError,
});

const events = Object.entries(RUNNER_EVENTS).map(([event, data]) =>
  z.object({
    t: z.literal('evt'),
    seq,
    stream: z.literal(CONTROL_STREAM),
    event: z.literal(event),
    data,
  }),
);

type Variants = [z.ZodObject, ...z.ZodObject[]];
const by = (key: string, variants: z.ZodObject[]) =>
  z.discriminatedUnion(key, variants as unknown as Variants);
const byMethod = (variants: z.ZodObject[]) => by('method', variants);

// ---- Types -----------------------------------------------------------------

interface Controlled {
  seq: number;
  stream: 0;
  id: string;
}
export type RequestFrame<M extends ServerMethod | RunnerMethod> = Controlled & {
  t: 'req';
  method: M;
  params: ParamsOf<M>;
  deadlineMs?: number;
};
export type ResponseFrame<M extends ServerMethod | RunnerMethod> = Controlled & {
  t: 'res';
  method: M;
  result: ResultOf<M>;
};
export type ErrorFrame = Controlled & { t: 'err'; method: string; error: ControlError };
export type EventFrame<E extends RunnerEvent = RunnerEvent> = {
  [K in E]: {
    t: 'evt';
    seq: number;
    stream: 0;
    event: K;
    data: z.infer<(typeof RUNNER_EVENTS)[K]>;
  };
}[E];

type Each<M extends ServerMethod | RunnerMethod, F extends 'req' | 'res'> = {
  [K in M]: F extends 'req' ? RequestFrame<K> : ResponseFrame<K>;
}[M];

/** Every frame the control plane may send to a runner. */
export type ToRunnerFrame =
  | Welcome
  | Reject
  | Ack
  | Ping
  | Pong
  | Close
  | Credit
  | Each<ServerMethod, 'req'>
  | Each<RunnerMethod, 'res'>
  | ErrorFrame
  | AgentStreamOpen
  | HttpHead
  | HttpData
  | HttpEnd
  | HttpAbort;

/** Every frame a runner may send to the control plane. */
export type ToServerFrame =
  | Hello
  | Ack
  | Ping
  | Pong
  | Close
  | Credit
  | Each<RunnerMethod, 'req'>
  | Each<ServerMethod, 'res'>
  | ErrorFrame
  | EventFrame
  | EndpointStreamOpen
  | RelayStreamOpen
  | HttpHead
  | HttpData
  | HttpEnd
  | HttpAbort;

export type RunnerFrame = ToRunnerFrame | ToServerFrame;
export type Direction = 'toRunner' | 'toServer';

// ---- Schemas ---------------------------------------------------------------

/** The response head comes from the end that did not open the stream, so its stream id has the opener's parity. */
const headFromRunner = httpHead.extend({ stream: serverStreamId });
const headFromServer = httpHead.extend({ stream: runnerStreamId });

const methodOf = (v: z.ZodObject): string => (v.shape.method as z.ZodLiteral<string>).value;
const withoutSecretValues = (variants: z.ZodObject[]) =>
  variants.filter((v) => methodOf(v) !== 'secret.request');

const toRunner = (withSecrets: boolean) =>
  z.discriminatedUnion('t', [
    welcome,
    reject,
    ack,
    ping,
    pong,
    close,
    credit,
    byMethod(requests(SERVER_METHODS)),
    byMethod(
      withSecrets ? responses(RUNNER_METHODS) : withoutSecretValues(responses(RUNNER_METHODS)),
    ),
    failure,
    agentStreamOpen,
    headFromServer,
    httpData,
    httpEnd,
    httpAbort,
  ]) as unknown as z.ZodType<ToRunnerFrame>;

/** Frames from the control plane to a hosted runner: the only schema in which a secret value can appear. */
export const toHostedRunnerFrame = toRunner(true);
/** Frames from the control plane to a client or in-process runner: no frame can carry a secret value. */
export const toRunnerFrameWithoutSecrets = toRunner(false);

/** The schema for frames sent to a runner of this kind. */
export const toRunnerFrame = (kind: RunnerKind): z.ZodType<ToRunnerFrame> =>
  kind === 'hosted' ? toHostedRunnerFrame : toRunnerFrameWithoutSecrets;

/** Frames from a runner to the control plane. */
export const toServerFrame = z.discriminatedUnion('t', [
  hello,
  ack,
  ping,
  pong,
  close,
  credit,
  byMethod(requests(RUNNER_METHODS)),
  byMethod(responses(SERVER_METHODS)),
  failure,
  by('event', events),
  runnerStreamOpen,
  headFromRunner,
  httpData,
  httpEnd,
  httpAbort,
]) as unknown as z.ZodType<ToServerFrame>;

const UNSEQUENCED = ['hello', 'welcome', 'reject', 'ack', 'ping', 'pong', 'close'] as const;
type Unsequenced = (typeof UNSEQUENCED)[number];

/** Whether a frame is numbered, acknowledged and sent again after a drop. */
export const isSequenced = <F extends RunnerFrame>(
  frame: F,
): frame is Exclude<F, { t: Unsequenced }> => !(UNSEQUENCED as readonly string[]).includes(frame.t);

/** Whether a frame belongs to an HTTP stream (it then has a stream id of 1 or more). */
export const isStreamFrame = (
  frame: RunnerFrame,
): frame is Extract<RunnerFrame, { t: `http.${string}` | 'credit' }> =>
  frame.t === 'credit' || frame.t.startsWith('http.');
