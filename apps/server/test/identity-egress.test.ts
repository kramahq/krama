/**
 * The address guard on calls to identity providers (server-side request forgery): every refused class, in IPv4 and
 * IPv6, as a literal address, after a name is resolved, and behind a redirect; and the loopback exception of a local
 * install.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UlidIdGenerator } from '@kramahq/engine';
import { MemoryIdentityDirectory } from '../src/identity/directory.js';
import {
  ProviderEgressError,
  checkProviderUrl,
  classifyAddress,
  providerFetch,
  type LookupAll,
} from '../src/identity/egress.js';
import { IdentityService, SignInError } from '../src/identity/service.js';

const REFUSED: [string, string][] = [
  // loopback
  ['127.0.0.1', 'loopback'],
  ['127.10.20.30', 'loopback'],
  ['::1', 'loopback'],
  ['::ffff:127.0.0.1', 'loopback'],
  ['::7f00:1', 'loopback'], // IPv4-compatible
  // private
  ['10.1.2.3', 'private'],
  ['172.16.0.1', 'private'],
  ['172.31.255.255', 'private'],
  ['192.168.1.1', 'private'],
  ['100.64.0.1', 'private'],
  ['fc00::1', 'private'],
  ['fd12:3456::1', 'private'],
  ['fec0::1', 'private'],
  ['::ffff:10.0.0.1', 'private'],
  ['::ffff:a00:1', 'private'],
  ['2002:a00:1::', 'private'], // 6to4 around 10.0.0.1
  ['64:ff9b::c0a8:101', 'private'], // NAT64 around 192.168.1.1
  // link-local
  ['169.254.1.1', 'link_local'],
  ['fe80::1', 'link_local'],
  ['fe80::1%eth0', 'link_local'],
  // cloud metadata
  ['169.254.169.254', 'metadata'],
  ['100.100.100.200', 'metadata'],
  ['fd00:ec2::254', 'metadata'],
  ['::ffff:169.254.169.254', 'metadata'],
  ['::ffff:a9fe:a9fe', 'metadata'],
  ['64:ff9b::a9fe:a9fe', 'metadata'],
  ['64:ff9b:1::a9fe:a9fe', 'metadata'],
  ['2001:0:4136:e378:8000:63bf:5601:5601', 'metadata'], // Teredo, client 169.254.169.254 (inverted)
  // multicast
  ['224.0.0.1', 'multicast'],
  ['239.255.255.250', 'multicast'],
  ['ff02::1', 'multicast'],
  ['ff05::1:3', 'multicast'],
  // reserved
  ['0.0.0.0', 'reserved'],
  ['255.255.255.255', 'reserved'],
  ['192.0.2.1', 'reserved'],
  ['198.18.0.1', 'reserved'],
  ['::', 'reserved'],
  ['2001:db8::1', 'reserved'],
  ['not-an-address', 'reserved'],
];

describe('which addresses a provider call may reach', () => {
  it.each(REFUSED)('refuses %s (%s)', (ip, why) => {
    expect(classifyAddress(ip)).toBe(why);
    expect(classifyAddress(`[${ip}]`)).toBe(why);
  });

  it('lets public addresses through, in IPv4 and IPv6, also inside NAT64', () => {
    for (const ip of [
      '8.8.8.8',
      '1.1.1.1',
      '2606:4700:4700::1111',
      '64:ff9b::808:808',
      '172.32.0.1',
    ])
      expect(classifyAddress(ip), ip).toBeUndefined();
  });

  it('judges literal addresses in URLs, and lets loopback through only when asked', () => {
    for (const url of [
      'https://169.254.169.254/latest/meta-data/',
      'https://[::ffff:169.254.169.254]/',
      'http://10.0.0.1/',
      'https://[fe80::1]/',
      'http://0x7f.1/', // 127.0.0.1, as WHATWG URL parsing normalises it
      'http://2130706433/',
    ])
      expect(() => checkProviderUrl(url, false), url).toThrow(ProviderEgressError);
    expect(() => checkProviderUrl('http://127.0.0.1:9/', true)).not.toThrow();
    expect(() => checkProviderUrl('http://[::1]:9/', true)).not.toThrow();
    // Loopback allowed is loopback only.
    expect(() => checkProviderUrl('https://169.254.169.254/', true)).toThrow(/metadata/);
    expect(() => checkProviderUrl('http://192.168.0.1/', true)).toThrow(/private/);
    expect(() => checkProviderUrl('file:///etc/passwd', true)).toThrow(/https/);
    expect(() => checkProviderUrl('https://u:p@login.example.com/', true)).toThrow(/Credentials/);
    expect(checkProviderUrl('https://login.example.com/', false).host).toBe('login.example.com');
  });
});

/**
 * Calls over real sockets to a server on loopback: run with KRAMA_SLOW_TESTS=1, as CI and releases do. The address
 * rules above need no network and always run.
 */
describe.skipIf(process.env.KRAMA_SLOW_TESTS !== '1')('over real sockets', () => {
  let server: Server;
  let port: number;
  let hits = 0;
  let issuer: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits++;
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        return res.end();
      }
      if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ pad: 'x'.repeat(4096) }));
      }
      if (req.url === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/auth`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
          }),
        );
      }
      res.writeHead(200, { 'content-type': 'text/plain', 'x-provider': 'yes' });
      res.end('hello');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    issuer = `http://127.0.0.1:${port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  /** A resolver that answers from a table, as a hostile DNS could. */
  const dns =
    (table: Record<string, string[]>): LookupAll =>
    async (host) =>
      (table[host] ?? []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

  describe('the fetch provider calls go through', () => {
    const names = dns({
      'metadata.test': ['169.254.169.254'],
      'intranet.test': ['10.0.0.5'],
      'mixed.test': ['93.184.215.14', '192.168.1.7'],
      'v6-local.test': ['fd00::5'],
      'provider.test': ['127.0.0.1'],
    });
    const code = async (p: Promise<unknown>) => {
      try {
        await p;
        return 'ok';
      } catch (e) {
        return e instanceof ProviderEgressError ? e.code : `other: ${(e as Error).message}`;
      }
    };

    it('refuses a name that resolves to a refused address, checked when the socket connects', async () => {
      const f = providerFetch({ allowLoopback: true, lookup: names });
      expect(await code(f(`http://metadata.test:${port}/`))).toBe('metadata');
      expect(await code(f(`http://intranet.test:${port}/`))).toBe('private');
      expect(await code(f(`http://v6-local.test:${port}/`))).toBe('private');
      // One bad address among good ones is enough to refuse: the connection could go to either.
      expect(await code(f(`http://mixed.test:${port}/`))).toBe('private');
      expect(await code(f(`http://nowhere.test:${port}/`))).toBe('bad_url');
    });

    it('reaches a provider on loopback only when the server runs on loopback', async () => {
      const before = hits;
      const closed = providerFetch({ allowLoopback: false, lookup: names });
      expect(await code(closed(`http://provider.test:${port}/`))).toBe('loopback');
      expect(await code(closed(`http://127.0.0.1:${port}/`))).toBe('loopback');
      expect(hits).toBe(before); // nothing reached the server
      const open = providerFetch({ allowLoopback: true, lookup: names });
      const res = await open(`http://provider.test:${port}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-provider')).toBe('yes');
      expect(await res.text()).toBe('hello');
    });

    it('never follows a redirect, and caps what it reads', async () => {
      const f = providerFetch({ allowLoopback: true, maxResponseBytes: 1024 });
      expect(await code(f(`http://127.0.0.1:${port}/redirect`))).toBe('redirect');
      // Read to the end: a response without a length is cut off while it streams.
      expect(await code(f(`http://127.0.0.1:${port}/big`).then((r) => r.text()))).toBe('too_large');
    });

    it('keeps a sign-in from ever calling a provider at a refused address', async () => {
      const service = (allowLoopbackProviders: boolean) => {
        const directory = new MemoryIdentityDirectory();
        void directory.connections('org_local').put({
          id: 'idp_guard',
          orgId: 'org_local',
          name: 'Guarded',
          issuer,
          clientId: 'c',
          clientAuth: 'client_secret_basic',
          clientSecret: 'placeholder',
          scopes: ['openid'],
          allowedDomains: ['guard.test'],
          enabled: true,
          source: 'api',
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        });
        return new IdentityService({
          directory,
          publicUrl: 'https://krama.example',
          ids: new UlidIdGenerator(),
          allowLoopbackProviders,
        });
      };
      const before = hits;
      await expect(service(false).startSignIn({ email: 'a@guard.test' })).rejects.toMatchObject({
        code: 'provider_unreachable',
      });
      expect(hits).toBe(before);
      const ok = await service(true).startSignIn({ email: 'a@guard.test' });
      expect(ok.location.startsWith(`${issuer}/auth?`)).toBe(true);
      expect(hits).toBe(before + 1); // Discovery, through the guard
      expect(service(false).issuerRefusal('https://169.254.169.254')).toMatch(/metadata/);
      expect(service(true).issuerRefusal(issuer)).toBeUndefined();
      expect(SignInError).toBeDefined();
    });
  });
});
