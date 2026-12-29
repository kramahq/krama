/**
 * Settings for agents Krama did not start (issue #29, docs/external-agents.md): per-origin auth and TLS material, the
 * proxy and card trust, from the policy file, with every credential resolved by name through the secret resolver.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { A2AGateway } from '@kramahq/gateway';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExternalAgentsError,
  externalAgentLines,
  externalAgentOptions,
  externalAgentsSettings,
  requireSignedCard,
} from '../src/agents/external-settings.js';
import { policyFile, resolvePolicy } from '../src/api/policy.js';
import { serve, type RunningServer } from '../src/serve.js';

const SECRETS: Record<string, string> = {
  AGENT_TOKEN: 'bearer-value-never-logged',
  IDP_SECRET: 'client-secret-never-logged',
  CLIENT_CERT: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
  CLIENT_KEY: '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----',
};
const resolve = async (name: string) => SECRETS[name];

const SETTINGS = {
  proxy: { url: 'http://user:proxy-pass@proxy.corp.example:3128', noProxy: 'internal.example' },
  cards: { requireSigned: true, keys: { k1: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } } },
  origins: {
    'https://agent.example.com': { auth: { type: 'bearer', secret: 'AGENT_TOKEN' } },
    'https://mtls.example.com:8443': {
      auth: {
        type: 'oauth2_client_credentials',
        tokenUrl: 'https://login.example.com/token',
        clientId: 'krama',
        secret: 'IDP_SECRET',
        scope: 'a2a',
      },
      tls: { cert: 'CLIENT_CERT', key: 'CLIENT_KEY' },
    },
  },
};

describe('the settings for external agents', () => {
  it('are read from the policy file, as written', () => {
    const p = resolvePolicy(policyFile.parse({ externalAgents: SETTINGS }));
    expect(p.externalAgents).toEqual(SETTINGS);
    expect(resolvePolicy().externalAgents).toBeUndefined();
  });

  it('take credentials by name only, and agents by origin only', () => {
    const bad = (s: unknown) => externalAgentsSettings.safeParse(s).success;
    expect(bad({ origins: { 'https://a.example.com/path': {} } })).toBe(false);
    expect(bad({ origins: { 'agent.example.com': {} } })).toBe(false);
    expect(
      bad({ origins: { 'https://a.example.com': { auth: { type: 'bearer', token: 'raw' } } } }),
    ).toBe(false); // a value where a name goes is refused, not stored
    expect(
      bad({ origins: { 'https://a.example.com': { auth: { type: 'bearer', secret: 'a b' } } } }),
    ).toBe(false);
    expect(bad({ origins: { 'https://a.example.com': { tls: { cert: 'X', pem: 'Y' } } } })).toBe(
      false,
    );
    expect(bad({ proxy: 'proxy.example' })).toBe(false);
    expect(bad(SETTINGS)).toBe(true);
  });

  it('resolve every secret into the gateway options', async () => {
    const o = await externalAgentOptions(externalAgentsSettings.parse(SETTINGS), resolve);
    expect(o.auth).toEqual({
      'https://agent.example.com': { type: 'bearer', token: SECRETS['AGENT_TOKEN'] },
      'https://mtls.example.com:8443': {
        type: 'oauth2_client_credentials',
        tokenUrl: 'https://login.example.com/token',
        clientId: 'krama',
        clientSecret: SECRETS['IDP_SECRET'],
        scope: 'a2a',
      },
    });
    expect(o.tls).toEqual({
      'https://mtls.example.com:8443': { cert: SECRETS['CLIENT_CERT'], key: SECRETS['CLIENT_KEY'] },
    });
    expect(o.proxy).toEqual(SETTINGS.proxy);
    expect(o.cards).toEqual(SETTINGS.cards);
    expect(await externalAgentOptions(undefined, resolve)).toEqual({});
  });

  it('stop the start when a named secret is not set, saying which, and never echo a value', async () => {
    const missing = {
      origins: { 'https://agent.example.com': { auth: { type: 'bearer', secret: 'NOPE' } } },
    };
    await expect(
      externalAgentOptions(externalAgentsSettings.parse(missing), resolve),
    ).rejects.toThrow(/NOPE is not set \(KRAMA_SECRET_NOPE/);
    const half = { origins: { 'https://a.example.com': { tls: { cert: 'CLIENT_CERT' } } } };
    await expect(
      externalAgentOptions(externalAgentsSettings.parse(half), resolve),
    ).rejects.toBeInstanceOf(ExternalAgentsError);
  });

  it('are named at start-up without a secret or the proxy password', () => {
    const lines = externalAgentLines(externalAgentsSettings.parse(SETTINGS)).join('\n');
    expect(lines).toContain('https://agent.example.com: bearer token');
    expect(lines).toContain('OAuth client credentials, client certificate');
    expect(lines).toContain('signed agent cards required');
    expect(lines).toContain('proxy.corp.example:3128');
    for (const v of [...Object.values(SECRETS), 'proxy-pass']) expect(lines).not.toContain(v);
    expect(externalAgentLines(undefined)).toEqual([]);
    expect(externalAgentLines(undefined, ['a.example'])).toEqual([
      'External agents: only on a.example',
    ]);
    expect(externalAgentLines(undefined, [])).toEqual(['External agents: only on this machine']);
  });

  it('checks the card of the address the calls go to, and only where the gateway reads one', async () => {
    const asked: string[] = [];
    const gateway = {
      inspect: async (ref: { url: string; external?: boolean }) => {
        expect(ref.external).toBe(true);
        asked.push(ref.url);
        if (ref.url.includes('unsigned')) throw new Error('the card is not signed');
        return {} as never;
      },
    };
    const card = (url: string, endpointUrlOverride?: string) =>
      requireSignedCard(gateway, { name: 'vendor', agentCardUrl: url, endpointUrlOverride });
    await card('https://ok.example/.well-known/agent-card.json');
    await expect(card('https://ok.example/', 'https://unsigned.example/')).rejects.toThrow(
      /vendor cannot be used: this server requires signed agent cards.*not signed/,
    );
    expect(asked).toEqual([
      'https://ok.example/.well-known/agent-card.json',
      'https://unsigned.example/',
    ]);
    // Another path: the gateway would read a different card than the agent does, so it is refused unread.
    for (const url of ['https://ok.example/mine.json', 'https://ok.example/?card=2'])
      await expect(card(url)).rejects.toThrow(/must be at https:\/\/ok\.example\/\.well-known/);
    expect(asked).toHaveLength(2);
  });
});

/** Starts a server from a policy file and calls an agent through it: run with KRAMA_SLOW_TESTS=1, as CI does. */
describe.skipIf(process.env.KRAMA_SLOW_TESTS !== '1')('a server started from the settings', () => {
  const TOKEN = 'external-agents-test-token-0123';
  const home = mkdtempSync(join(tmpdir(), 'krama-external-agents-'));
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
  let agent: Server;
  let port: number;
  const open: RunningServer[] = [];

  beforeAll(async () => {
    // The agent sits behind a forward proxy on loopback: the proxy is the control point for external agents, so a
    // name that does not resolve here (`agent.test`) is the proxy's to reach. This one answers as the agent itself.
    agent = createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name: 'Settings agent',
          description: 'Answers for the external-agent settings test',
          version: '1.0.0',
          capabilities: { streaming: true },
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
          supportedInterfaces: [
            { url: 'http://agent.test/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
          ],
        }),
      );
    });
    await new Promise<void>((r) => agent.listen(0, '127.0.0.1', r));
    port = (agent.address() as AddressInfo).port;
    process.env['KRAMA_SECRET_SETTINGS_AGENT_TOKEN'] = 'token-from-the-resolver-0001';
  });
  afterAll(async () => {
    delete process.env['KRAMA_SECRET_SETTINGS_AGENT_TOKEN'];
    await Promise.all(open.map((s) => s.close()));
    await new Promise<void>((r) => agent.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  });

  const start = async (dir: string, settings: unknown) => {
    const h = join(home, dir);
    const policy = join(home, `${dir}.json`);
    writeFileSync(policy, JSON.stringify({ externalAgents: settings }));
    const s = await serve({
      argv: ['--home', h, '--token', TOKEN, '--port', '0', '--policy', policy],
      env: { KRAMA_OFFICIAL_SOURCE: 'off' },
      onError: () => undefined,
      krama: { tickMs: 3_600_000 },
    });
    open.push(s);
    return s;
  };
  const ref = {
    id: 'ext',
    url: 'http://agent.test',
    role: 'helper',
    backend: 'a2a',
    external: true,
  };

  it('authenticates to the agent with the secret it names, through the proxy it names', async () => {
    const s = await start('a', {
      proxy: { url: `http://127.0.0.1:${port}`, noProxy: '' },
      origins: {
        'http://agent.test': { auth: { type: 'bearer', secret: 'SETTINGS_AGENT_TOKEN' } },
      },
    });
    const report = await (s.krama.tenant.gateway as A2AGateway).inspect(ref);
    expect(report.signature).toBe('unsigned');
    const card = seen.find((r) => r.url === 'http://agent.test/.well-known/agent-card.json');
    expect(card?.headers['authorization']).toBe('Bearer token-from-the-resolver-0001');
  });

  it('refuses an unsigned card when the settings require a signature', async () => {
    const s = await start('b', {
      proxy: { url: `http://127.0.0.1:${port}`, noProxy: '' },
      cards: { requireSigned: true },
    });
    await expect((s.krama.tenant.gateway as A2AGateway).inspect(ref)).rejects.toMatchObject({
      code: 'untrusted_card',
    });
  });

  it('does not start when a named secret is not set', async () => {
    await expect(
      start('c', {
        origins: { 'http://agent.test': { auth: { type: 'bearer', secret: 'NOT_SET_ANYWHERE' } } },
      }),
    ).rejects.toBeInstanceOf(ExternalAgentsError);
  });
});
