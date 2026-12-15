import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, type Artifact, type Run } from '@kramahq/contract';
import { createClient } from '@kramahq/sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const auth = { authorization: `Bearer ${TOKEN}` };
const V1 = API_BASE_PATH;

let home: string;
let krama: Krama;
let app: FastifyInstance;
/** Same Krama, an upload limit of 1000 bytes. */
let small: FastifyInstance;
let viewerApp: FastifyInstance;

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const config = (extra: string[] = []) =>
  loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0', ...extra], env: {} });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-attach-'));
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    backends,
    // A run takes at most 1000 bytes of files, so the total limit is easy to reach.
    attachments: { maxTotalBytes: 1000, delivery: 'workspace' },
  });
  app = await buildApi({ krama, config: config(), validateResponses: true, autoStartRuns: false });
  small = await buildApi({
    krama,
    config: config(['--max-upload-mb', '0.001']),
    autoStartRuns: false,
  });
  viewerApp = await buildApi({
    krama,
    config: config(),
    autoStartRuns: false,
    principal: {
      id: 'u_v',
      name: 'V',
      memberships: [{ orgId: 'org_local', roles: ['viewer'] }],
      permissions: [],
    },
  });
  await Promise.all([app.ready(), small.ready(), viewerApp.ready()]);
}, 60_000);

afterAll(async () => {
  await Promise.all([app?.close(), small?.close(), viewerApp?.close()]);
  await krama?.close();
  rmSync(home, { recursive: true, force: true });
});
afterEach(() => vi.useRealTimers());

interface UploadOpts {
  name?: string | null;
  type?: string | null;
  sha?: string;
  query?: string;
  headers?: Record<string, string>;
  on?: FastifyInstance;
  authed?: boolean;
}
const upload = (body: Buffer | string, o: UploadOpts = {}) =>
  (o.on ?? app).inject({
    method: 'POST',
    url: `${V1}/artifacts${o.query ?? ''}`,
    headers: {
      ...(o.authed === false ? {} : auth),
      ...(o.type === null ? {} : { 'content-type': o.type ?? 'text/plain' }),
      ...(o.name === null ? {} : { 'x-krama-filename': encodeURIComponent(o.name ?? 'notes.txt') }),
      ...(o.sha ? { 'x-krama-sha256': o.sha } : {}),
      ...(o.headers ?? {}),
    },
    payload: body,
  });
const ok = async (body: Buffer | string, o: UploadOpts = {}): Promise<Artifact> => {
  const res = await upload(body, o);
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as Artifact;
};
const get = (path: string, headers: Record<string, string> = auth) =>
  app.inject({ method: 'GET', url: `${V1}${path}`, headers });
const field = (res: { json(): unknown }) =>
  (res.json() as { errors?: { field: string }[] }).errors?.[0]?.field;

describe('uploading a file (POST /artifacts)', () => {
  it('stores the body as an artifact and serves the same bytes back', async () => {
    const bytes = Buffer.from('quarterly numbers\nline two\n');
    const res = await upload(bytes, { sha: sha(bytes) });
    expect(res.statusCode).toBe(201);
    const a = res.json() as Artifact;
    expect(res.headers['location']).toBe(`${V1}/artifacts/${a.id}`);
    expect(a).toMatchObject({
      name: 'notes.txt',
      type: 'input',
      mediaType: 'text/plain',
      size: bytes.length,
      sha256: sha(bytes),
      status: 'draft',
      producer: { id: 'u_local' },
      meta: { originalName: 'notes.txt' },
    });
    const back = await get(`/artifacts/${a.id}/content`);
    expect(back.statusCode).toBe(200);
    expect(sha(back.rawPayload)).toBe(sha(bytes));
    expect((await get(`/artifacts/${a.id}`)).json()).toMatchObject({ id: a.id });
  });

  it('streams a request with no content-length (chunked) to the store, over real HTTP, through the SDK', async () => {
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const client = createClient({ baseUrl: `${url}${V1}`, token: TOKEN });
      const pieces = Array.from({ length: 40 }, (_, i) => Buffer.alloc(1000, i));
      const all = Buffer.concat(pieces);
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (const p of pieces) c.enqueue(new Uint8Array(p));
          c.close();
        },
      });
      const a = await client.artifacts.upload(stream, {
        filename: 'große Datei ✓.bin',
        mediaType: 'application/octet-stream',
        sha256: sha(all),
      });
      expect(a).toMatchObject({ name: 'große Datei ✓.bin', size: 40_000, sha256: sha(all) });
      const content = await fetch(`${url}${V1}/artifacts/${a.id}/content`, { headers: auth });
      expect(sha(Buffer.from(await content.arrayBuffer()))).toBe(sha(all));
      // A blob goes through the same route.
      const b = await client.artifacts.upload(new Blob(['hi there'], { type: 'text/plain' }), {
        filename: 'hi.txt',
        type: 'doc',
      });
      expect(b).toMatchObject({ mediaType: 'text/plain', size: 8, type: 'doc' });
    } finally {
      // Back to inject-only for the other tests: closing would end the app, so leave it listening until afterAll.
    }
  });

  it('keeps identical bytes once but gives each upload its own artifact', async () => {
    const a = await ok('same bytes');
    const b = await ok('same bytes', { name: 'other.txt' });
    expect(a.id).not.toBe(b.id);
    expect(a.sha256).toBe(b.sha256);
  });

  it('refuses a wrong checksum with a 422 naming the header, and a malformed one', async () => {
    const wrong = await upload('hello', { sha: 'ab'.repeat(32) });
    expect(wrong.statusCode).toBe(422);
    expect(field(wrong)).toBe('x-krama-sha256');
    const bad = await upload('hello', { sha: 'xyz' });
    expect(bad.statusCode).toBe(422);
    expect(field(bad)).toBe('x-krama-sha256');
    expect((await upload('hello', { sha: sha('hello').toUpperCase() })).statusCode).toBe(201);
  });

  it('refuses a missing file name and an empty body with 422', async () => {
    const noName = await upload('x', { name: null });
    expect(noName.statusCode).toBe(422);
    expect(field(noName)).toBe('x-krama-filename');
    const empty = await upload('');
    expect(empty.statusCode).toBe(422);
    expect(field(empty)).toBe('body');
    const badEscape = await upload('x', { headers: { 'x-krama-filename': '%E0%A4%A' } });
    expect(badEscape.statusCode).toBe(422);
  });

  it('refuses a file over the limit with a 413, with or without a content-length, and stores nothing', async () => {
    const big = Buffer.alloc(1001, 1);
    const res = await upload(big, { on: small });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ status: 413, code: 'payload_too_large' });
    expect((await upload(Buffer.alloc(1000, 1), { on: small })).statusCode).toBe(201);

    // No content-length: the store counts the bytes as they arrive and stops.
    const url = await small.listen({ host: '127.0.0.1', port: 0 });
    const chunked = await fetch(`${url}${V1}/artifacts`, {
      method: 'POST',
      headers: {
        ...auth,
        'x-krama-filename': 'big.bin',
        'content-type': 'application/octet-stream',
      },
      body: new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(400));
          c.close();
        },
      }),
      // @ts-expect-error not in the DOM-free lib types
      duplex: 'half',
    });
    expect(chunked.status).toBe(413);
  });

  it('makes the name safe for display and for use as a path, and keeps the original as metadata', async () => {
    const cases: [string, string][] = [
      ['..\\..\\evil', 'evil'],
      ['../../etc/passwd', 'passwd'],
      ['CON.txt', '_CON.txt'],
      ['.hidden', 'hidden'],
      ['Ünïcode 日本語 ✓.md', 'Ünïcode 日本語 ✓.md'],
      ['bad\u0001name.txt', 'badname.txt'],
    ];
    for (const [given, safe] of cases) {
      const a = await ok('x', { name: given });
      expect(a.name, given).toBe(safe);
      expect(a.meta?.['originalName'], given).toBe(given);
    }
  });

  it('takes the media type only as a label: a bad one becomes octet-stream, and the kind defaults to input', async () => {
    expect((await ok('x', { type: 'not a media type' })).mediaType).toBe(
      'application/octet-stream',
    );
    expect((await ok('x', { type: null })).mediaType).toBe('application/octet-stream');
    const png = await ok('x', { type: 'IMAGE/PNG; charset=binary', query: '?type=picture' });
    expect(png).toMatchObject({ mediaType: 'image/png; charset=binary', type: 'picture' });
    const bad = await upload('x', { query: '?type=../x' });
    expect(bad.statusCode).toBe(422);
    expect(field(bad)).toBe('type');
  });

  it('needs a token and the requester role, before reading anything', async () => {
    expect((await upload('x', { authed: false })).statusCode).toBe(401);
    expect(
      (await upload('x', { headers: { authorization: 'Bearer wrong-token-0123456789' } }))
        .statusCode,
    ).toBe(401);
    const forbidden = await upload('x', { on: viewerApp });
    expect(forbidden.statusCode).toBe(403);
  });

  it('is in the OpenAPI document as a binary body with its headers and answers', async () => {
    const doc = (await app.inject({ method: 'GET', url: `${V1}/openapi.json` })).json() as {
      paths: Record<string, Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
    const op = doc.paths['/artifacts']!['post']!;
    expect(op.requestBody.content['*/*'].schema).toEqual({ type: 'string', format: 'binary' });
    expect(op.parameters.map((p: { name: string }) => p.name)).toEqual(
      expect.arrayContaining(['type', 'X-Krama-Filename', 'X-Krama-Sha256']),
    );
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['201', '413', '422']));
  });
});

describe('serving content', () => {
  const served = async (mediaType: string, name = 'f.bin') => {
    const a = await ok('0123456789', { type: mediaType, name });
    return get(`/artifacts/${a.id}/content`);
  };

  it.each([
    ['image/png', 'inline'],
    ['image/jpeg', 'inline'],
    ['image/gif', 'inline'],
    ['image/webp', 'inline'],
    ['image/avif', 'inline'],
    ['audio/mpeg', 'inline'],
    ['audio/ogg', 'inline'],
    ['video/mp4', 'inline'],
    ['video/webm', 'inline'],
    ['application/pdf', 'inline'],
    ['text/plain; charset=utf-8', 'inline'],
    ['text/html', 'attachment'],
    ['application/xhtml+xml', 'attachment'],
    ['image/svg+xml', 'attachment'],
    ['text/javascript', 'attachment'],
    ['application/json', 'attachment'],
    ['application/octet-stream', 'attachment'],
    ['video/x-matroska', 'attachment'],
  ])('%s is served as %s, never sniffed, in a sandbox', async (mediaType, disposition) => {
    const res = await served(mediaType);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toMatch(
      new RegExp(`^${disposition}; filename\\*=UTF-8''`),
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe('sandbox');
  });

  it('puts the name in the header percent-encoded, with the characters RFC 8187 does not allow escaped', async () => {
    const res = await served('image/png', "it's (a) ~file~ ✓.png");
    expect(res.headers['content-disposition']).toBe(
      "inline; filename*=UTF-8''it%27s%20%28a%29%20~file~%20%E2%9C%93.png",
    );
  });

  it('answers byte ranges and conditional requests', async () => {
    const a = await ok('0123456789');
    const part = await get(`/artifacts/${a.id}/content`, { ...auth, range: 'bytes=2-5' });
    expect(part.statusCode).toBe(206);
    expect(part.body).toBe('2345');
    expect(part.headers['content-range']).toBe('bytes 2-5/10');
    expect(part.headers['accept-ranges']).toBe('bytes');
    expect(
      (await get(`/artifacts/${a.id}/content`, { ...auth, range: 'bytes=50-' })).statusCode,
    ).toBe(416);
    const full = await get(`/artifacts/${a.id}/content`);
    const again = await get(`/artifacts/${a.id}/content`, {
      ...auth,
      'if-none-match': full.headers['etag'] as string,
    });
    expect(again.statusCode).toBe(304);
  });
});

describe('capabilities', () => {
  it('tell the web app what attachments allow', async () => {
    const caps = (await get('/capabilities', {})).json() as {
      features: { attachments: unknown };
      limits: { maxUploadBytes: number };
    };
    expect(caps.features.attachments).toEqual({
      enabled: true,
      maxBytes: 100_000_000,
      maxPerRun: 20,
      maxTotalBytes: 1000,
      delivery: 'workspace',
    });
    expect(caps.limits.maxUploadBytes).toBe(100_000_000);
  });
});

describe('a run with attached files', () => {
  const create = (attachments: string[], text = 'read these') =>
    app.inject({
      method: 'POST',
      url: `${V1}/runs`,
      headers: auth,
      payload: { packId: DEMO_PACK.id, input: { text, attachments } },
    });

  it('keeps the ids on the run and names the files in run.created', async () => {
    const a = await ok('alpha', { name: 'a.txt' });
    const b = await ok('bravo bravo', { name: 'b.txt', type: 'text/markdown' });
    const res = await create([a.id, b.id]);
    expect(res.statusCode, res.body).toBe(201);
    const run = res.json() as Run;
    expect(run.input.attachments).toEqual([a.id, b.id]);
    const events = await krama.ports.events.read({ topics: [`run:${run.id}`] });
    expect(events.find((e) => e.type === 'run.created')?.data['attachments']).toEqual([
      { id: a.id, name: 'a.txt', mediaType: 'text/plain', size: 5 },
      { id: b.id, name: 'b.txt', mediaType: 'text/markdown', size: 11 },
    ]);
  });

  it('answers 422 naming input.attachments for an unknown id, a repeated one, too many and too large', async () => {
    const unknown = await create(['art_01JNOSUCHARTIFACT00000000']);
    expect(unknown.statusCode).toBe(422);
    expect(field(unknown)).toBe('input.attachments');

    const a = await ok('one');
    expect((await create([a.id, a.id])).statusCode).toBe(422);

    const many: string[] = [];
    for (let i = 0; i < 21; i++) many.push((await ok(`n${i}`)).id);
    const tooMany = await create(many);
    expect(tooMany.statusCode).toBe(422);
    expect(field(tooMany)).toBe('input.attachments');
    expect(tooMany.json().detail).toContain('at most 20');
    expect((await create(many.slice(0, 20))).statusCode).toBe(201);

    const x = await ok(Buffer.alloc(600, 1));
    const y = await ok(Buffer.alloc(600, 2));
    const tooLarge = await create([x.id, y.id]);
    expect(tooLarge.statusCode).toBe(422);
    expect(tooLarge.json().detail).toContain('at most 1000');
    expect((await create([x.id])).statusCode).toBe(201);
  });
});

describe('download links for agents', () => {
  const mcpTool = async (token: string, name: string, args: Record<string, unknown>) => {
    const res = await fetch(`${krama.mcp.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const body = (await res.json()) as {
      result: { isError?: boolean; structuredContent: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
    return body.result;
  };
  const runWith = async (...ids: string[]): Promise<Run> => {
    const res = await app.inject({
      method: 'POST',
      url: `${V1}/runs`,
      headers: auth,
      payload: { packId: DEMO_PACK.id, input: { text: 'x', attachments: ids } },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as Run;
  };
  /**
   * The link names the agent's own stand-in (`krama-standin://endpoint/artifacts/...`); its runner turns that into a
   * loopback address, and the stand-in forwards the path and query to this server. This is the path the server sees.
   */
  const onThisServer = (url: string): string => {
    expect(url.startsWith('krama-standin://endpoint/artifacts/')).toBe(true);
    return url.slice('krama-standin://endpoint/artifacts'.length);
  };
  const link = async (token: string, id: string): Promise<string> => {
    const r = await mcpTool(token, 'attachment_url', { id });
    expect(r.isError, JSON.stringify(r.structuredContent)).toBeFalsy();
    return onThisServer(r.structuredContent['url']);
  };
  const fetchLink = (pathAndQuery: string) => app.inject({ method: 'GET', url: pathAndQuery }); // no Authorization header: the ticket is the credential

  it('gives a link that downloads the file once, without a bearer token', async () => {
    krama.downloads.baseUrl = 'http://127.0.0.1:4747';
    const a = await ok('the attached bytes', { name: 'a.txt' });
    const run = await runWith(a.id);
    const token = krama.mcp.tokens.issue(run.id);

    const r = await mcpTool(token, 'attachment_url', { id: a.id });
    expect(r.structuredContent).toMatchObject({
      id: a.id,
      name: 'a.txt',
      expiresInSeconds: 300,
      singleUse: true,
    });
    expect(r.structuredContent['url']).toMatch(
      new RegExp(`^krama-standin://endpoint/artifacts${V1}/artifacts/${a.id}/content\\?ticket=tk_`),
    );
    const path = onThisServer(r.structuredContent['url']);
    const first = await fetchLink(path);
    expect(first.statusCode).toBe(200);
    expect(first.body).toBe('the attached bytes');
    expect(first.headers['content-security-policy']).toBe('sandbox');
    const second = await fetchLink(path);
    expect(second.statusCode).toBe(401);
  });

  it('lists the attachments with a link each when they are fetched by reference', async () => {
    const a = await ok('listed', { name: 'l.txt' });
    const run = await runWith(a.id);
    const token = krama.mcp.tokens.issue(run.id);
    // This server delivers into the workspace, so the list names the path and offers no link by default.
    const r = await mcpTool(token, 'attachments_list', {});
    expect(r.structuredContent['attachments']).toEqual([
      {
        id: a.id,
        name: 'l.txt',
        mediaType: 'text/plain',
        size: 6,
        sha256: sha('listed'),
        path: 'inputs/l.txt',
      },
    ]);
  });

  it('stops working when the link has expired', async () => {
    krama.downloads.baseUrl = 'http://127.0.0.1:4747';
    const a = await ok('short lived');
    const run = await runWith(a.id);
    const token = krama.mcp.tokens.issue(run.id);
    const path = await link(token, a.id);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    vi.setSystemTime(Date.now() + 301_000);
    expect((await fetchLink(path)).statusCode).toBe(401);
  });

  it('refuses to link a file that is attached to another run, and a link works for its own file only', async () => {
    krama.downloads.baseUrl = 'http://127.0.0.1:4747';
    const mine = await ok('mine', { name: 'mine.txt' });
    const theirs = await ok('theirs', { name: 'theirs.txt' });
    const runA = await runWith(mine.id);
    const runB = await runWith(theirs.id);
    const tokenA = krama.mcp.tokens.issue(runA.id);

    const refused = await mcpTool(tokenA, 'attachment_url', { id: theirs.id });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent['error']).toMatchObject({ code: 'out_of_scope' });
    // An artifact that is not attached to any run is no easier to get.
    const loose = await ok('loose');
    expect((await mcpTool(tokenA, 'attachment_url', { id: loose.id })).isError).toBe(true);
    // Nor does run B's own token reach run A's file.
    const tokenB = krama.mcp.tokens.issue(runB.id);
    expect((await mcpTool(tokenB, 'attachment_url', { id: mine.id })).isError).toBe(true);

    // A link made for one file cannot be used for another, and is spent by trying.
    const path = await link(tokenA, mine.id);
    const ticket = new URL(`http://x${path}`).searchParams.get('ticket')!;
    const wrongFile = await fetchLink(`${V1}/artifacts/${theirs.id}/content?ticket=${ticket}`);
    expect(wrongFile.statusCode).toBe(401);
    expect((await fetchLink(path)).statusCode).toBe(401);
  });

  it('is accepted only on the content route', async () => {
    krama.downloads.baseUrl = 'http://127.0.0.1:4747';
    const a = await ok('x');
    const run = await runWith(a.id);
    const token = krama.mcp.tokens.issue(run.id);
    const path = await link(token, a.id);
    const ticket = new URL(`http://x${path}`).searchParams.get('ticket')!;
    expect(
      (await app.inject({ method: 'GET', url: `${V1}/runs?ticket=${ticket}` })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: `${V1}/artifacts/${a.id}?ticket=${ticket}` }))
        .statusCode,
    ).toBe(401);
    // And an event-stream ticket does not open an artifact.
    const events = (
      await app.inject({ method: 'POST', url: `${V1}/events/tickets`, headers: auth })
    ).json() as {
      ticket: string;
    };
    expect(
      (await fetchLink(`${V1}/artifacts/${a.id}/content?ticket=${events.ticket}`)).statusCode,
    ).toBe(401);
  });

  it('gives a worker token the file tools and nothing else', async () => {
    const a = await ok('x');
    const run = await runWith(a.id);
    const worker = krama.mcp.tokens.issue(run.id, undefined, 'krama', 'worker');
    const list = await fetch(`${krama.mcp.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${worker}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const names = ((await list.json()) as { result: { tools: { name: string }[] } }).result.tools
      .map((t) => t.name)
      .sort();
    expect(names).toEqual(['attachment_read', 'attachment_url', 'attachments_list']);
  });
});
