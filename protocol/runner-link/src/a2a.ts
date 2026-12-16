import { createHash, randomUUID } from 'node:crypto';
import type { ReplayPolicy } from '@kramahq/runner-protocol';

/**
 * What the link needs to know about A2A, wherever a call to an agent is opened: on the control plane (the gateway's call
 * through the hub) and on a runner (an agent's call to a peer on another runner, relayed). Both ends classify a request
 * the same way, so the never-resend rule (PROTOCOL.md 5) means the same on every hop.
 */

/** A2A methods that do something to the agent: opened once, never again (ADR-0030, PROTOCOL.md 5). */
const NEVER_RPC = new Set([
  'SendMessage',
  'SendStreamingMessage',
  'CancelTask',
  'message/send',
  'message/stream',
  'tasks/cancel',
  'SetTaskPushNotificationConfig',
  'CreateTaskPushNotificationConfig',
  'DeleteTaskPushNotificationConfig',
  'tasks/pushNotificationConfig/set',
  'tasks/pushNotificationConfig/delete',
]);
/** A2A methods that only read or observe: the card, `GetTask`, `SubscribeToTask`, `ListTasks`. */
const IDEMPOTENT_RPC = new Set([
  'GetTask',
  'ListTasks',
  'SubscribeToTask',
  'GetExtendedAgentCard',
  'GetTaskPushNotificationConfig',
  'ListTaskPushNotificationConfig',
  'tasks/get',
  'tasks/list',
  'tasks/resubscribe',
  'agent/getAuthenticatedExtendedCard',
  'tasks/pushNotificationConfig/get',
  'tasks/pushNotificationConfig/list',
]);

const hashId = (prefix: string, ...parts: string[]): string =>
  `${prefix}${createHash('sha256').update(parts.join('\n')).digest('base64url').slice(0, 40)}`;
const randomId = (): string => `r${randomUUID().replaceAll('-', '')}`;

export interface A2AClassification {
  replay: ReplayPolicy;
  requestId: string;
  /** The JSON-RPC method, when the body is one. */
  rpc?: string;
  /** The A2A `messageId` of a send or a reply, when the body carries one. */
  messageId?: string;
}

/**
 * Whether an A2A request may ever be opened again, and the id that names it. A send (or a reply) is named by its A2A
 * `messageId`, so the same message to the same agent is opened at most once whatever the caller does; everything that
 * does something and is not recognised is `never` too. Reads are `idempotent`.
 */
export function classifyA2A(
  agentInstanceId: string,
  method: string,
  path: string,
  body: string | undefined,
): A2AClassification {
  if (method === 'GET') return { replay: 'idempotent', requestId: randomId() };
  let rpc: { method?: unknown; params?: { message?: { messageId?: unknown } } } | undefined;
  try {
    rpc = body ? (JSON.parse(body) as typeof rpc) : undefined;
  } catch {
    rpc = undefined;
  }
  const name = typeof rpc?.method === 'string' ? rpc.method : undefined;
  const named = name ? { rpc: name } : {};
  const bare = path.split('?')[0]!;
  // HTTP+JSON: `POST /tasks/{id}:subscribe` observes; `message:send`, `message:stream` and `:cancel` act.
  const restRead = !name && /:subscribe$/.test(bare);
  if ((name && IDEMPOTENT_RPC.has(name)) || restRead)
    return { replay: 'idempotent', requestId: randomId(), ...named };
  const restMessage = !name && /\/message:(send|stream)$/.test(bare);
  const messageId =
    (name && NEVER_RPC.has(name)) || restMessage
      ? (rpc?.params?.message?.messageId ??
        (rpc as { message?: { messageId?: unknown } } | undefined)?.message?.messageId)
      : undefined;
  const sent = typeof messageId === 'string' && messageId ? messageId : undefined;
  return {
    replay: 'never',
    requestId: sent ? hashId('m', agentInstanceId, sent) : randomId(),
    ...named,
    ...(sent ? { messageId: sent } : {}),
  };
}

/**
 * An id for the next hop of a request that is relayed, derived from the id it arrived under: the same request relayed
 * again (it never should be) gets the same id, so the receiver's record of `never` requests still catches it.
 */
export const relayedRequestId = (agentInstanceId: string, requestId: string): string =>
  hashId('x', agentInstanceId, requestId);

/** The well-known paths of an agent's card. */
export const AGENT_CARD_PATH = /\/\.well-known\/agent(-card)?\.json$/;

/**
 * The agent's card says where it listens on its own machine. Whoever hands the card on replaces that with the address
 * the reader must use: the hub address in the control plane, the peer's loopback stand-in on another runner.
 */
export function rewriteCard(card: unknown, origin: string): unknown {
  if (!card || typeof card !== 'object') return card;
  const swap = (u: unknown) => {
    if (typeof u !== 'string') return u;
    try {
      const url = new URL(u);
      return `${origin}${url.pathname === '/' ? '' : url.pathname}${url.search}`;
    } catch {
      return u;
    }
  };
  const c = { ...(card as Record<string, unknown>) };
  if ('url' in c) c.url = swap(c.url);
  for (const key of ['supportedInterfaces', 'additionalInterfaces'])
    if (Array.isArray(c[key]))
      c[key] = (c[key] as unknown[]).map((i) =>
        i && typeof i === 'object'
          ? { ...(i as object), url: swap((i as { url?: unknown }).url) }
          : i,
      );
  return c;
}
