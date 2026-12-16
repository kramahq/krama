import {
  AGENT_CARD_PATH,
  classifyA2A,
  rewriteCard,
  type BodyReader,
  type OutgoingStream,
} from '@kramahq/runner-link';
import type { RunnerHub } from './hub.js';

// How an A2A request is classified, and how a card is rewritten, is the same wherever a call to an agent is opened.
export { classifyA2A, rewriteCard };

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
    if (method === 'GET' && AGENT_CARD_PATH.test(url.pathname) && res.status === 200) {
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
