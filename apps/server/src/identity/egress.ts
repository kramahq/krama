import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPublicAddress } from '@kramahq/gateway';
import { Agent, fetch as undiciFetch } from 'undici';

/**
 * The guard on every call Krama makes to an identity provider (Discovery, JWKS, token, UserInfo): an issuer is whatever
 * an organisation administrator typed, so without it Krama could be made to fetch from its own network (server-side
 * request forgery). Private, loopback, link-local, multicast, reserved and cloud-metadata addresses are refused, in IPv4
 * and IPv6 (including IPv4 carried inside IPv6), for literal addresses and for every address a name resolves to, checked
 * at connect time so a name that changes its answer is caught too. Redirects are never followed. Loopback is let
 * through only when the server itself runs on loopback (a local install, a provider on the same machine, tests).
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

/** Whether an address may be called, given whether loopback is allowed. */
const refusal = (ip: string, allowLoopback: boolean): RefusedAddress | undefined => {
  const c = classifyAddress(ip);
  return c === 'loopback' && allowLoopback ? undefined : c;
};

export type LookupAll = (hostname: string) => Promise<{ address: string; family: number }[]>;

export interface ProviderFetchOptions {
  /** Let loopback addresses through: only when the server itself runs on loopback. */
  allowLoopback: boolean;
  /** Largest response read from a provider (default 1 MiB). */
  maxResponseBytes?: number;
  /** Resolves a name to all its addresses (tests replace it). */
  lookup?: LookupAll;
}

/** Checks a URL without touching the network: scheme, no credentials, and a literal address. */
export function checkProviderUrl(raw: string | URL, allowLoopback: boolean): URL {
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
    const why = refusal(host, allowLoopback);
    if (why) throw new ProviderEgressError(why, `${host} is not a public address (${why})`);
  }
  return url;
}

/**
 * A `fetch` for identity providers: every URL checked, every resolved address checked when the socket connects, no
 * redirects, a response size cap, and no proxy (a provider call goes straight to the provider).
 */
export function providerFetch(o: ProviderFetchOptions): typeof fetch {
  const max = o.maxResponseBytes ?? 1024 * 1024;
  const lookupAll: LookupAll =
    o.lookup ?? ((host) => dnsLookup(host, { all: true, verbatim: true }));
  const agent = new Agent({
    connect: {
      lookup(hostname, options, callback) {
        lookupAll(hostname)
          .then((addresses) => {
            if (!addresses.length)
              throw new ProviderEgressError('bad_url', `${hostname} has no address`);
            for (const a of addresses) {
              const why = refusal(a.address, o.allowLoopback);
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
    },
  });

  return async (input, init) => {
    const source = input instanceof Request ? input : undefined;
    const url = checkProviderUrl(
      typeof input === 'string' || input instanceof URL ? input.toString() : input.url,
      o.allowLoopback,
    );
    const headers: Record<string, string> = {};
    source?.headers.forEach((v, k) => (headers[k] = v));
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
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
