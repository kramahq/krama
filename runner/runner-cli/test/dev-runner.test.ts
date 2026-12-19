import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { connectUrl, createDevRunner, parseDevArgs } from '../src/index.js';

describe('connectUrl', () => {
  it.each([
    ['https://krama.example.com', 'wss://krama.example.com/api/v1/runners/connect'],
    ['http://127.0.0.1:4747', 'ws://127.0.0.1:4747/api/v1/runners/connect'],
    ['krama.example.com', 'wss://krama.example.com/api/v1/runners/connect'],
    ['wss://krama.example.com/custom/path', 'wss://krama.example.com/custom/path'],
  ])('%s -> %s', (given, want) => expect(connectUrl(given).href).toBe(want));

  it('refuses another scheme', () =>
    expect(() => connectUrl('ftp://x.test')).toThrow(/must start with https/));
});

describe('the command line', () => {
  const args = ['--dev', '--server', 'http://127.0.0.1:4747'];

  it('needs --dev, a server and a token', () => {
    expect(() => parseDevArgs(['--server', 'x'], { KRAMA_TOKEN: 't' })).toThrow(
      /not available yet/,
    );
    expect(() => parseDevArgs(['--dev'], { KRAMA_TOKEN: 't' })).toThrow(/--server is required/);
    expect(() => parseDevArgs(args, {})).toThrow(/token is required/);
  });

  it('takes the token from the environment, so it stays out of the process list', () => {
    expect(parseDevArgs(args, { KRAMA_TOKEN: 'from-env' }).options.token).toBe('from-env');
    expect(
      parseDevArgs([...args, '--token', 'flag'], { KRAMA_TOKEN: 'from-env' }).options.token,
    ).toBe('flag');
  });

  it('reads the other options', () => {
    const { options } = parseDevArgs(
      [
        ...args,
        '--id',
        'rnr_me',
        '--name',
        'Laptop',
        '--ca-file',
        'ca.pem',
        '--proxy',
        'http://p:3128',
        '--run',
        'a2a-x=/s/agent.js',
        '--verbose',
      ],
      { KRAMA_TOKEN: 't' },
    );
    expect(options).toMatchObject({
      runnerId: 'rnr_me',
      name: 'Laptop',
      caFile: 'ca.pem',
      proxy: 'http://p:3128',
      scripts: { 'a2a-x': '/s/agent.js' },
      verbose: true,
    });
  });

  it('rejects what it does not know and a malformed --run', () => {
    expect(() => parseDevArgs([...args, '--bogus'], { KRAMA_TOKEN: 't' })).toThrow(/bogus/);
    expect(() => parseDevArgs([...args, '--run', 'nope'], { KRAMA_TOKEN: 't' })).toThrow(
      /<backend id>=<script>/,
    );
    expect(() =>
      parseDevArgs([...args, '--backend', 'missing.json'], { KRAMA_TOKEN: 't' }),
    ).toThrow(/Cannot read the backend file/);
  });
});

describe('a runner that is turned away', () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = undefined;
  });

  const refuse = async (status: number) => {
    server = createServer();
    server.on('upgrade', (_req, socket) =>
      socket.end(`HTTP/1.1 ${status} X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`),
    );
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const lines: string[] = [];
    const runner = createDevRunner({
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: 'secret-token-value',
      env: {},
      backoff: { initialMs: 5, maxMs: 10 },
      log: (l) => lines.push(l),
    });
    void runner.start().catch(() => undefined);
    const said = () =>
      lines.some((l) =>
        /accept the token|admin role|dev-runner-connect|turned the runner away/.test(l),
      );
    for (let i = 0; i < 200 && !said(); i++) await new Promise((r) => setTimeout(r, 5));
    await runner.stop();
    return lines;
  };

  it.each([
    [401, /did not accept the token \(401\)/],
    [403, /needs the admin role/],
    [404, /--dev-runner-connect/],
  ])('says in words what %s means, once, and never prints the token', async (status, text) => {
    const lines = await refuse(status);
    expect(lines.filter((l) => text.test(l))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('secret-token-value');
  });

  it('says what it uploads and what it never does, before it connects', async () => {
    const lines = await refuse(401);
    const text = lines.join('\n');
    expect(text).toContain('Krama receives:');
    expect(text).toContain('Krama never receives:');
    expect(text).toContain('up to 1 MiB each');
    expect(text).toContain('Secret values');
    expect(lines.findIndex((l) => /Krama receives/.test(l))).toBeLessThan(
      lines.findIndex((l) => /^Connecting/.test(l)),
    );
  });

  it('reaches the server through the fallback when the WebSocket is refused, with the same credential', async () => {
    const polls: { auth?: string; id?: string; path?: string; body: string }[] = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        polls.push({
          auth: req.headers.authorization,
          id: req.headers['x-krama-runner-id'] as string | undefined,
          path: req.url,
          body,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ directive: { do: 'wait', afterMs: 60_000 }, holdMs: 50_000 }));
      });
    });
    server.on('upgrade', (_req, socket) =>
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'),
    );
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const runner = createDevRunner({
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: 'secret-token-value',
      runnerId: 'rnr_dev1',
      env: {},
      backoff: { initialMs: 5, maxMs: 10 },
      log: () => undefined,
    });
    void runner.start().catch(() => undefined);
    for (let i = 0; i < 400 && polls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await runner.stop();
    expect(polls[0]).toMatchObject({
      auth: 'Bearer secret-token-value',
      id: 'rnr_dev1',
      path: '/api/v1/runners/rescue',
    });
    expect(JSON.parse(polls[0]!.body)).toMatchObject({ attempts: 3 });
    expect(polls[0]!.body).not.toContain('secret-token-value');
  });

  it('rejects an id that is not a runner id', () => {
    expect(() =>
      createDevRunner({ server: 'http://127.0.0.1:1', token: 't', runnerId: 'laptop' }),
    ).toThrow(/must look like rnr_/);
  });
});
