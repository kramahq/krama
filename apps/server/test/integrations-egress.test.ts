/**
 * The operator's settings for how Krama's own integration calls (identity providers, a secret manager) leave the
 * server (issues #92 and #115, docs/integrations-egress.md): a private-network allow-list that opens named private hosts
 * or networks and never a metadata address, and an outbound proxy that then is the control point.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OrgSecretSettings, OrgSecretsStorage } from '@kramahq/engine';
import {
  PrivateNetwork,
  PrivateNetworkError,
  ProviderEgressError,
  checkProviderUrl,
  onPrivateNetwork,
  providerFetch,
  type LookupAll,
} from '../src/identity/egress.js';
import {
  PolicyError,
  integrationLines,
  policyFile,
  policyFromEnv,
  resolvePolicy,
} from '../src/api/policy.js';
import { OrgSecretService } from '../src/secrets/service.js';

describe('the private-network allow-list', () => {
  const net = new PrivateNetwork([
    'vault.corp.example',
    '*.lab.example',
    '10.20.0.0/16',
    '192.168.7.9',
    'fd00:1::/64',
  ]);

  it('opens a listed name, a name under a wildcard, and an address inside a listed network', () => {
    expect(net.opens('vault.corp.example', '10.9.9.9', 'private')).toBe(true);
    expect(net.opens('VAULT.corp.example.', '10.9.9.9', 'private')).toBe(true);
    expect(net.opens('idp.lab.example', '192.168.1.1', 'private')).toBe(true);
    expect(net.opens('other.example', '10.20.3.4', 'private')).toBe(true);
    expect(net.opens('other.example', '192.168.7.9', 'private')).toBe(true);
    expect(net.opens('other.example', 'fd00:1::5', 'private')).toBe(true);
    expect(net.opens('other.example', '::ffff:10.20.0.1', 'private')).toBe(true);
    expect(net.opens('vault.corp.example', '127.0.0.1', 'loopback')).toBe(true);
  });

  it('opens nothing else: other names and addresses, and never metadata, multicast or reserved', () => {
    expect(net.opens('other.example', '10.21.0.1', 'private')).toBe(false);
    expect(net.opens('lab.example', '192.168.1.1', 'private')).toBe(false); // the wildcard is for names under it
    expect(net.opens('evil-vault.corp.example', '10.9.9.9', 'private')).toBe(false);
    expect(net.opens('vault.corp.example', '169.254.169.254', 'metadata')).toBe(false);
    expect(net.opens('vault.corp.example', '224.0.0.1', 'multicast')).toBe(false);
    expect(net.opens('vault.corp.example', '0.0.0.0', 'reserved')).toBe(false);
    expect(new PrivateNetwork().empty).toBe(true);
  });

  it('judges literal addresses in URLs with it, and still refuses metadata', () => {
    expect(() => checkProviderUrl('https://10.20.0.5/', false)).toThrow(/private/);
    expect(checkProviderUrl('https://10.20.0.5/', false, net).hostname).toBe('10.20.0.5');
    expect(() => checkProviderUrl('https://10.30.0.5/', false, net)).toThrow(/private/);
    expect(() =>
      checkProviderUrl('https://169.254.169.254/', false, new PrivateNetwork(['169.254.0.0/16'])),
    ).toThrow(/metadata/);
  });

  it('refuses entries that are neither names, wildcards, addresses nor networks', () => {
    for (const bad of [
      'http://vault.example',
      '10.0.0.0/33',
      '10.0.0.0/4', // too wide to be meant
      'vault.example/24',
      '*',
      '*.com',
      'a b',
      '1.2.3.4/8/1',
    ])
      expect(() => new PrivateNetwork([bad]), bad).toThrow(PrivateNetworkError);
  });

  it('says whether a manager address is on the list before any call', () => {
    expect(onPrivateNetwork(net, 'https://vault.corp.example:8200/x')).toBe(true);
    expect(onPrivateNetwork(net, 'https://10.20.1.1:8200')).toBe(true);
    expect(onPrivateNetwork(net, 'https://vault.example.com')).toBe(false);
    expect(onPrivateNetwork(net, 'not a url')).toBe(false);
  });
});

describe('the policy for integrations', () => {
  it('is off by default, and comes from the policy file and the environment, field by field', () => {
    const file = policyFile.parse({
      integrations: {
        proxy: { url: 'http://proxy.corp.example:3128', noProxy: 'login.corp.example' },
        privateNetwork: { secrets: ['vault.corp.example'] },
      },
    });
    const env = policyFromEnv({ KRAMA_IDENTITY_PRIVATE_HOSTS: '10.0.0.0/8, idp.corp.example' });
    const p = resolvePolicy(file, env).integrations;
    expect(p.proxy).toEqual({
      url: 'http://proxy.corp.example:3128',
      noProxy: 'login.corp.example',
    });
    expect(p.privateNetwork.secrets.entries).toEqual(['vault.corp.example']);
    expect(p.privateNetwork.identity.entries).toEqual(['10.0.0.0/8', 'idp.corp.example']);
    expect(
      resolvePolicy(file, policyFromEnv({ KRAMA_INTEGRATIONS_PROXY: 'env' })).integrations.proxy,
    ).toBe('env');
    expect(
      policyFromEnv({
        KRAMA_INTEGRATIONS_PROXY: 'http://p.example:8080',
        KRAMA_INTEGRATIONS_NO_PROXY: 'a.example',
        KRAMA_SECRETS_PRIVATE_HOSTS: 'vault.lan',
      }).integrations,
    ).toEqual({
      proxy: { url: 'http://p.example:8080', noProxy: 'a.example' },
      privateNetwork: { secrets: ['vault.lan'] },
    });
  });

  it('refuses a bad entry or a proxy that is not a URL, loudly', () => {
    expect(() =>
      resolvePolicy({ integrations: { privateNetwork: { secrets: ['10.0.0.0/99'] } } }),
    ).toThrow(PolicyError);
    expect(policyFile.safeParse({ integrations: { proxy: 'proxy.example' } }).success).toBe(false);
    expect(
      policyFile.safeParse({ integrations: { privateNetwork: { agents: ['x'] } } }).success,
    ).toBe(false);
  });

  it('is named at start-up when widened, without the proxy password', () => {
    const p = resolvePolicy({
      integrations: {
        proxy: { url: 'http://user:hunter2@proxy.corp.example:3128' },
        privateNetwork: { secrets: ['vault.corp.example'] },
      },
    }).integrations;
    const lines = integrationLines(p).join('\n');
    expect(lines).toContain('proxy.corp.example:3128');
    expect(lines).toContain('vault.corp.example');
    expect(lines).not.toContain('hunter2');
    expect(integrationLines(resolvePolicy().integrations)).toEqual([]);
  });
});

describe('a secret manager on the private network', () => {
  it('is named so on the control chain when its settings change', async () => {
    let held: OrgSecretSettings = { backend: 'internal' };
    const store = {
      forOrg: () => ({
        settings: async () => held,
        putSettings: async (s: OrgSecretSettings) => {
          held = s;
        },
        openToken: async () => 'hvs.token',
      }),
    } as unknown as OrgSecretsStorage;
    const recorded: Record<string, unknown>[] = [];
    const net = new PrivateNetwork(['vault.corp.example']);
    const service = new OrgSecretService({
      store,
      audit: async (_o, _k, _a, _s, detail) => void recorded.push(detail),
      external: () => {
        throw new Error('not called');
      },
      privateNetwork: (address) => onPrivateNetwork(net, address),
    });
    const admin = { id: 'u1', name: 'Ada', memberships: [], permissions: [] };
    await service.updateSettings('org_local', admin, {
      backend: 'vault',
      vault: { address: 'https://vault.corp.example:8200' },
    });
    await service.updateSettings('org_local', admin, {
      backend: 'vault',
      vault: { address: 'https://vault.example.com' },
    });
    expect(recorded[0]).toMatchObject({ privateNetwork: true });
    expect(recorded[1]).not.toHaveProperty('privateNetwork');
  });
});

/** Over real sockets on loopback: run with KRAMA_SLOW_TESTS=1, as CI and releases do. */
describe.skipIf(process.env.KRAMA_SLOW_TESTS !== '1')('over real sockets', () => {
  let provider: Server;
  let proxy: Server;
  let port: number;
  let proxyPort: number;
  const proxied: string[] = [];

  beforeAll(async () => {
    provider = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('direct');
    });
    // A forward proxy for plain http: it answers itself, so a request that reached it shows it went through.
    proxy = createServer((req, res) => {
      proxied.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('via-proxy');
    });
    await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    port = (provider.address() as AddressInfo).port;
    proxyPort = (proxy.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => provider.close(() => r()));
    await new Promise<void>((r) => proxy.close(() => r()));
  });

  const names: LookupAll = async (host) =>
    host === 'vault.corp.test' || host === 'other.corp.test'
      ? [{ address: '127.0.0.1', family: 4 }]
      : host === 'metadata.corp.test'
        ? [{ address: '169.254.169.254', family: 4 }]
        : [];
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'ok';
    } catch (e) {
      return e instanceof ProviderEgressError ? e.code : `other: ${(e as Error).message}`;
    }
  };

  it('reaches an allow-listed private host, and nothing else on the private network', async () => {
    const f = providerFetch({
      allowLoopback: false,
      lookup: names,
      privateNetwork: new PrivateNetwork(['vault.corp.test', '*.corp.test']),
    });
    expect(await (await f(`http://vault.corp.test:${port}/`)).text()).toBe('direct');
    // Listed by wildcard, but the name resolves to a metadata address: refused whatever the list says.
    expect(await code(f(`http://metadata.corp.test:${port}/`))).toBe('metadata');
    const strict = providerFetch({
      allowLoopback: false,
      lookup: names,
      privateNetwork: new PrivateNetwork(['vault.corp.test']),
    });
    expect(await code(strict(`http://other.corp.test:${port}/`))).toBe('loopback');
  });

  it('goes through the proxy when one is set, and straight out for what noProxy excludes', async () => {
    const via = providerFetch({
      allowLoopback: true,
      lookup: names,
      proxy: { url: `http://127.0.0.1:${proxyPort}` },
    });
    // The name does not resolve here: through a proxy it is the proxy's to resolve.
    expect(await (await via('http://login.example.test/x')).text()).toBe('via-proxy');
    expect(proxied).toContain('http://login.example.test/x');
    // A literal refused address is refused before anything leaves, proxy or not.
    expect(await code(via('http://169.254.169.254/'))).toBe('metadata');
    const bypass = providerFetch({
      allowLoopback: true,
      lookup: names,
      proxy: { url: `http://127.0.0.1:${proxyPort}`, noProxy: 'vault.corp.test' },
    });
    expect(await (await bypass(`http://vault.corp.test:${port}/`)).text()).toBe('direct');
    // A destination reached directly keeps the full guard.
    const guarded = providerFetch({
      allowLoopback: false,
      lookup: names,
      proxy: { url: `http://127.0.0.1:${proxyPort}`, noProxy: 'vault.corp.test' },
    });
    expect(await code(guarded(`http://vault.corp.test:${port}/`))).toBe('loopback');
  });

  it('keeps a proxy password out of the error when the proxy cannot be reached', async () => {
    const f = providerFetch({
      allowLoopback: true,
      proxy: { url: 'http://user:s3cr3t-proxy-pass@127.0.0.1:1' },
    });
    const e = await f('http://login.example.test/').catch((err: unknown) => err as Error);
    expect(e).toBeInstanceOf(Error);
    expect(String((e as Error).message)).not.toContain('s3cr3t-proxy-pass');
  });
});
