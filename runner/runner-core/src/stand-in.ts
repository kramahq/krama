import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  ENDPOINT_RULES,
  REQUEST_HEADERS,
  RESPONSE_HEADERS,
  originPath,
  type LogicalEndpoint,
} from '@kramahq/runner-protocol';
import type { EndpointRequest, EndpointResponse } from './upstream.js';

/** A request a stand-in received, before the runner core decides where it goes. */
export type StandInRequest = Pick<
  EndpointRequest,
  'endpoint' | 'method' | 'path' | 'headers' | 'body'
>;

export type StandInHandler = (
  req: StandInRequest,
  signal: AbortSignal,
) => Promise<EndpointResponse>;

export interface StandInOptions {
  /** The endpoints this agent was granted. Anything else is not found. */
  endpoints: readonly LogicalEndpoint[];
  handle: StandInHandler;
  /** Largest request body taken. Default 4 MiB. */
  maxBodyBytes?: number;
  onError?: (e: unknown) => void;
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
const requestHeaderNames: readonly string[] = REQUEST_HEADERS;
const responseHeaderNames: readonly string[] = RESPONSE_HEADERS;

/**
 * A loopback listener that stands in for the control plane's endpoints for one agent (ADR-0035). The agent's
 * configuration names it instead of the real endpoint; the runner, not the agent, says who is calling, because each
 * agent has its own stand-in. It serves only the paths and methods of the endpoints the spawn granted, takes only
 * loopback host names (against DNS rebinding) and passes on only the headers that cross the link, never credentials.
 */
export class StandIn {
  private server: Server | undefined;
  private base = '';

  constructor(private readonly o: StandInOptions) {}

  /** `http://127.0.0.1:<port>`, once listening. */
  get origin(): string {
    return this.base;
  }

  async listen(): Promise<string> {
    const server = createServer((req, res) => void this.serve(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return this.base;
  }

  async close(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      if (res.headersSent) return void res.destroy();
      res
        .writeHead(status, { 'content-type': 'application/json', ...headers })
        .end(JSON.stringify(body));
    };
    try {
      const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
      if (!LOOPBACK_HOSTS.includes(host)) return send(403, { error: 'forbidden host' });
      const path = req.url ?? '/';
      if (!originPath.safeParse(path).success) return send(400, { error: 'bad path' });
      const bare = path.split('?')[0]!;
      const endpoint = this.o.endpoints.find(
        (e) => ENDPOINT_RULES[e].path.test(path) || ENDPOINT_RULES[e].path.test(bare),
      );
      if (!endpoint) return send(404, { error: 'not found' });
      const methods = ENDPOINT_RULES[endpoint].methods;
      const method = (req.method ?? 'GET').toUpperCase();
      if (!methods.includes(method))
        return send(405, { error: 'method not allowed' }, { allow: methods.join(', ') });

      const max = this.o.maxBodyBytes ?? 4 * 1024 * 1024;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > max) return send(413, { error: 'request too large' });
        chunks.push(chunk as Buffer);
      }
      const headers: [string, string][] = [];
      for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]!.toLowerCase();
        if (requestHeaderNames.includes(name)) headers.push([name, req.rawHeaders[i + 1]!]);
      }

      const aborted = new AbortController();
      res.once('close', () => {
        if (!res.writableFinished) aborted.abort();
      });
      const answer = await this.o.handle(
        {
          endpoint,
          method: method as EndpointRequest['method'],
          path,
          headers,
          body: new Uint8Array(Buffer.concat(chunks)),
        },
        aborted.signal,
      );
      const out: string[] = [];
      for (const [k, v] of answer.headers)
        if (responseHeaderNames.includes(k.toLowerCase())) out.push(k, v);
      res.writeHead(answer.status, out);
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      if (answer.body) {
        for await (const chunk of answer.body) {
          if (aborted.signal.aborted) break;
          if (!res.write(chunk))
            await new Promise<void>((resolve) => {
              res.once('drain', resolve);
              res.once('close', resolve);
            });
        }
      }
      res.end();
    } catch (e) {
      this.o.onError?.(e);
      send(502, { error: 'the control plane could not be reached' });
    }
  }
}
