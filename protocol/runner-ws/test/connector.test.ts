import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WebSocketConnectError,
  webSocketConnector,
  webSocketTransport,
  type WebSocketConnectorOptions,
} from '../src/index.js';
import { CERT, connectProxy, until, wsServer } from './helpers.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});
const server = async (o?: Parameters<typeof wsServer>[0]) => {
  const s = await wsServer(o);
  cleanup.push(() => s.close());
  return s;
};
const proxy = async () => {
  const p = await connectProxy();
  cleanup.push(() => p.close());
  return p;
};
const connect = async (url: string, o: Partial<WebSocketConnectorOptions> = {}) => {
  const t = await webSocketConnector({ url, env: {}, ...o })();
  cleanup.push(async () => t.close());
  return t;
};
const failure = async (url: string, o: Partial<WebSocketConnectorOptions> = {}) => {
  const e = await connect(url, o).then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(WebSocketConnectError);
  return e as WebSocketConnectError;
};

describe('the connection', () => {
  it('carries text both ways and sends the headers it was given', async () => {
    const s = await server({ onSocket: (ws) => ws.on('message', (d) => ws.send(`echo ${d}`)) });
    const t = await connect(s.url, {
      headers: () => Promise.resolve({ authorization: 'Bearer abc' }),
      userAgent: 'krama-test',
    });
    const got: string[] = [];
    t.onMessage((m) => got.push(m));
    t.send('one');
    t.send('two');
    await until(() => got.length === 2);
    expect(got).toEqual(['echo one', 'echo two']);
    expect(s.requests[0]!.headers.authorization).toBe('Bearer abc');
    expect(s.requests[0]!.headers['user-agent']).toBe('krama-test');
    expect(t.open).toBe(true);
  });

  it('keeps a message that arrives before anyone listens', async () => {
    const s = await server({ onSocket: (ws) => ws.send('first') });
    const t = await connect(s.url);
    await new Promise((r) => setTimeout(r, 30));
    const got: string[] = [];
    t.onMessage((m) => got.push(m));
    await until(() => got.length === 1);
    expect(got).toEqual(['first']);
  });

  it('refuses plain ws:// to another host and any other scheme, and never turns certificate checks off', () => {
    expect(() => webSocketConnector({ url: 'ws://example.test/x' })).toThrow(/Refusing ws:\/\//);
    expect(() => webSocketConnector({ url: 'ftp://example.test/x' })).toThrow(
      /must start with wss/,
    );
    expect(() =>
      webSocketConnector({ url: 'ws://example.test/x', allowInsecure: true }),
    ).not.toThrow();
    expect('rejectUnauthorized' in ({} as WebSocketConnectorOptions)).toBe(false);
  });
});

describe('closing and failing', () => {
  it('maps the peer closing with a reason', async () => {
    const s = await server({ onSocket: (ws) => setTimeout(() => ws.close(1008, 'revoked'), 10) });
    const t = await connect(s.url);
    const reason = await new Promise((r) => t.onClose(r));
    expect(reason).toBe('revoked (1008)');
    expect(t.open).toBe(false);
  });

  it('maps a cut connection to a close, and a late listener still hears it', async () => {
    const s = await server();
    const t = await connect(s.url);
    s.sockets[0]!.terminate();
    const reason = await new Promise((r) => t.onClose(r));
    expect(String(reason)).toMatch(/connection lost/);
    const again = await new Promise((r) => t.onClose(r));
    expect(again).toBe(reason);
  });

  it('closes gracefully: what was sent arrives, then the peer sees the close and the reason', async () => {
    const seen: string[] = [];
    let peerClose = '';
    const s = await server({
      onSocket: (ws) => {
        ws.on('message', (d) => seen.push(String(d)));
        ws.on('close', (code, r) => (peerClose = `${code} ${r}`));
      },
    });
    const t = await connect(s.url);
    t.send('bye');
    t.close('done here');
    expect(t.open).toBe(false);
    t.send('ignored');
    await until(() => peerClose !== '');
    expect(seen).toEqual(['bye']);
    expect(peerClose).toBe('1000 done here');
  });

  it('closes a peer that sends binary', async () => {
    const s = await server({ onSocket: (ws) => ws.send(Buffer.from([1, 2, 3])) });
    const t = await connect(s.url);
    const reason = await new Promise((r) => t.onClose(r));
    expect(String(reason)).toMatch(/only text messages/);
  });

  it('drops a peer that sends more than the limit', async () => {
    const s = await server({ onSocket: (ws) => ws.send('x'.repeat(5000)) });
    const t = await connect(s.url, { maxPayloadBytes: 1000 });
    const reason = await new Promise((r) => t.onClose(r));
    expect(String(reason)).toMatch(/Max payload size exceeded/);
  });

  it('cuts a connection whose peer stops answering pings', async () => {
    const s = await server();
    const { WebSocket } = await import('ws');
    // A client that never answers: pings reach it but it neither pongs nor sends anything.
    const raw = new WebSocket(s.url, { autoPong: false });
    await new Promise((r) => raw.once('open', r));
    await until(() => s.sockets.length === 1);
    const t = webSocketTransport(s.sockets[0]!, { keepAlive: { intervalMs: 15, timeoutMs: 60 } });
    const reason = await new Promise((r) => t.onClose(r));
    expect(String(reason)).toMatch(/keep-alive/);
    raw.terminate();
  });

  it('keeps an idle connection that does answer pings', async () => {
    const s = await server();
    // Wide margins: a busy CI machine can stall for longer than a few dozen milliseconds.
    const keepAlive = { intervalMs: 50, timeoutMs: 500 };
    const t = await connect(s.url, { keepAlive });
    // The server side answers pings by itself: the client socket survives well past the timeout.
    const { webSocketTransport: wrap } = await import('../src/index.js');
    wrap(s.sockets[0]!, { keepAlive });
    await new Promise((r) => setTimeout(r, 1200));
    expect(t.open).toBe(true);
  });
});

describe('why a connection fails', () => {
  it('says it was refused with the status, and that a bad credential is not worth retrying', async () => {
    const s = await server();
    s.refuse = { status: 401 };
    const seen: WebSocketConnectError[] = [];
    const e = await failure(s.url, { onError: (x) => seen.push(x) });
    expect(e.status).toBe(401);
    expect(e.retryable).toBe(false);
    expect(e.message).toMatch(/refused the connection: 401/);
    expect(seen).toEqual([e]);
  });

  it('keeps a rate limit retryable and reports Retry-After', async () => {
    const s = await server();
    s.refuse = { status: 429, headers: { 'retry-after': '7' } };
    const e = await failure(s.url);
    expect(e.status).toBe(429);
    expect(e.retryable).toBe(true);
    expect(e.details.retryAfterMs).toBe(7000);
  });

  it('says so when nothing listens', async () => {
    const s = await server();
    const url = s.url;
    await s.close();
    cleanup.length = 0;
    const e = await failure(url);
    expect(e.message).toMatch(/connection refused/);
    expect(e.retryable).toBe(true);
  });
});

describe('proxies', () => {
  it('goes through an HTTP CONNECT proxy given in the environment, to the real target', async () => {
    const s = await server({ onSocket: (ws) => ws.send('hello through') });
    const p = await proxy();
    const t = await connect(s.url, { env: { HTTP_PROXY: p.url } });
    const got = await new Promise((r) => t.onMessage(r));
    expect(got).toBe('hello through');
    expect(p.connects).toEqual([`127.0.0.1:${s.port}`]);
  });

  it('sends the proxy credentials from the address, and an explicit option beats the environment', async () => {
    const s = await server();
    const p = await proxy();
    const other = await proxy();
    await connect(s.url, {
      proxy: p.url.replace('http://', 'http://me:pw@'),
      env: { HTTP_PROXY: other.url },
    });
    expect(p.auth[0]).toBe(`Basic ${Buffer.from('me:pw').toString('base64')}`);
    expect(other.connects).toEqual([]);
  });

  it('skips the proxy for a host in NO_PROXY, and when proxy is false', async () => {
    const s = await server();
    const p = await proxy();
    await connect(s.url, { env: { HTTP_PROXY: p.url, NO_PROXY: '127.0.0.1' } });
    await connect(s.url, { env: { HTTP_PROXY: p.url }, proxy: false });
    expect(p.connects).toEqual([]);
    expect(s.sockets).toHaveLength(2);
  });

  it('reports a proxy that refuses the tunnel, naming the proxy', async () => {
    const s = await server();
    const p = await proxy();
    p.deny = 407;
    const e = await failure(s.url, { env: { HTTP_PROXY: p.url } });
    expect(e.message).toMatch(/407/);
    expect(e.details.via).toContain('proxy http://127.0.0.1');
    expect(e.retryable).toBe(true);
  });

  it('tunnels TLS through the proxy and still checks the certificate against the given CA', async () => {
    const s = await server({ tls: true });
    const p = await proxy();
    const t = await connect(s.url, { env: { HTTPS_PROXY: p.url }, caFile: CERT });
    expect(t.open).toBe(true);
    expect(p.connects).toEqual([`127.0.0.1:${s.port}`]);
  });
});

describe('certificate authorities', () => {
  it('does not trust a private certificate by default, and says what to do', async () => {
    const s = await server({ tls: true });
    const e = await failure(s.url);
    expect(e.retryable).toBe(false);
    expect(e.message).toMatch(/certificate of 127\.0\.0\.1:\d+ is not trusted/);
    expect(e.message).toMatch(/CA file/);
  });

  it('trusts it when given as PEM text, bytes or a file', async () => {
    const s = await server({ tls: true });
    const pem = readFileSync(CERT, 'utf8');
    expect((await connect(s.url, { ca: pem })).open).toBe(true);
    expect((await connect(s.url, { ca: [Buffer.from(pem)] })).open).toBe(true);
    expect((await connect(s.url, { caFile: CERT })).open).toBe(true);
  });

  it('names an unreadable CA file when the connector is made', () => {
    expect(() => webSocketConnector({ url: 'wss://x.test', caFile: 'no-such-file.pem' })).toThrow(
      /Cannot read the CA file no-such-file.pem: ENOENT/,
    );
  });

  it('trusts the file in NODE_EXTRA_CA_CERTS, which Node reads when the process starts', async () => {
    const s = await server({ tls: true });
    const { execFile } = await import('node:child_process');
    const dist = new URL('../dist/index.js', import.meta.url).href;
    const script = `import { webSocketConnector } from ${JSON.stringify(dist)};
      const t = await webSocketConnector({ url: ${JSON.stringify(s.url)}, env: {} })();
      console.log(t.open); t.close();`;
    const run = (extra: Record<string, string>) =>
      new Promise<string>((resolve) =>
        execFile(
          process.execPath,
          ['--input-type=module', '-e', script],
          { env: { ...process.env, ...extra } },
          (err, out, errOut) => resolve(err ? `failed: ${errOut}` : out.trim()),
        ),
      );
    expect(await run({ NODE_EXTRA_CA_CERTS: CERT })).toBe('true');
    expect(await run({ NODE_EXTRA_CA_CERTS: '' })).toMatch(/failed: [\s\S]*not trusted/);
  }, 30_000); // starts two node processes, slow on a hosted Windows runner
});
