import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { isPublicAddress, redact, type ProxyConfig } from '@kramahq/gateway';
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';

/**
 * The guard on every call Krama makes to an identity provider (Discovery, JWKS, token, UserInfo): an issuer is whatever
 * an organisation administrator typed, so without it Krama could be made to fetch from its own network (server-side
 * request forgery). Private, loopback, link-local, multicast, reserved and cloud-metadata addresses are refused, in IPv4
 * and IPv6 (including IPv4 carried inside IPv6), for literal addresses and for every address a name resolves to, checked
 * at connect time so a name that changes its answer is caught too. Redirects are never followed. Loopback is let
 * through only when the server itself runs on loopback (a local install, a provider on the same machine, tests).
 *
 * Two operator settings widen it, each off by default (docs/integrations-egress.md): an outbound proxy, which then is
 * the control point, and a private-network allow-list per integration, which opens named private hosts or networks but
 * never a metadata address. Neither applies to agents.
 *
 * The address rules build on the gateway's egress checks (`isPublicAddress`, used for agents Krama did not start) and
 * add what a provider call needs on top: a reason per class, IPv4 inside NAT64, 6to4, Teredo and IPv4-compatible IPv6,
 * the metadata addresses, and the loopback exception.
 */

/** Why an address is refused. */
export type RefusedAddress =
  'loopback' | 'private' | 'link_local' | 'metadata' | 'multicast' | 'reserved';

export class ProviderEgressError extends Error {
  constructor(
    readonly code: RefusedAddress | 'redirect' | 'too_large' | 'bad_url',
    message: string,
  ) {
    super(message);
    this.name = 'ProviderEgressError';
  }
}

const v4 = (ip: string): number =>
  ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
const inV4 = (n: number, net: string, prefix: number): boolean =>
  prefix === 0 ? true : n >>> (32 - prefix) === v4(net) >>> (32 - prefix);

/** IPv4 ranges, most specific first. */
const V4_RULES: [string, number, RefusedAddress][] = [
  ['169.254.169.254', 32, 'metadata'], // AWS, GCP, Azure, OpenStack, ...
  ['100.100.100.200', 32, 'metadata'], // Alibaba Cloud
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link_local'],
  ['10.0.0.0', 8, 'private'],
  ['172.16.0.0', 12, 'private'],
  ['192.168.0.0', 16, 'private'],
  ['100.64.0.0', 10, 'private'], // carrier-grade NAT
  ['224.0.0.0', 4, 'multicast'],
  ['0.0.0.0', 8, 'reserved'],
  ['192.0.0.0', 24, 'reserved'],
  ['192.0.2.0', 24, 'reserved'],
  ['198.18.0.0', 15, 'reserved'],
  ['198.51.100.0', 24, 'reserved'],
  ['203.0.113.0', 24, 'reserved'],
  ['240.0.0.0', 4, 'reserved'], // and broadcast
];

/** The eight 16-bit groups of an IPv6 address (no zone), or `undefined` when it is not one. */
function groups(ip: string): number[] | undefined {
  let text = ip;
  if (text.includes('.')) {
    // A trailing dotted IPv4 (`::ffff:1.2.3.4`) stands for the last two groups.
    const at = text.lastIndexOf(':');
    const dotted = text.slice(at + 1);
    if (isIP(dotted) !== 4) return undefined;
    const n = v4(dotted);
    text = `${text.slice(0, at + 1)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parse = (s: string | undefined) => (s ? s.split(':').map((x) => parseInt(x, 16)) : []);
  const h = parse(halves[0]);
  const r = parse(halves[1]);
  const middle = halves.length === 2 ? Array(Math.max(0, 8 - h.length - r.length)).fill(0) : [];
  const all = [...h, ...middle, ...r];
  return all.length === 8 && all.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? all
    : undefined;
}

const ipv4Of = (hi: number, lo: number): string =>
  [hi >>> 8, hi & 0xff, lo >>> 8, lo & 0xff].join('.');

/** The IPv4 address an IPv6 address carries (mapped, NAT64, 6to4, Teredo, IPv4-compatible), if any. */
function embeddedIpv4(g: number[]): string | undefined {
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zero(0, 5) && g[5] === 0xffff) return ipv4Of(g[6]!, g[7]!); // ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return ipv4Of(g[6]!, g[7]!); // 64:ff9b::/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return ipv4Of(g[6]!, g[7]!); // 64:ff9b:1::/48
  if (g[0] === 0x2002) return ipv4Of(g[1]!, g[2]!); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return ipv4Of(g[6]! ^ 0xffff, g[7]! ^ 0xffff); // Teredo client
  if (zero(0, 6) && (g[6] !== 0 || g[7]! > 1)) return ipv4Of(g[6]!, g[7]!); // ::a.b.c.d (deprecated)
  return undefined;
}

function classifyV6(g: number[]): RefusedAddress | undefined {
  if (g.every((x) => x === 0)) return 'reserved'; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return 'loopback'; // ::1
  // fd00:ec2::254, the AWS metadata service over IPv6.
  if (g[0] === 0xfd00 && g[1] === 0xec2 && g.slice(2, 7).every((x) => x === 0) && g[7] === 0x254)
    return 'metadata';
  const inner = embeddedIpv4(g);
  if (inner !== undefined) return classifyAddress(inner);
  if ((g[0]! & 0xfe00) === 0xfc00) return 'private'; // fc00::/7 unique local
  if ((g[0]! & 0xffc0) === 0xfe80) return 'link_local'; // fe80::/10
  if ((g[0]! & 0xffc0) === 0xfec0) return 'private'; // fec0::/10 site-local (deprecated)
  if ((g[0]! & 0xff00) === 0xff00) return 'multicast';
  if (g[0] === 0x2001 && g[1] === 0xdb8) return 'reserved'; // documentation
  if (g[0] === 0x100 && g.slice(1, 4).every((x) => x === 0)) return 'reserved'; // discard
  return undefined;
}

/**
 * Why an IP address may not be called, or `undefined` for a public unicast address. Brackets and an IPv6 zone are
 * ignored; anything that is not an IP address is `reserved`.
 */
export function classifyAddress(ip: string): RefusedAddress | undefined {
  const bare = ip.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = isIP(bare);
  let found: RefusedAddress | undefined;
  if (family === 4) {
    const n = v4(bare);
    found = V4_RULES.find(([net, prefix]) => inV4(n, net, prefix))?.[2];
  } else if (family === 6) {
    const g = groups(bare.toLowerCase());
    found = g ? classifyV6(g) : 'reserved';
  } else return 'reserved';
  // The gateway's rules are the floor: whatever it refuses is refused here too.
  return found ?? (isPublicAddress(bare) ? undefined : 'reserved');
}

/** The classes the private-network allow-list can open. Metadata, multicast and reserved addresses stay refused. */
const OPENABLE: ReadonlySet<RefusedAddress> = new Set(['private', 'loopback', 'link_local']);

/**
 * The private hosts and networks a named integration (identity providers, a secret manager) may reach, as the operator
 * listed them (issue #115). An entry is a host name (`vault.corp.example`), a wildcard for the names under a domain
 * (`*.corp.example`), an address (`10.20.0.5`) or a network (`10.20.0.0/16`, `fd00:1::/64`). Empty by default; never
 * applied to agents (the gateway has its own guard).
 */
export class PrivateNetwork {
  private readonly names = new Set<string>();
  private readonly suffixes: string[] = [];
  private readonly nets = new BlockList();
  /** The entries as given, normalised, for the start-up line and the audit record. */
  readonly entries: readonly string[];

  constructor(entries: readonly string[] = []) {
    const seen: string[] = [];
    for (const raw of entries) {
      const e = raw.trim().toLowerCase().replace(/\.$/, '');
      if (!e) continue;
      const [addr, prefix, extra] = e.split('/');
      if (extra !== undefined) throw new PrivateNetworkError(raw);
      const bare = addr!.replace(/^\[|\]$/g, '');
      const family = isIP(bare);
      if (family) {
        const bits = prefix === undefined ? (family === 4 ? 32 : 128) : Number(prefix);
        if (
          !Number.isInteger(bits) ||
          bits < (family === 4 ? 8 : 16) ||
          bits > (family === 4 ? 32 : 128)
        )
          throw new PrivateNetworkError(raw);
        this.nets.addSubnet(bare, bits, family === 4 ? 'ipv4' : 'ipv6');
      } else if (prefix !== undefined) throw new PrivateNetworkError(raw);
      else if (/^\*\.[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(e)) this.suffixes.push(e.slice(1));
      else if (/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(e)) this.names.add(e);
      else throw new PrivateNetworkError(raw);
      seen.push(e);
    }
    this.entries = seen;
  }

  get empty(): boolean {
    return this.entries.length === 0;
  }

  /** Whether a host name is on the list by name (exact, or under a wildcard). */
  hasName(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/\.$/, '');
    return this.names.has(h) || this.suffixes.some((s) => h.endsWith(s));
  }

  /** Whether an address is inside a listed network. */
  hasAddress(ip: string): boolean {
    const bare = ip.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const family = isIP(bare);
    if (!family) return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
    if (mapped) return this.nets.check(mapped[1]!, 'ipv4');
    return this.nets.check(bare, family === 4 ? 'ipv4' : 'ipv6');
  }

  /**
   * Whether a call to `hostname` may connect to `ip`, which the address rules refused for `why`: only a private,
   * loopback or link-local address, and only when the name or the address is listed. A metadata address never is.
   */
  opens(hostname: string, ip: string, why: RefusedAddress): boolean {
    return OPENABLE.has(why) && (this.hasName(hostname) || this.hasAddress(ip));
  }
}

export class PrivateNetworkError extends Error {
  constructor(entry: string) {
    super(
      `"${entry}" is not a host name, a *.domain wildcard, an address or a network (10.0.0.0/8 style)`,
    );
    this.name = 'PrivateNetworkError';
  }
}

/**
 * Whether an address may be called, given whether loopback is allowed and the private-network allow-list (for the host
 * name the call was made to).
 */
const refusal = (
  ip: string,
  allowLoopback: boolean,
  hostname?: string,
  network?: PrivateNetwork,
): RefusedAddress | undefined => {
  const c = classifyAddress(ip);
  if (c === 'loopback' && allowLoopback) return undefined;
  if (c && network && network.opens(hostname ?? ip, ip, c)) return undefined;
  return c;
};

export type LookupAll = (hostname: string) => Promise<{ address: string; family: number }[]>;

export interface ProviderFetchOptions {
  /** Let loopback addresses through: only when the server itself runs on loopback. */
  allowLoopback: boolean;
  /** Largest response read from a provider (default 1 MiB). */
  maxResponseBytes?: number;
  /** Resolves a name to all its addresses (tests replace it). */
  lookup?: LookupAll;
  /**
   * The outbound proxy (issue #92). Default `none`: straight to the provider, every address checked when the socket
   * connects. `env` reads `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`; an object names the proxy. Through a proxy the
   * connect-time check cannot run (the proxy resolves the name), so the proxy is the control point: literal addresses
   * are still judged here, and a destination the proxy's `noProxy` excludes is reached directly, with the full check.
   */
  proxy?: ProxyConfig;
  /** Private hosts and networks the operator lets this integration reach (issue #115). Default: none. */
  privateNetwork?: PrivateNetwork;
}

/** The passwords in the proxy addresses a setting uses (named, or from the environment), to keep out of messages. */
export function proxyPasswords(proxy: ProxyConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  const urls =
    typeof proxy === 'object'
      ? [proxy.url]
      : proxy === 'env'
        ? [env['HTTPS_PROXY'], env['https_proxy'], env['HTTP_PROXY'], env['http_proxy']]
        : [];
  return urls.flatMap((u) => {
    try {
      return u ? [decodeURIComponent(new URL(u).password)].filter(Boolean) : [];
    } catch {
      return [];
    }
  });
}

/** Checks a URL without touching the network: scheme, no credentials, and a literal address. */
export function checkProviderUrl(
  raw: string | URL,
  allowLoopback: boolean,
  privateNetwork?: PrivateNetwork,
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProviderEgressError('bad_url', 'Not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new ProviderEgressError('bad_url', `Only https is allowed, not ${url.protocol}`);
  if (url.username || url.password)
    throw new ProviderEgressError('bad_url', 'Credentials in a URL are not allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    const why = refusal(host, allowLoopback, host, privateNetwork);
    if (why) throw new ProviderEgressError(why, `${host} is not a public address (${why})`);
  }
  return url;
}

/**
 * A `fetch` for identity providers and secret managers: every URL checked, every resolved address checked when the socket
 * connects, no redirects, a response size cap, and a proxy only when one is set.
 */
export function providerFetch(o: ProviderFetchOptions): typeof fetch {
  const max = o.maxResponseBytes ?? 1024 * 1024;
  const lookupAll: LookupAll =
    o.lookup ?? ((host) => dnsLookup(host, { all: true, verbatim: true }));
  const proxy = o.proxy ?? 'none';
  const proxySecrets = proxy === 'none' ? [] : proxyPasswords(proxy);
  const connect: Agent.Options['connect'] = {
    lookup(hostname, options, callback) {
      lookupAll(hostname)
        .then((addresses) => {
          if (!addresses.length)
            throw new ProviderEgressError('bad_url', `${hostname} has no address`);
          for (const a of addresses) {
            const why = refusal(a.address, o.allowLoopback, hostname, o.privateNetwork);
            if (why)
              throw new ProviderEgressError(
                why,
                `${hostname} resolves to an address that is not public (${why})`,
              );
          }
          const usable = options.family
            ? addresses.filter((a) => a.family === options.family)
            : addresses;
          if (!usable.length) throw new ProviderEgressError('bad_url', 'No usable address');
          if (options.all) callback(null, usable);
          else callback(null, usable[0]!.address, usable[0]!.family);
        })
        .catch((e: unknown) => callback(e as Error, '', 0));
    },
  };
  // Through a proxy the socket goes to the proxy, which resolves the name: the proxy is then the control point. A
  // destination its `noProxy` excludes is reached directly, through the same guard as without a proxy.
  const agent: Dispatcher =
    proxy === 'none'
      ? new Agent({ connect })
      : new EnvHttpProxyAgent({
          connect,
          ...(typeof proxy === 'object' && proxy.url
            ? { httpProxy: proxy.url, httpsProxy: proxy.url }
            : {}),
          ...(typeof proxy === 'object' && proxy.noProxy !== undefined
            ? { noProxy: proxy.noProxy }
            : {}),
        });

  return async (input, init) => {
    const source = input instanceof Request ? input : undefined;
    const url = checkProviderUrl(
      typeof input === 'string' || input instanceof URL ? input.toString() : input.url,
      o.allowLoopback,
      o.privateNetwork,
    );
    const headers: Record<string, string> = {};
    source?.headers.forEach((v, k) => (headers[k] = v));
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    delete headers['proxy-authorization'];
    let body: unknown = init?.body;
    if (body === undefined && source && source.method !== 'GET' && source.method !== 'HEAD')
      body = await source.text();
    let res: Awaited<ReturnType<typeof undiciFetch>>;
    try {
      res = await undiciFetch(url, {
        method: init?.method ?? source?.method ?? 'GET',
        headers,
        body: body as never,
        redirect: 'manual',
        dispatcher: agent,
        signal: init?.signal ?? null,
      });
    } catch (e) {
      // undici wraps a refused connect in a TypeError; surface the guard's own error.
      const cause = (e as { cause?: unknown }).cause;
      if (cause instanceof ProviderEgressError) throw cause;
      // A proxy's address may carry a password; it never reaches an error message.
      if (proxySecrets.length)
        // The original error is left out on purpose: its message or cause may carry the proxy's password.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(redact((e as Error).message, proxySecrets));
      throw e;
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new ProviderEgressError('redirect', `${url.origin} answered with a redirect`);
    }
    if (Number(res.headers.get('content-length') ?? 0) > max) {
      await res.body?.cancel().catch(() => undefined);
      throw new ProviderEgressError('too_large', `The answer from ${url.origin} is too large`);
    }
    const out = new Headers();
    res.headers.forEach((v, k) => {
      if (k !== 'set-cookie') out.append(k, v);
    });
    if (!res.body)
      return new Response(null, { status: res.status, statusText: res.statusText, headers: out });
    const reader = res.body.getReader();
    let total = 0;
    const capped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) return controller.close();
          total += value.byteLength;
          if (total > max)
            throw new ProviderEgressError(
              'too_large',
              `The answer from ${url.origin} is too large`,
            );
          controller.enqueue(value);
        } catch (e) {
          controller.error(e);
          await reader.cancel().catch(() => undefined);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(capped, { status: res.status, statusText: res.statusText, headers: out });
  };
}

/** Whether a URL's host is on an allow-list by name or literal address (what the audit record can say before a call). */
export function onPrivateNetwork(network: PrivateNetwork, raw: string): boolean {
  let host: string;
  try {
    host = new URL(raw).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  return isIP(host) ? network.hasAddress(host) : network.hasName(host);
}
