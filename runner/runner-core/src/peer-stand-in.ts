import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { AGENT_CARD_PATH, rewriteCard } from '@kramahq/runner-link';
import {
  AGENT_METHODS,
  REQUEST_HEADERS,
  RESPONSE_HEADERS,
  originPath,
} from '@kramahq/runner-protocol';
import { AgentCallError, UpstreamUnavailableError, type EndpointResponse } from './upstream.js';

/** A request the stand-in of a peer received, before the runner core sends it on. */
export interface PeerRequest {
  method: 'GET' | 'POST';
  /** Path on the called agent's own listener, in origin form. */
  path: string;
  /** Lower-case names, in order; only those that cross the link. */
  headers: [string, string][];
  body: Uint8Array;
}

export interface PeerStandInOptions {
  /** The agent this stand-in is the address of (an instance id). */
  callee: string;
  handle: (req: PeerRequest, signal: AbortSignal) => Promise<EndpointResponse>;
  /** Largest request body taken. Default 4 MiB. */
  maxBodyBytes?: number;
  onError?: (e: unknown) => void;
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
const requestHeaderNames: readonly string[] = REQUEST_HEADERS;
const responseHeaderNames: readonly string[] = RESPONSE_HEADERS;
const methods: readonly string[] = AGENT_METHODS;
const CARD_MAX = 1024 * 1024;

/** What the calling agent is told when its call did not go through, and whether it may make it again. */
export function describeCallFailure(e: unknown): {
  status: number;
  retryAfter?: string;
  code: string;
  outcome: AgentCallError['outcome'];
  message: string;
} {
  if (e instanceof AgentCallError) {
    const base = { code: e.code, outcome: e.outcome };
    switch (e.outcome) {
      case 'not_delivered':
        return {
          ...base,
          status: 503,
          retryAfter: '5',
          message: `${e.message} Nothing was delivered: the call may be made again.`,
        };
      case 'failed':
        return { ...base, status: 502, message: `${e.message} Nothing was changed: ask again.` };
      case 'duplicate':
        return {
          ...base,
          status: 409,
          message: `${e.message} It is not sent a second time. Read the task instead (tasks/get) to see what became of it.`,
        };
      case 'uncertain':
        return {
          ...base,
          status: 502,
          message: `${e.message} The message may have been delivered. Do not send it again: read the task (tasks/get) or subscribe to it to see what became of it.`,
        };
    }
  }
  if (e instanceof UpstreamUnavailableError)
    return {
      status: 503,
      retryAfter: '5',
      code: 'upstream_unreachable',
      outcome: 'not_delivered',
      message:
        'This machine is not connected to Krama, so the other agent cannot be reached. Nothing was delivered: the call may be made again.',
    };
  return {
    status: 502,
    code: 'internal',
    outcome: 'uncertain',
    message: 'The call to the other agent failed and its outcome is not known.',
  };
}

/**
 * A loopback listener that stands in for one agent that runs on another runner (ADR-0035, "Placement is per agent").
 * The calling agent's configuration names it where it would name the peer; whatever it receives is handed to `handle`,
 * which sends it to the control plane to relay. One stand-in serves one caller and one callee, so the runner, not the
 * agent, says who is calling whom. It takes only loopback host names, `GET` and `POST`, and passes on only the headers
 * that cross the link, never credentials. In the peer's card the peer's own address is replaced by this one, so
 * everything the caller does next comes here too.
 */
export class PeerStandIn {
  private server: Server | undefined;
  private base = '';

  constructor(private readonly o: PeerStandInOptions) {}

  get callee(): string {
    return this.o.callee;
  }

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
    let rpcId: unknown;
    try {
      const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
      if (!LOOPBACK_HOSTS.includes(host)) return send(403, { error: 'forbidden host' });
      const path = req.url ?? '/';
      if (!originPath.safeParse(path).success) return send(400, { error: 'bad path' });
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
      const body = new Uint8Array(Buffer.concat(chunks));
      rpcId = jsonRpcId(body);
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
        { method: method as PeerRequest['method'], path, headers, body },
        aborted.signal,
      );
      const out: string[] = [];
      for (const [k, v] of answer.headers)
        if (responseHeaderNames.includes(k.toLowerCase())) out.push(k, v);

      // The card names the peer's address on its own machine; from here the peer is this stand-in.
      if (
        method === 'GET' &&
        answer.status === 200 &&
        answer.body &&
        AGENT_CARD_PATH.test(path.split('?')[0]!)
      ) {
        const raw = await collect(answer.body, CARD_MAX);
        let text = raw;
        try {
          text = JSON.stringify(rewriteCard(JSON.parse(raw), this.base));
        } catch {
          /* not JSON: handed on as it is */
        }
        res.writeHead(200, out).end(text);
        return;
      }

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
      // After the answer began the caller sees its stream break; before, it is told what became of its call.
      if (res.headersSent) return void res.destroy();
      const f = describeCallFailure(e);
      if (!(e instanceof AgentCallError) && !(e instanceof UpstreamUnavailableError))
        this.o.onError?.(e);
      const detail = { code: f.code, outcome: f.outcome, agent: this.o.callee };
      send(
        f.status,
        rpcId === undefined
          ? { error: { ...detail, message: f.message } }
          : {
              jsonrpc: '2.0',
              id: rpcId,
              error: { code: -32603, message: f.message, data: detail },
            },
        f.retryAfter ? { 'retry-after': f.retryAfter } : {},
      );
    }
  }
}

/** The id of a JSON-RPC request, so an error can be answered in kind. `undefined`: the body is not one. */
function jsonRpcId(body: Uint8Array): unknown {
  if (!body.length) return undefined;
  try {
    const v = JSON.parse(Buffer.from(body).toString('utf8')) as { jsonrpc?: unknown; id?: unknown };
    return v && typeof v === 'object' && v.jsonrpc === '2.0' && v.id !== undefined
      ? v.id
      : undefined;
  } catch {
    return undefined;
  }
}

async function collect(body: AsyncIterable<Uint8Array>, max: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > max) throw new Error('the agent card is too large');
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}
