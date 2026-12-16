import { certificateAuthorities, parseProxyUrl, proxyFor } from '@kramahq/runner-ws';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';

/**
 * The `fetch` for the sign-in calls (metadata, token, registration) when this machine needs a proxy or an extra certificate
 * authority, so they take the same road as the WebSocket. `undefined`: nothing special, use the global `fetch`.
 */
export function proxiedFetch(o: {
  target: URL;
  env: NodeJS.ProcessEnv;
  proxy?: string | false | undefined;
  caFile?: string | undefined;
}): typeof fetch | undefined {
  const proxyUrl =
    o.proxy === false ? undefined : o.proxy ? parseProxyUrl(o.proxy) : proxyFor(o.target, o.env);
  const ca = certificateAuthorities({ ...(o.caFile ? { caFile: o.caFile } : {}) }, o.env);
  if (!proxyUrl && !ca) return undefined;
  const dispatcher = proxyUrl
    ? new ProxyAgent({
        uri: proxyUrl.href,
        ...(ca ? { requestTls: { ca }, proxyTls: { ca } } : {}),
      })
    : new Agent({ connect: { ca } });
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    undiciFetch(
      input as never,
      { ...(init as object), dispatcher } as never,
    )) as unknown as typeof fetch;
}
