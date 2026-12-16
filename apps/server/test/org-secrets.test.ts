/**
 * The organisation's secret store through the API and the broker (ADR-0036, ADR-0035): administrators write, values are
 * never returned, organisations are isolated, the broker serves each hosted runner its own organisation's values, every
 * use is recorded without a value, and a Vault organisation keeps its values in Vault.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_BASE_PATH, ORG_LOCAL, type Principal } from '@kramahq/contract';
import { SecretBroker, type AgentBinding } from '@kramahq/runner-hub';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { brokerSecretStore } from '../src/secrets/broker-store.js';

const TOKEN = 'test-token-0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}` };
const V1 = API_BASE_PATH;
const ACME = 'org_acme';
const GLOBEX = 'org_globex';
const KEY_A = 'sk-ant-api03-ACME-secret-value-0001';
const KEY_G = 'sk-ant-api03-GLOBEX-secret-value-0002';
const VAULT_TOKEN = 'hvs.org-vault-token-NEVER-SHOWN';
const ALL_VALUES = [KEY_A, KEY_G, VAULT_TOKEN, 'replacement-value-0003', 'vault-held-value-0004'];

let home: string;
let krama: Krama;
let vaultServer: Server;
const vaultStore = new Map<string, string>();
const apps: Record<string, FastifyInstance> = {};
/** Everything an API answer said, to check afterwards that no value is in it. */
const said: string[] = [];

const person = (
  id: string,
  org: string,
  roles: Principal['memberships'][number]['roles'],
): Principal => ({
  id,
  name: id,
  memberships: [{ orgId: org, roles }],
  permissions: [],
});

const serve = async (name: string, principal: Principal, env: Record<string, string> = {}) => {
  apps[name] = await buildApi({
    krama,
    config: loadConfig({
      argv: ['--home', home, '--token', TOKEN, '--port', '0'],
      env,
    }),
    validateResponses: true,
    autoStartRuns: false,
    principal,
  });
  await apps[name]!.ready();
};

const call = async (
  who: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  o: { body?: unknown; org?: string } = {},
) => {
  const res = await apps[who]!.inject({
    method,
    url: `${V1}${path}`,
    headers: {
      ...auth,
      ...(o.org ? { 'x-krama-org': o.org } : {}),
      ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(o.body !== undefined ? { payload: o.body as object } : {}),
  });
  said.push(res.body);
  return res;
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-org-secrets-'));
  // A fake Vault KV v2: the one entry shape Krama writes, with the token checked.
  vaultServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, o?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(o === undefined ? undefined : JSON.stringify(o));
      };
      if (req.headers['x-vault-token'] !== VAULT_TOKEN) return send(403, { errors: ['denied'] });
      const m = /^\/v1\/(.+?)\/(data|metadata)\/(.+)$/.exec(req.url!);
      if (!m) return send(404);
      const key = `${m[1]}/${m[3]}`;
      if (req.method === 'GET' && m[2] === 'data')
        return vaultStore.has(key)
          ? send(200, { data: { data: { value: vaultStore.get(key) } } })
          : send(404);
      if (req.method === 'POST')
        return (
          vaultStore.set(
            key,
            (JSON.parse(Buffer.concat(chunks).toString()) as { data: { value: string } }).data
              .value,
          ),
          send(200, {})
        );
      if (req.method === 'DELETE') return (vaultStore.delete(key), send(204));
      send(404);
    });
  });
  await new Promise<void>((r) => vaultServer.listen(0, '127.0.0.1', r));
  krama = await createKrama({
    home,
    packs: [],
    definitions: [],
    externalSecrets: { allowLoopback: true },
  });
  await krama.orgs.add({ id: ACME, name: 'Acme', createdAt: '2030-01-01T00:00:00.000Z' });
  await krama.orgs.add({ id: GLOBEX, name: 'Globex', createdAt: '2030-01-01T00:00:00.000Z' });
  await serve('acme-admin', person('u_admin', ACME, ['admin']));
  await serve('acme-operator', person('u_op', ACME, ['operator']));
  await serve('acme-requester', person('u_req', ACME, ['requester']));
  await serve('globex-admin', person('u_g', GLOBEX, ['admin']));
}, 60_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  await new Promise<void>((r) => vaultServer.close(() => r()));
  rmSync(home, { recursive: true, force: true });
});

const hostedBinding = (orgId: string, refs: string[], runId = 'run_1'): AgentBinding => ({
  agentInstanceId: 'agt_1',
  runnerId: 'rnr_h1',
  orgId,
  runId,
  endpoints: [],
  digest: 'sha256:x',
  secretRefs: refs,
  credentials: {},
});

describe('secrets API', () => {
  it('lets an administrator add a secret and shows it back without its value', async () => {
    const made = await call('acme-admin', 'POST', '/secrets', {
      body: {
        name: 'ANTHROPIC_API_KEY',
        kind: 'apiKey',
        description: 'Team key',
        provider: 'a2a-claude',
        env: 'ANTHROPIC_API_KEY',
        value: `  ${KEY_A}\n`,
      },
    });
    expect(made.statusCode).toBe(201);
    expect(made.json()).toMatchObject({
      name: 'ANTHROPIC_API_KEY',
      kind: 'apiKey',
      location: 'internal',
      createdBy: 'u_admin',
      provider: 'a2a-claude',
    });
    expect(made.json()).not.toHaveProperty('value');
    const list = await call('acme-admin', 'GET', '/secrets');
    expect(list.json().items.map((s: { name: string }) => s.name)).toEqual(['ANTHROPIC_API_KEY']);
    expect((await call('acme-admin', 'GET', '/secrets/ANTHROPIC_API_KEY')).statusCode).toBe(200);
    // The name is looked up however it is spelled; a second of the same name is refused.
    expect(
      (
        await call('acme-admin', 'POST', '/secrets', {
          body: { name: 'anthropic-api-key', kind: 'apiKey', value: 'x' },
        })
      ).statusCode,
    ).toBe(409);
    // The stored value is trimmed for an API key.
    expect(await krama.orgSecrets.resolve(ACME, 'ANTHROPIC_API_KEY')).toBe(KEY_A);
  });

  it('lets operators see names but not change anything, and shows others nothing', async () => {
    expect((await call('acme-operator', 'GET', '/secrets')).statusCode).toBe(200);
    for (const [method, path, body] of [
      ['POST', '/secrets', { name: 'Other', kind: 'other', value: 'v' }],
      ['PUT', '/secrets/ANTHROPIC_API_KEY', { description: 'x' }],
      ['DELETE', '/secrets/ANTHROPIC_API_KEY', undefined],
      ['POST', '/secrets/ANTHROPIC_API_KEY/test', undefined],
      ['GET', '/secret-settings', undefined],
    ] as const)
      expect(
        (await call('acme-operator', method, path, body ? { body } : {})).statusCode,
        `${method} ${path}`,
      ).toBe(403);
    expect((await call('acme-requester', 'GET', '/secrets')).statusCode).toBe(403);
  });

  it('checks that a secret is present, and replaces its value', async () => {
    expect((await call('acme-admin', 'POST', '/secrets/ANTHROPIC_API_KEY/test')).json()).toEqual({
      present: true,
      location: 'internal',
    });
    const put = await call('acme-admin', 'PUT', '/secrets/ANTHROPIC_API_KEY', {
      body: { value: 'replacement-value-0003', description: 'Rotated' },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ description: 'Rotated', updatedBy: 'u_admin' });
    expect(await krama.orgSecrets.resolve(ACME, 'ANTHROPIC_API_KEY')).toBe(
      'replacement-value-0003',
    );
    expect((await call('acme-admin', 'POST', '/secrets/NOPE/test')).statusCode).toBe(404);
    expect(
      (
        await call('acme-admin', 'POST', '/secrets', {
          body: { name: '1bad', kind: 'other', value: 'v' },
        })
      ).statusCode,
    ).toBe(422);
  });

  it('keeps organisations apart', async () => {
    await call('globex-admin', 'POST', '/secrets', {
      body: { name: 'ANTHROPIC_API_KEY', kind: 'apiKey', value: KEY_G },
    });
    expect((await call('globex-admin', 'GET', '/secrets')).json().items).toHaveLength(1);
    expect(await krama.orgSecrets.resolve(GLOBEX, 'ANTHROPIC_API_KEY')).toBe(KEY_G);
    expect(await krama.orgSecrets.resolve(ACME, 'ANTHROPIC_API_KEY')).toBe(
      'replacement-value-0003',
    );
    // Acme's administrator cannot reach Globex's by naming it or by choosing its organisation.
    expect(
      (await call('acme-admin', 'GET', '/secrets', { org: GLOBEX })).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(await krama.orgSecrets.resolve(ORG_LOCAL, 'ANTHROPIC_API_KEY')).toBeUndefined();
  });
});

describe('the broker reads the store', () => {
  it('serves a hosted runner its own organisation, records the use without a value, and refuses a client runner', async () => {
    const masked: string[] = [];
    const issued: { orgId: string; issued: string[] }[] = [];
    const broker = new SecretBroker({
      store: brokerSecretStore({
        secrets: krama.orgSecrets,
        localOrg: ORG_LOCAL,
        env: { resolve: async () => undefined },
      }),
      mask: (v) => masked.push(v),
      record: (r) => {
        issued.push(r);
        void krama.orgSecrets.used(r.orgId as never, r.issued, r);
      },
    });
    const ask = (orgId: string, refs: string[], kind: 'hosted' | 'client' = 'hosted') =>
      broker.answer(
        { runnerId: 'rnr_h1', orgId, kind },
        { runId: 'run_1', agentInstanceId: 'agt_1', refs },
        hostedBinding(orgId, refs),
      );
    const a = await ask(ACME, ['ANTHROPIC_API_KEY', 'MISSING']);
    expect(a.secrets).toEqual([
      { ref: 'ANTHROPIC_API_KEY', secretValue: 'replacement-value-0003' },
    ]);
    expect(a.missing).toEqual(['MISSING']);
    expect(masked).toEqual(['replacement-value-0003']);
    const g = await ask(GLOBEX, ['ANTHROPIC_API_KEY']);
    expect(g.secrets[0]!.secretValue).toBe(KEY_G);
    await expect(ask(ACME, ['ANTHROPIC_API_KEY'], 'client')).rejects.toMatchObject({
      error: { code: 'secret_values_forbidden' },
    });
    // Use is recorded: last used on the secret, and on the control chain by name.
    await new Promise((r) => setTimeout(r, 50));
    const seen = (await call('acme-admin', 'GET', '/secrets/ANTHROPIC_API_KEY')).json();
    expect(seen.lastUsedAt).toBeTruthy();
    expect(seen.lastUsedRunId).toBe('run_1');
    const audit = (await call('acme-admin', 'GET', '/audit?action=secret')).json().items as {
      action: string;
      subject: { id: string };
      detail: Record<string, unknown>;
    }[];
    expect(audit.map((e) => e.action)).toEqual(
      expect.arrayContaining(['secret.created', 'secret.updated', 'secret.tested', 'secret.used']),
    );
    expect(audit.find((e) => e.action === 'secret.used')).toMatchObject({
      subject: { id: 'ANTHROPIC_API_KEY' },
      detail: { runId: 'run_1', runnerId: 'rnr_h1' },
    });
  });

  it('keeps the environment first for the built-in organisation only', async () => {
    const store = brokerSecretStore({
      secrets: krama.orgSecrets,
      localOrg: ORG_LOCAL,
      env: { resolve: async (ref) => (ref === 'FROM_ENV' ? 'env-value' : undefined) },
    });
    expect(await store(ORG_LOCAL, 'FROM_ENV')).toBe('env-value');
    expect(await store(ACME, 'FROM_ENV')).toBeUndefined();
    // The built-in organisation may also keep a secret in the store, which its own agents then resolve.
    await krama.orgSecrets.create(ORG_LOCAL, person('u_l', ORG_LOCAL, ['admin']), {
      name: 'LOCAL_ONLY',
      kind: 'other',
      value: 'local-store-value',
    });
    expect(await store(ORG_LOCAL, 'LOCAL_ONLY')).toBe('local-store-value');
    expect(await krama.ports.secrets.resolve('local_only')).toBe('local-store-value');
  });
});

describe('an external manager (Vault)', () => {
  it('keeps values in Vault and never shows the token', async () => {
    const address = `http://127.0.0.1:${(vaultServer.address() as AddressInfo).port}`;
    // The token is checked before anything is switched on.
    const set = await call('acme-admin', 'PUT', '/secret-settings', {
      body: { backend: 'vault', vault: { address, mount: 'kv' }, token: VAULT_TOKEN },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({
      backend: 'vault',
      vault: { address, mount: 'kv', pathPrefix: `krama/${ACME}`, tokenSet: true },
    });
    expect(JSON.stringify(set.json())).not.toContain(VAULT_TOKEN);
    const made = await call('acme-admin', 'POST', '/secrets', {
      body: { name: 'VAULT_KEY', kind: 'apiKey', value: 'vault-held-value-0004' },
    });
    expect(made.statusCode).toBe(201);
    expect(made.json().location).toBe('vault');
    expect([...vaultStore.entries()]).toEqual([
      [`kv/krama/${ACME}/VAULT_KEY`, 'vault-held-value-0004'],
    ]);
    expect(await krama.orgSecrets.resolve(ACME, 'VAULT_KEY')).toBe('vault-held-value-0004');
    expect((await call('acme-admin', 'POST', '/secrets/VAULT_KEY/test')).json()).toEqual({
      present: true,
      location: 'vault',
    });
    // Secrets set before the switch stay where they are until replaced.
    expect((await call('acme-admin', 'GET', '/secrets/ANTHROPIC_API_KEY')).json().location).toBe(
      'internal',
    );
    expect(await krama.orgSecrets.resolve(ACME, 'ANTHROPIC_API_KEY')).toBe(
      'replacement-value-0003',
    );
    expect((await call('acme-admin', 'DELETE', '/secrets/VAULT_KEY')).statusCode).toBe(204);
    expect(vaultStore.size).toBe(0);
    expect((await call('acme-admin', 'GET', '/secrets/VAULT_KEY')).statusCode).toBe(404);
  });

  it('refuses a Vault address that is not https, and a switch with no token', async () => {
    const bad = await call('globex-admin', 'PUT', '/secret-settings', {
      body: { backend: 'vault', vault: { address: 'http://vault.example.com' }, token: 't' },
    });
    expect(bad.statusCode).toBe(422);
    const noToken = await call('globex-admin', 'PUT', '/secret-settings', {
      body: { backend: 'vault', vault: { address: 'https://vault.example.com' } },
    });
    expect(noToken.statusCode).toBe(422);
  });
});

describe('no value in anything said', () => {
  it('never returned a value, a token or a replacement in any answer of this file', () => {
    const everything = said.join('\n');
    for (const v of ALL_VALUES) expect(everything).not.toContain(v);
  });
});
