/**
 * The Vault KV v2 adapter against a fake HTTP server that speaks the parts of the API Krama uses. No real Vault, no
 * network beyond loopback.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SecretBackendError, VaultKv2 } from '../src/secrets/vault.js';

const TOKEN = 'hvs.test-token-DO-NOT-LEAK';
const VALUE = 'sk-live-fake-vault-value-123';

interface Seen {
  method: string;
  url: string;
  token?: string | undefined;
  namespace?: string | undefined;
}
const store = new Map<string, string>();
const seen: Seen[] = [];
let server: Server;
let address: string;

const body = (req: IncomingMessage): Promise<string> =>
  new Promise((res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => res(Buffer.concat(parts).toString()));
  });

beforeAll(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const raw = await body(req);
      const header = (n: string) => req.headers[n] as string | undefined;
      seen.push({
        method: req.method!,
        url: req.url!,
        token: header('x-vault-token'),
        namespace: header('x-vault-namespace'),
      });
      const json = (status: number, o?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(o === undefined ? undefined : JSON.stringify(o));
      };
      if (header('x-vault-token') !== TOKEN)
        return json(403, { errors: [`permission denied for token ${header('x-vault-token')}`] });
      const m = /^\/v1\/([^/]+)\/(data|metadata)\/(.+)$/.exec(req.url!);
      if (!m) return json(404, { errors: [] });
      const [, mount, area, path] = m;
      const key = `${mount}/${path}`;
      if (req.method === 'GET' && area === 'data')
        return store.has(key)
          ? json(200, { data: { data: { value: store.get(key) }, metadata: { version: 1 } } })
          : json(404, { errors: [] });
      if (req.method === 'POST' && area === 'data') {
        store.set(key, (JSON.parse(raw) as { data: { value: string } }).data.value);
        return json(200, { data: { version: 1 } });
      }
      if (req.method === 'DELETE' && area === 'metadata') {
        store.delete(key);
        return json(204);
      }
      return json(404, { errors: [] });
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const vault = (over: Partial<ConstructorParameters<typeof VaultKv2>[0]> = {}) =>
  new VaultKv2({
    address,
    mount: 'secret',
    pathPrefix: 'krama/org_a',
    token: TOKEN,
    fetch,
    ...over,
  });

describe('Vault KV v2 adapter', () => {
  it('writes, reads, checks and removes an entry under the organisation path', async () => {
    const v = vault({ namespace: 'team-a' });
    expect(await v.read('ANTHROPIC_API_KEY')).toBeUndefined();
    expect(await v.exists('ANTHROPIC_API_KEY')).toBe(false);
    await v.write('ANTHROPIC_API_KEY', VALUE);
    expect(store.get('secret/krama/org_a/ANTHROPIC_API_KEY')).toBe(VALUE);
    expect(await v.read('ANTHROPIC_API_KEY')).toBe(VALUE);
    expect(await v.exists('ANTHROPIC_API_KEY')).toBe(true);
    await v.remove('ANTHROPIC_API_KEY');
    expect(await v.exists('ANTHROPIC_API_KEY')).toBe(false);
    // Removing what is not there is not an error.
    await v.remove('ANTHROPIC_API_KEY');
    const last = seen.at(-1)!;
    expect(last.namespace).toBe('team-a');
    expect(last.token).toBe(TOKEN);
    expect(v.describe()).toContain('secret/krama/org_a');
    expect(v.describe()).not.toContain(TOKEN);
  });

  it('refuses a wrong token without echoing the token or what the server said', async () => {
    const v = vault({ token: 'hvs.wrong-token-SECRET-BITS' });
    const e = await v.read('X').catch((err: unknown) => err);
    expect(e).toBeInstanceOf(SecretBackendError);
    expect((e as SecretBackendError).kind).toBe('denied');
    expect((e as Error).message).not.toContain('wrong-token');
    expect((e as Error).message).not.toContain('permission denied');
  });

  it('reports a manager that does not answer, naming no address', async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    await new Promise<void>((r) => dead.close(() => r()));
    const e = await vault({ address: url, timeoutMs: 500 })
      .read('X')
      .catch((err: unknown) => err);
    expect((e as SecretBackendError).kind).toBe('unreachable');
    expect((e as Error).message).not.toContain('127.0.0.1');
  });
});
