import type { HubEndpointHandler } from './hub.js';

/**
 * Serves an endpoint by handing the call to the control plane's own HTTP handler at `baseUrl` (the orchestrator's MCP
 * endpoint, the event sink), on this machine. The caller's identity is the binding the hub checked; the handler learns it
 * the way it always has, from the credential the hub kept for that binding, which is added here and never crossed the
 * link. A binding without a credential is sent without one, and the handler refuses it as it would any caller.
 */
export function forwardToHttp(
  baseUrl: () => string | undefined,
  o: { fetch?: typeof fetch } = {},
): HubEndpointHandler {
  const doFetch = o.fetch ?? fetch;
  return async (req) => {
    const base = baseUrl();
    if (!base)
      return {
        status: 503,
        headers: [['content-type', 'application/json']],
        body: once('{"error":"not ready"}'),
      };
    const headers = new Headers();
    for (const [k, v] of req.headers) headers.append(k, v);
    const credential = req.binding.credentials[req.endpoint];
    if (credential) headers.set('authorization', `Bearer ${credential}`);
    const res = await doFetch(`${base.replace(/\/$/, '')}${req.path}`, {
      method: req.method,
      headers,
      ...(req.body.length ? { body: req.body } : {}),
      redirect: 'manual',
      signal: req.signal,
    });
    const out: [string, string][] = [];
    res.headers.forEach((v, k) => out.push([k, v]));
    return {
      status: res.status,
      headers: out,
      body: res.body as unknown as AsyncIterable<Uint8Array> | null,
    };
  };
}

async function* once(text: string): AsyncIterable<Uint8Array> {
  yield new TextEncoder().encode(text);
}
