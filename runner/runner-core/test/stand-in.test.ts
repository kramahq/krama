import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { StandIn, type StandInRequest } from '../src/index.js';

const open: StandIn[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

/** A raw request, so the Host header and odd paths reach the stand-in as written. */
const send = (
  origin: string,
  o: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> =>
  new Promise((resolve, reject) => {
    const u = new URL(origin);
    const req = request(
      {
        host: u.hostname,
        port: u.port,
        method: o.method ?? 'POST',
        path: o.path,
        headers: o.headers ?? {},
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8').on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(o.body);
  });

async function standIn(
  endpoints: ('mcp' | 'events' | 'artifacts')[],
  maxBodyBytes?: number,
): Promise<{ origin: string; seen: StandInRequest[] }> {
  const seen: StandInRequest[] = [];
  const s = new StandIn({
    endpoints,
    ...(maxBodyBytes ? { maxBodyBytes } : {}),
    handle: async (r) => {
      seen.push(r);
      return {
        status: 200,
        headers: [
          ['content-type', 'text/event-stream'],
          ['mcp-session-id', 's-1'],
          ['set-cookie', 'session=leak'],
          ['x-internal', 'no'],
        ],
        body: (async function* () {
          yield new TextEncoder().encode('data: one\n\n');
          yield new TextEncoder().encode('data: two\n\n');
        })(),
      };
    },
  });
  open.push(s);
  return { origin: await s.listen(), seen };
}

describe('stand-in', () => {
  it('serves only the granted endpoints, on their own paths and methods', async () => {
    const { origin, seen } = await standIn(['mcp']);
    expect((await send(origin, { path: '/agent-events', body: '{}' })).status).toBe(404);
    expect((await send(origin, { path: '/other' })).status).toBe(404);
    const put = await send(origin, { method: 'PUT', path: '/mcp' });
    expect(put.status).toBe(405);
    expect(put.headers.allow).toBe('GET, POST, DELETE');
    expect((await send(origin, { path: '/mcp', body: '{}' })).status).toBe(200);
    expect(seen.map((r) => [r.endpoint, r.method, r.path])).toEqual([['mcp', 'POST', '/mcp']]);
  });

  it('takes loopback host names only', async () => {
    const { origin, seen } = await standIn(['events']);
    const evil = await send(origin, {
      path: '/agent-events',
      headers: { host: 'attacker.example:80' },
      body: '{}',
    });
    expect(evil.status).toBe(403);
    const local = await send(origin, {
      path: '/agent-events',
      headers: { host: `localhost:${new URL(origin).port}` },
      body: '{}',
    });
    expect(local.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('refuses paths with dot segments and bodies over the limit', async () => {
    const { origin, seen } = await standIn(['events'], 16);
    expect((await send(origin, { path: '/x/../agent-events', body: '{}' })).status).toBe(400);
    expect((await send(origin, { path: '/agent-events', body: 'x'.repeat(17) })).status).toBe(413);
    expect(seen).toHaveLength(0);
  });

  it('passes on only the headers that cross the link, both ways, and streams the answer', async () => {
    const { origin, seen } = await standIn(['mcp']);
    const res = await send(origin, {
      path: '/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer agent-token',
        cookie: 'a=b',
        'x-forwarded-for': '10.0.0.1',
        'mcp-session-id': 's-1',
      },
      body: '{"jsonrpc":"2.0"}',
    });
    expect(seen[0]!.headers).toEqual([
      ['content-type', 'application/json'],
      ['accept', 'application/json, text/event-stream'],
      ['mcp-session-id', 's-1'],
    ]);
    expect(new TextDecoder().decode(seen[0]!.body)).toBe('{"jsonrpc":"2.0"}');
    expect(res.status).toBe(200);
    expect(res.body).toBe('data: one\n\ndata: two\n\n');
    expect(res.headers['mcp-session-id']).toBe('s-1');
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.headers['x-internal']).toBeUndefined();
  });

  it('stops listening when closed', async () => {
    const s = new StandIn({
      endpoints: ['events'],
      handle: async () => ({ status: 204, headers: [] }),
    });
    const origin = await s.listen();
    expect((await send(origin, { path: '/agent-events', body: '{}' })).status).toBe(204);
    await s.close();
    await expect(send(origin, { path: '/agent-events', body: '{}' })).rejects.toThrow();
  });
});

describe('stand-in references in tool results', () => {
  const REF = 'krama-standin://endpoint/artifacts/api/v1/artifacts/art_1/content?ticket=tk_1';

  /** A stand-in whose MCP answer is `text` cut into `pieces` of the given length. */
  async function answering(
    text: string,
    o: { pieces?: number; type?: string; endpoints?: ('mcp' | 'events' | 'artifacts')[] },
  ) {
    const s = new StandIn({
      endpoints: o.endpoints ?? ['mcp', 'artifacts'],
      handle: async () => ({
        status: 200,
        headers: [['content-type', o.type ?? 'application/json']],
        body: (async function* () {
          const bytes = new TextEncoder().encode(text);
          const step = o.pieces ?? bytes.length;
          for (let i = 0; i < bytes.length; i += step) yield bytes.subarray(i, i + step);
        })(),
      }),
    });
    open.push(s);
    const origin = await s.listen();
    return { origin, res: await send(origin, { path: '/mcp', body: '{}' }) };
  }

  it('replaces a reference with its own origin, wherever the answer is cut', async () => {
    const json = JSON.stringify({
      url: REF,
      other: `see ${REF} and krama-standin://endpoint/artifacts`,
    });
    for (const pieces of [undefined, 1, 3, 7, 25, 26, 40]) {
      const { origin, res } = await answering(json, { pieces });
      expect(res.body, `pieces ${pieces}`).toBe(
        json.replaceAll('krama-standin://endpoint/artifacts', origin),
      );
    }
  });

  it('does the same in an event stream and keeps multi-byte characters whole', async () => {
    const sse = `event: message\ndata: {"url":"${REF}","note":"héllo ✓"}\n\n`;
    const { origin, res } = await answering(sse, { pieces: 5, type: 'text/event-stream' });
    expect(res.body).toBe(sse.replace('krama-standin://endpoint/artifacts', origin));
  });

  it('leaves alone an endpoint the spawn did not grant, and anything that is not JSON or events', async () => {
    const ungranted = await answering(REF, { endpoints: ['mcp'] });
    expect(ungranted.res.body).toBe(REF);
    const binary = await answering(REF, { type: 'application/octet-stream' });
    expect(binary.res.body).toBe(REF);
  });

  it('does not touch a name that merely starts like a granted one', async () => {
    const text = 'krama-standin://endpoint/artifactsx/a krama-standin://endpoint/mcp';
    const { origin, res } = await answering(text, { pieces: 4, endpoints: ['mcp', 'artifacts'] });
    expect(res.body).toBe(`krama-standin://endpoint/artifactsx/a ${origin}`);
  });
});
