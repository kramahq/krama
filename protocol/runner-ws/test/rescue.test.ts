import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WebSocketConnectError,
  rescuePoller,
  rescueReason,
  webSocketConnector,
} from '../src/index.js';
import { CERT, connectProxy, wsServer } from './helpers.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

/** A rescue address on loopback that records each poll and answers as told. */
async function rescueServer(answer: (body: unknown) => { status: number; body?: unknown }) {
  const seen: {
    headers: IncomingMessage['headers'];
    method?: string;
    url?: string;
    body: unknown;
  }[] = [];
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (c: Buffer) => (text += c.toString('utf8')));
    req.on('end', () => {
      const body = JSON.parse(text) as unknown;
      seen.push({ headers: req.headers, method: req.method, url: req.url, body });
      const a = answer(body);
      res.writeHead(a.status, { 'content-type': 'application/json' });
      res.end(a.body === undefined ? '' : JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  cleanup.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { url: `http://127.0.0.1:${port}/api/v1/runners/rescue`, seen };
}

describe('the rescue poller over HTTP', () => {
  it('posts the poll as JSON with fresh headers for this request, and reads the answer', async () => {
    const s = await rescueServer(() => ({ status: 200, body: { directive: { do: 'none' } } }));
    const asked: { url: string; method: string }[] = [];
    const poll = rescuePoller({
      url: s.url,
      env: {},
      headers: ({ url, method }) => {
        asked.push({ url: url.href, method });
        return { authorization: 'DPoP test-token', dpop: `proof-${asked.length}` };
      },
      userAgent: 'krama-runner/test',
    });
    const r = await poll(
      { reason: 'ws_refused', attempts: 3 },
      { signal: new AbortController().signal },
    );
    expect(r).toEqual({ status: 200, body: { directive: { do: 'none' } } });
    expect(s.seen[0]).toMatchObject({
      method: 'POST',
      url: '/api/v1/runners/rescue',
      body: { reason: 'ws_refused', attempts: 3 },
    });
    expect(s.seen[0]!.headers).toMatchObject({
      authorization: 'DPoP test-token',
      dpop: 'proof-1',
      'content-type': 'application/json',
      'user-agent': 'krama-runner/test',
    });
    expect(asked).toEqual([{ url: s.url, method: 'POST' }]);
  });

  it('reports a status without a body, so the link can tell an older server (404)', async () => {
    const s = await rescueServer(() => ({ status: 404 }));
    const poll = rescuePoller({ url: s.url, env: {}, headers: () => ({}) });
    expect(
      await poll({ reason: 'unknown', attempts: 3 }, { signal: new AbortController().signal }),
    ).toEqual({ status: 404 });
  });

  it('goes through the same proxy as the WebSocket would', async () => {
    const s = await rescueServer(() => ({ status: 200, body: { directive: { do: 'none' } } }));
    const p = await connectProxy();
    cleanup.push(() => p.close());
    const poll = rescuePoller({ url: s.url, env: {}, headers: () => ({}), proxy: p.url });
    const r = await poll(
      { reason: 'proxy_error', attempts: 3 },
      { signal: AbortSignal.timeout(2000) },
    );
    expect(r.status).toBe(200);
    expect(p.connects).toEqual([new URL(s.url).host]);
  });

  it('refuses clear text to a host that is not loopback', () => {
    expect(() =>
      rescuePoller({ url: 'http://krama.example/api/v1/runners/rescue', headers: () => ({}) }),
    ).toThrow(/https/);
  });
});

describe('why the WebSocket failed', () => {
  const err = (message: string, details: WebSocketConnectError['details'] = {}) =>
    new WebSocketConnectError(message, details);

  it('maps what the connector says to the closed list', () => {
    expect(rescueReason(err('The proxy refused the connection: 407', { status: 407 }))).toBe(
      'proxy_error',
    );
    expect(rescueReason(err('refused', { status: 403 }))).toBe('ws_refused');
    expect(rescueReason(err('bad cert', { code: 'SELF_SIGNED_CERT_IN_CHAIN' }))).toBe('tls_failed');
    expect(rescueReason(err('x', { code: 'ECONNREFUSED', via: 'proxy http://p:3128' }))).toBe(
      'proxy_error',
    );
    expect(rescueReason(err('Cannot connect to h: timed out', { code: 'ETIMEDOUT' }))).toBe(
      'ws_timeout',
    );
    expect(rescueReason(err('Cannot connect: connection refused', { code: 'ECONNREFUSED' }))).toBe(
      'ws_refused',
    );
    expect(rescueReason(err('Cannot connect to h: closed before it opened'))).toBe('ws_closed');
    expect(rescueReason(new Error('anything'))).toBe('unknown');
  });

  it('reads a real refusal and a real untrusted certificate', async () => {
    const plain = await wsServer();
    cleanup.push(() => plain.close());
    plain.refuse = { status: 400 };
    const refused = await webSocketConnector({ url: plain.url, env: {} })().catch(
      (e: unknown) => e,
    );
    expect(rescueReason(refused)).toBe('ws_refused');

    const secure = await wsServer({ tls: true });
    cleanup.push(() => secure.close());
    const untrusted = await webSocketConnector({ url: secure.url, env: {} })().catch(
      (e: unknown) => e,
    );
    expect(rescueReason(untrusted)).toBe('tls_failed');
    expect(CERT).toBeTruthy();
  });
});

describe('the connector and retry_at', () => {
  it('dials the address the link accepted, with headers made for that address', async () => {
    const s = await wsServer();
    cleanup.push(() => s.close());
    const asked: string[] = [];
    const connect = webSocketConnector({
      url: 'ws://127.0.0.1:1/api/v1/runners/connect',
      env: {},
      headers: ({ url }) => {
        asked.push(url.href);
        return {};
      },
    });
    const t = await connect({ url: new URL(s.url) });
    cleanup.push(async () => t.close());
    expect(t.open).toBe(true);
    expect(asked).toEqual([s.url]);
  });

  it('never goes from wss to ws because it was told to', async () => {
    const connect = webSocketConnector({ url: 'wss://krama.example/connect', env: {} });
    await expect(connect({ url: new URL('ws://krama.example/connect') })).rejects.toThrow(
      /not a secure address/,
    );
  });
});
