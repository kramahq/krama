/**
 * Which proxy a connection to `url` uses, from the environment the way command-line tools read it: `HTTPS_PROXY` for
 * `wss:`, `HTTP_PROXY` for `ws:` (lower case wins when both are set), `ALL_PROXY` as the fallback, and `NO_PROXY`.
 *
 * `NO_PROXY` is a comma or space separated list of: `*` (everything), a host name (also matches its subdomains, with or
 * without a leading dot), an IP address, and any of them with `:port`. Address ranges (CIDR) are not supported.
 */
export function proxyFor(url: URL, env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const get = (name: string) =>
    (env[name.toLowerCase()] ?? env[name.toUpperCase()])?.trim() || undefined;
  const secure = url.protocol === 'wss:' || url.protocol === 'https:';
  const raw = (secure ? get('https_proxy') : get('http_proxy')) ?? get('all_proxy');
  if (!raw) return undefined;
  if (bypassed(url, get('no_proxy'))) return undefined;
  return parseProxyUrl(raw);
}

/** A proxy address as the person wrote it: `host:port` means `http://host:port`. */
export function parseProxyUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new Error(`The proxy address "${stripCredentials(raw)}" is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new Error(
      `The proxy "${u.protocol}//${u.host}" is not supported: use an http:// or https:// proxy (HTTP CONNECT)`,
    );
  return u;
}

/** A proxy address with any password hidden, for messages. */
export const stripCredentials = (raw: string): string => raw.replace(/\/\/[^@/]*@/, '//***@');

function bypassed(url: URL, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = url.port || (url.protocol === 'wss:' || url.protocol === 'https:' ? '443' : '80');
  for (const entry of noProxy.split(/[,\s]+/).filter(Boolean)) {
    if (entry === '*') return true;
    const m = /^(\[[^\]]+\]|[^:]+|[0-9a-f:]+)(?::(\d+))?$/i.exec(entry.toLowerCase());
    if (!m) continue;
    let name = m[1]!.replace(/^\[|\]$/g, '');
    if (m[2] && m[2] !== port) continue;
    name = name.replace(/^\*?\./, '');
    if (host === name || host.endsWith(`.${name}`)) return true;
  }
  return false;
}
