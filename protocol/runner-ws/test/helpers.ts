import { createServer as createHttp, type IncomingMessage, type Server } from 'node:http';
import { createServer as createHttps } from 'node:https';
import {
  createServer as createNet,
  connect,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

export const CERT = fileURLToPath(new URL('./fixtures/test-cert.pem', import.meta.url));
export const KEY = fileURLToPath(new URL('./fixtures/test-key.pem', import.meta.url));

export interface TestServer {
  url: string;
  port: number;
  wss: WebSocketServer;
  server: Server;
  /** Every socket accepted so far. */
  sockets: WebSocket[];
  /** The upgrade requests seen. */
  requests: IncomingMessage[];
  /** Answer upgrades with this status instead of accepting. */
  refuse?: { status: number; headers?: Record<string, string> };
  close(): Promise<void>;
}

/** A WebSocket server on a free loopback port, plain or with the test certificate. */
export async function wsServer(
  o: { tls?: boolean; maxPayload?: number; onSocket?: (ws: WebSocket) => void } = {},
): Promise<TestServer> {
  const server: Server = o.tls
    ? createHttps({ cert: readFileSync(CERT), key: readFileSync(KEY) })
    : createHttp();
  const wss = new WebSocketServer({
    noServer: true,
    ...(o.maxPayload ? { maxPayload: o.maxPayload } : {}),
  });
  const t: TestServer = {
    url: '',
    port: 0,
    wss,
    server,
    sockets: [],
    requests: [],
    close: async () => {
      for (const s of t.sockets) s.terminate();
      await new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections();
    },
  };
  server.on('upgrade', (req, socket, head) => {
    t.requests.push(req);
    if (t.refuse) {
      const { status, headers = {} } = t.refuse;
      const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`);
      socket.end(
        `HTTP/1.1 ${status} X\r\nContent-Length: 0\r\nConnection: close\r\n${lines.join('')}\r\n`,
      );
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      t.sockets.push(ws);
      o.onSocket?.(ws);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.port = (server.address() as AddressInfo).port;
  t.url = `${o.tls ? 'wss' : 'ws'}://127.0.0.1:${t.port}/connect`;
  return t;
}

export interface TestProxy {
  url: string;
  /** `CONNECT` request targets, in order. */
  connects: string[];
  /** The `Proxy-Authorization` header of each CONNECT. */
  auth: (string | undefined)[];
  /** Answer CONNECT with this status instead of tunnelling. */
  deny?: number;
  close(): Promise<void>;
}

/** A tiny HTTP CONNECT proxy: it records what was asked and tunnels the bytes. */
export async function connectProxy(): Promise<TestProxy> {
  const open = new Set<Socket>();
  const p: TestProxy = { url: '', connects: [], auth: [], close: async () => undefined };
  const server: NetServer = createNet((client) => {
    open.add(client);
    client.on('close', () => open.delete(client));
    client.on('error', () => undefined);
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const head = buf.subarray(0, end).toString('latin1').split('\r\n');
      const rest = buf.subarray(end + 4);
      const [, target = ''] = head[0]!.split(' ');
      p.connects.push(target);
      p.auth.push(head.find((l) => /^proxy-authorization:/i.test(l))?.split(': ')[1]);
      if (p.deny) {
        client.end(`HTTP/1.1 ${p.deny} Denied\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      const [host, port] = [
        target.slice(0, target.lastIndexOf(':')),
        Number(target.slice(target.lastIndexOf(':') + 1)),
      ];
      const upstream = connect(port, host, () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        if (rest.length) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      open.add(upstream);
      upstream.on('close', () => open.delete(upstream));
      upstream.on('error', () => client.destroy());
      client.on('close', () => upstream.destroy());
    };
    client.on('data', onData);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  p.close = async () => {
    for (const s of open) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return p;
}

export const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const stop = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > stop) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};
