import { request } from 'node:http';
import {
  LinkServer,
  RunnerLink,
  memoryConnector,
  type IncomingStream,
  type MemoryPipe,
} from '@kramahq/runner-link';
import { RELAY_AGENT_FEATURE, type RelayStreamOpen } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentCallError,
  LinkUpstream,
  PeerStandIn,
  UpstreamUnavailableError,
  type AgentCallRequest,
  type EndpointResponse,
  type PeerRequest,
} from '../src/index.js';

/**
 * The stand-in of a peer that runs on another runner, and the stream it becomes on the link. No agent process: the
 * calling agent is `fetch`, and the control plane is a link server that answers as its relay would.
 */
const stops: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

const text = (s: string): EndpointResponse => ({
  status: 200,
  headers: [['content-type', 'application/json']],
  body: (async function* () {
    yield new TextEncoder().encode(s);
  })(),
});

async function standIn(handle: (r: PeerRequest, signal: AbortSignal) => Promise<EndpointResponse>) {
  const s = new PeerStandIn({ callee: 'agt_Coder1', handle });
  stops.push(() => s.close());
  return { s, origin: await s.listen() };
}

const rpc = (messageId: string) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 7,
    method: 'message/send',
    params: { message: { messageId, role: 'user', parts: [] } },
  });

describe('the stand-in of a peer on another runner', () => {
  it('hands on the request with only the headers that cross the link, and streams the answer back', async () => {
    const seen: PeerRequest[] = [];
    const { origin } = await standIn(async (r) => {
      seen.push(r);
      return {
        status: 200,
        headers: [
          ['content-type', 'text/event-stream'],
          ['set-cookie', 'a=b'],
        ],
        body: (async function* () {
          yield new TextEncoder().encode('data: {"n":1}\n\n');
          yield new TextEncoder().encode('data: {"n":2}\n\n');
        })(),
      };
    });
    const res = await fetch(`${origin}/a2a?x=1`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'a2a-version': '1.0',
        authorization: 'Bearer agent-held-token',
        cookie: 'a=b',
      },
      body: rpc('m1'),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.text()).toBe('data: {"n":1}\n\ndata: {"n":2}\n\n');
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/a2a?x=1' });
    const names = seen[0]!.headers.map(([k]) => k);
    expect(names).toEqual(expect.arrayContaining(['a2a-version', 'content-type']));
    expect(names).not.toContain('authorization');
    expect(names).not.toContain('cookie');
    expect(new TextDecoder().decode(seen[0]!.body)).toBe(rpc('m1'));
  });

  it('serves the peer’s card with the peer’s address replaced by its own', async () => {
    const { origin } = await standIn(async () =>
      text(
        JSON.stringify({
          name: 'Coder',
          url: 'http://127.0.0.1:4101/a2a/jsonrpc',
          additionalInterfaces: [
            { transport: 'JSONRPC', url: 'http://127.0.0.1:4101/a2a/jsonrpc' },
          ],
        }),
      ),
    );
    const card = (await (await fetch(`${origin}/.well-known/agent-card.json`)).json()) as {
      url: string;
      additionalInterfaces: { url: string }[];
    };
    expect(card.url).toBe(`${origin}/a2a/jsonrpc`);
    expect(card.additionalInterfaces[0]!.url).toBe(`${origin}/a2a/jsonrpc`);
  });

  it('takes loopback hosts and GET or POST only', async () => {
    let calls = 0;
    const { origin } = await standIn(async () => {
      calls++;
      return text('{}');
    });
    expect((await fetch(`${origin}/`, { method: 'DELETE' })).status).toBe(405);
    // A page in a browser that resolved its own name to loopback (DNS rebinding) does not reach the peer.
    const rebound = await new Promise<number>((resolve, reject) =>
      request(`${origin}/`, { headers: { host: 'evil.example' } }, (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      })
        .on('error', reject)
        .end(),
    );
    expect(rebound).toBe(403);
    expect(calls).toBe(0);
  });

  it('tells the calling agent what became of a call that did not go through', async () => {
    let fail: Error = new Error('x');
    const { origin } = await standIn(async () => {
      throw fail;
    });
    const post = async () => {
      const res = await fetch(`${origin}/`, { method: 'POST', body: rpc('m2') });
      return {
        status: res.status,
        retry: res.headers.get('retry-after'),
        body: (await res.json()) as {
          id: number;
          error: { message: string; data: { code: string; outcome: string; agent: string } };
        },
      };
    };

    fail = new AgentCallError('not_delivered', 'upstream_unreachable', 'The runner is away.');
    let r = await post();
    expect(r).toMatchObject({ status: 503, retry: '5', body: { id: 7 } });
    expect(r.body.error.data).toEqual({
      code: 'upstream_unreachable',
      outcome: 'not_delivered',
      agent: 'agt_Coder1',
    });
    expect(r.body.error.message).toMatch(/The runner is away\. Nothing was delivered/);

    fail = new AgentCallError('uncertain', 'stream_lost', 'The connection was reset.');
    r = await post();
    expect(r).toMatchObject({ status: 502, retry: null });
    expect(r.body.error.data.outcome).toBe('uncertain');
    expect(r.body.error.message).toMatch(/may have been delivered\. Do not send it again/);

    fail = new AgentCallError('duplicate', 'duplicate_request', 'Already sent once.');
    r = await post();
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/not sent a second time/);

    fail = new UpstreamUnavailableError();
    r = await post();
    expect(r).toMatchObject({ status: 503, retry: '5' });
    expect(r.body.error.data.outcome).toBe('not_delivered');

    // A request that is not JSON-RPC is answered plainly.
    fail = new AgentCallError('failed', 'upstream_reset', 'The read broke off.');
    const plain = await fetch(`${origin}/.well-known/agent-card.json`);
    expect(plain.status).toBe(502);
    expect(await plain.json()).toMatchObject({
      error: { code: 'upstream_reset', outcome: 'failed' },
    });
  });
});

describe('a call to a peer, on the link', () => {
  type Served = IncomingStream & { open: RelayStreamOpen };
  const rig = async (o: { features?: string[]; sessionTtlMs?: number } = {}) => {
    const opens: RelayStreamOpen[] = [];
    let serve: (s: Served) => Promise<void> = async (s) => {
      await s.body.bytes();
      await s.respond(200, [['content-type', 'application/json']]);
      await s.write('{"ok":true}');
      await s.end();
    };
    const server = new LinkServer({
      features: o.features ?? [RELAY_AGENT_FEATURE],
      ...(o.sessionTtlMs ? { sessionTtlMs: o.sessionTtlMs } : {}),
      handlers: {
        stream: (_session, s) => {
          opens.push(s.open as RelayStreamOpen);
          void serve(s as Served).catch(() => undefined);
        },
      },
    });
    const pipes: MemoryPipe[] = [];
    let offline = false;
    const dial = memoryConnector(
      (t) => server.accept(t, { orgId: 'org_local', runnerId: 'rnr_t', kind: 'client' }),
      { onPipe: (p) => pipes.push(p) },
    );
    const link = new RunnerLink({
      connect: () => (offline ? Promise.reject(new Error('offline')) : dial()),
      runner: { id: 'rnr_t', kind: 'client', version: '0.0.0' },
      capabilities: {
        os: { platform: 'linux', arch: 'x64' },
        backends: [],
        labels: [],
        capacity: { maxAgents: 1, runningAgents: 0 },
      },
      features: [RELAY_AGENT_FEATURE],
      backoff: { initialMs: 5, maxMs: 20 },
    });
    const upstream = new LinkUpstream(() => undefined);
    upstream.attach(link);
    stops.push(() => {
      link.close();
      server.close();
    });
    await link.start();
    const request = (
      messageId: string,
      over: Partial<AgentCallRequest> = {},
    ): AgentCallRequest => ({
      requestId: `m_${messageId}_0000`,
      binding: { runId: 'run_1', agentInstanceId: 'agt_Lead1' },
      agentInstanceId: 'agt_Coder1',
      method: 'POST',
      path: '/',
      headers: [['content-type', 'application/json']],
      body: new TextEncoder().encode(rpc(messageId)),
      replay: 'never',
      ...over,
    });
    return {
      upstream,
      link,
      opens,
      request,
      serve: (f: typeof serve) => (serve = f),
      async reset() {
        offline = true;
        pipes.at(-1)!.disconnect();
        await new Promise((r) => setTimeout(r, (o.sessionTtlMs ?? 0) + 60));
        offline = false;
      },
    };
  };
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => 'answered',
      (e: unknown) => (e instanceof AgentCallError ? `${e.outcome}:${e.code}` : (e as Error).name),
    );

  it('is one stream whose target is the peer and whose binding is the calling agent', async () => {
    const t = await rig();
    const res = await t.upstream.call(t.request('m1'));
    let body = '';
    for await (const c of res.body!) body += new TextDecoder().decode(c);
    expect(body).toBe('{"ok":true}');
    expect(t.opens[0]).toMatchObject({
      target: { kind: 'agent', agentInstanceId: 'agt_Coder1' },
      binding: { runId: 'run_1', agentInstanceId: 'agt_Lead1' },
      method: 'POST',
      replay: 'never',
      requestId: 'm_m1_0000',
    });
  });

  it('says not delivered, uncertain or already sent, as the link knows it', async () => {
    const t = await rig({ sessionTtlMs: 30 });
    // Refused by the control plane before anything reached an agent: it may be made again, and is.
    t.serve(async (s) => s.abort('upstream_unreachable', { dispatched: false, message: 'away' }));
    expect(await outcome(t.upstream.call(t.request('m2')))).toBe(
      'not_delivered:upstream_unreachable',
    );
    // Aborted without that promise: uncertain, and the same message does not leave a second time.
    t.serve(async (s) => s.abort('stream_lost'));
    expect(await outcome(t.upstream.call(t.request('m2')))).toBe('uncertain:stream_lost');
    expect(await outcome(t.upstream.call(t.request('m2')))).toBe('duplicate:duplicate_request');
    expect(t.opens).toHaveLength(2);
    // A read that breaks off is only a failed read.
    expect(
      await outcome(
        t.upstream.call(t.request('m3', { replay: 'idempotent', requestId: 'r_read_00001' })),
      ),
    ).toBe('failed:stream_lost');

    // A reset of the link while the call is in flight: uncertain.
    t.serve(async (s) => void (await s.body.bytes()));
    const pending = outcome(t.upstream.call(t.request('m4')));
    await new Promise((r) => setTimeout(r, 40));
    await t.reset();
    expect(await pending).toBe('uncertain:stream_lost');
  });

  it('does not leave the runner when the control plane did not turn the relay on', async () => {
    const t = await rig({ features: [] });
    expect(await outcome(t.upstream.call(t.request('m5')))).toBe('not_delivered:not_allowed');
    expect(t.opens).toEqual([]);
  });
});
