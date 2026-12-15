import { createHash, randomUUID } from 'node:crypto';
import type { BodyReader, OutgoingStream } from '@kramahq/runner-link';
import type { ReplayPolicy } from '@kramahq/runner-protocol';
import type { RunnerHub } from './hub.js';

/**
 * A2A through the runner link: how the gateway reaches an agent that runs under a runner. The agent has an address of
 * the hub's own (`agentAddress`) that never resolves on any network; a request to it becomes an HTTP stream to that
 * agent instance, for the run the hub started it for. The gateway, its egress checks and its transcript tap are the same
 * as for a direct connection; only the last hop changes.
 */

/** The domain of hub addresses. `.invalid` is reserved: such a name never resolves, so it can never leave by accident. */
export const AGENT_ADDRESS_DOMAIN = 'agents.krama.invalid';

/** The address an agent behind a runner has in the control plane: its instance id, nothing else. */
export const agentAddress = (agentInstanceId: string): string =>
  `http://${agentInstanceId.toLowerCase()}.${AGENT_ADDRESS_DOMAIN}`;

/** Whether a URL is a hub address. */
export const isAgentAddress = (url: string | URL): boolean => {
  try {
    return new URL(url).hostname.endsWith(`.${AGENT_ADDRESS_DOMAIN}`);
  } catch {
    return false;
  }
};

/** What the gateway hands a transport (see `AgentTransport` in `@kramahq/gateway`). */
export type HubTransport = (
  url: URL,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal | null;
  },
) => Promise<Response>;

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
): { replay: ReplayPolicy; requestId: string } {
  if (method === 'GET') return { replay: 'idempotent', requestId: randomId() };
  let rpc: { method?: unknown; params?: { message?: { messageId?: unknown } } } | undefined;
  try {
    rpc = body ? (JSON.parse(body) as typeof rpc) : undefined;
  } catch {
    rpc = undefined;
  }
  const name = typeof rpc?.method === 'string' ? rpc.method : undefined;
  const bare = path.split('?')[0]!;
  // HTTP+JSON: `POST /tasks/{id}:subscribe` observes; `message:send`, `message:stream` and `:cancel` act.
  const restRead = !name && /:subscribe$/.test(bare);
  if ((name && IDEMPOTENT_RPC.has(name)) || restRead)
    return { replay: 'idempotent', requestId: randomId() };
  const restMessage = !name && /\/message:(send|stream)$/.test(bare);
  const messageId =
    (name && NEVER_RPC.has(name)) || restMessage
      ? (rpc?.params?.message?.messageId ??
        (rpc as { message?: { messageId?: unknown } } | undefined)?.message?.messageId)
      : undefined;
  return {
    replay: 'never',
    requestId:
      typeof messageId === 'string' && messageId
        ? hashId('m', agentInstanceId, messageId)
        : randomId(),
  };
}

const CARD_PATH = /\/\.well-known\/agent(-card)?\.json$/;

/** The agent's card says where it listens on its own machine; in the control plane that is the hub address. */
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

const toText = (body: unknown): string | undefined =>
  typeof body === 'string'
    ? body
    : body instanceof Uint8Array
      ? new TextDecoder().decode(body)
      : body instanceof ArrayBuffer
        ? new TextDecoder().decode(new Uint8Array(body))
        : undefined;

const readable = (body: BodyReader, stream: OutgoingStream): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const chunk = await body.read();
        if (chunk === undefined) c.close();
        else c.enqueue(chunk);
      } catch (e) {
        c.error(e);
      }
    },
    cancel() {
      stream.abort('canceled');
    },
  });

/** A transport for the gateway that reaches agents behind runners through the hub. */
export function hubTransport(hub: RunnerHub): HubTransport {
  return async (url, init) => {
    const binding = hub.agentOfHost(url.hostname);
    if (!binding || binding.stopped)
      throw new Error(`No runner holds agent ${url.hostname.split('.')[0]}`);
    const method = init.method.toUpperCase();
    if (method !== 'GET' && method !== 'POST')
      throw new Error(`${method} is not sent to an agent over the runner link`);
    const session = hub.sessionOf(binding.runnerId);
    const path = `${url.pathname}${url.search}`;
    const text = toText(init.body);
    if (init.body !== undefined && init.body !== null && text === undefined)
      throw new Error('A request body to an agent must be text or bytes');
    const { replay, requestId } = classifyA2A(binding.agentInstanceId, method, path, text);
    const stream = session.openStream({
      target: { kind: 'agent', agentInstanceId: binding.agentInstanceId as `agt_${string}` },
      runId: binding.runId as `run_${string}`,
      method,
      path,
      headers: Object.entries(init.headers).map(
        ([k, v]) => [k.toLowerCase(), v] as [string, string],
      ),
      requestId,
      replay,
      noBody: !text,
    });
    if (replay === 'never')
      hub.guardsOf(binding.runnerId).opened.associate(requestId, binding.runId);
    const signal = init.signal ?? undefined;
    const onAbort = () => stream.abort('canceled');
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    void stream.done.then(
      () => signal?.removeEventListener('abort', onAbort),
      () => signal?.removeEventListener('abort', onAbort),
    );
    if (text) {
      await stream.write(text);
      await stream.end();
    }
    const res = await stream.response;
    const headers = new Headers();
    for (const [k, v] of res.headers) headers.append(k, v);
    if (method === 'GET' && CARD_PATH.test(url.pathname) && res.status === 200) {
      const raw = await res.body.text();
      try {
        const card = rewriteCard(JSON.parse(raw), url.origin);
        headers.set('content-type', 'application/json');
        return new Response(JSON.stringify(card), { status: 200, headers });
      } catch {
        return new Response(raw, { status: 200, headers });
      }
    }
    const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
    return new Response(nullBody ? null : readable(res.body, stream), {
      status: res.status,
      headers,
    });
  };
}
