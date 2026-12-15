/**
 * The development runner endpoint, `GET /api/v1/runners/connect` (M13.3a): off by default, an admin bearer token only, and
 * limits on size, sockets and idleness. Everything runs on loopback sockets and takes a fraction of a second.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerLink, memoryConnector } from '@kramahq/runner-link';
import { webSocketConnector, WebSocketConnectError } from '@kramahq/runner-ws';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  RUNNER_CONNECT_PATH,
  RUNNER_ID_HEADER,
  buildApi,
  createKrama,
  loadConfig,
  localPrincipal,
  type ApiOptions,
  type Krama,
} from '../src/index.js';

const TOKEN = 'runner-connect-token-0123456789';
const bearer = { authorization: `Bearer ${TOKEN}` };
const CAPS = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 1, runningAgents: 0 },
};

let root: string;
let krama: Krama;
const apps: FastifyInstance[] = [];
const cleanup: (() => unknown)[] = [];

const serverAt = async (
  extra: string[] = ['--dev-runner-connect'],
  options: Partial<ApiOptions> = {},
): Promise<{ url: string; app: FastifyInstance }> => {
  const app = await buildApi({
    krama,
    config: loadConfig({
      argv: ['--home', join(root, 'home'), '--token', TOKEN, '--port', '0', '--no-ui', ...extra],
      env: {},
    }),
    ...options,
  });
  apps.push(app);
  const http = await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, url: http.replace('http', 'ws') + RUNNER_CONNECT_PATH };
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'krama-runner-connect-'));
  mkdirSync(join(root, 'home'));
  krama = await createKrama({ home: join(root, 'home'), packs: [], definitions: [] });
}, 60_000);

afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

afterAll(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await krama?.close();
  rmSync(root, { recursive: true, force: true });
});

const dial = (url: string, headers: Record<string, string>) =>
  webSocketConnector({ url, env: {}, headers })();
const refusal = async (url: string, headers: Record<string, string>) => {
  const e = await dial(url, headers).then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(WebSocketConnectError);
  return e as WebSocketConnectError;
};
const asRunner = (id: string) => ({ ...bearer, [RUNNER_ID_HEADER]: id });
const linkTo = (url: string, id: string) => {
  const link = new RunnerLink({
    connect: webSocketConnector({ url, env: {}, headers: asRunner(id) }),
    runner: { id, kind: 'client', version: '1.0.0' },
    capabilities: CAPS,
    backoff: { initialMs: 5, maxMs: 20 },
  });
  cleanup.push(() => link.close());
  return link;
};

describe('when it is not enabled', () => {
  it('is not there: the route answers 404, over HTTP and as an upgrade', async () => {
    const { url } = await serverAt([]);
    const http = await fetch(url.replace('ws', 'http'), { headers: bearer });
    expect(http.status).toBe(404);
    expect((await refusal(url, asRunner('rnr_off'))).status).toBe(404);
  });
});

describe('the flag', () => {
  const load = (argv: string[], env: NodeJS.ProcessEnv = {}) =>
    loadConfig({ argv: ['--home', join(root, 'home'), '--token', TOKEN, ...argv], env });

  it('is off by default and turned on by the flag or KRAMA_DEV_RUNNER_CONNECT=1', () => {
    expect(load([]).devRunnerConnect).toBe(false);
    expect(load(['--dev-runner-connect']).devRunnerConnect).toBe(true);
    expect(load([], { KRAMA_DEV_RUNNER_CONNECT: '1' }).devRunnerConnect).toBe(true);
    expect(load([], { KRAMA_DEV_RUNNER_CONNECT: '0' }).devRunnerConnect).toBe(false);
  });

  it('is refused on a network address unless the public address is https', () => {
    const remote = ['--host', '0.0.0.0', '--allow-remote', '--dev-runner-connect'];
    expect(() => load(remote)).toThrow(/loopback, or set --public-url to an https/);
    expect(() => load([...remote, '--public-url', 'http://krama.example.com'])).toThrow(/https/);
    expect(load([...remote, '--public-url', 'https://krama.example.com']).devRunnerConnect).toBe(
      true,
    );
  });
});

describe('who may connect', () => {
  it('needs a bearer token: none, a wrong one and a cookie are all 401', async () => {
    const { url } = await serverAt();
    expect((await refusal(url, { [RUNNER_ID_HEADER]: 'rnr_a1' })).status).toBe(401);
    expect(
      (
        await refusal(url, {
          authorization: 'Bearer wrong-wrong-wrong-wrong',
          [RUNNER_ID_HEADER]: 'rnr_a1',
        })
      ).status,
    ).toBe(401);
    expect(
      (await refusal(url, { cookie: 'krama_session=abc', [RUNNER_ID_HEADER]: 'rnr_a1' })).status,
    ).toBe(401);
  });

  it('never takes the token from the address', async () => {
    const { url } = await serverAt();
    expect((await refusal(`${url}?token=${TOKEN}`, { [RUNNER_ID_HEADER]: 'rnr_a1' })).status).toBe(
      401,
    );
  });

  it('needs the admin role of the organisation', async () => {
    const { url } = await serverAt(undefined, {
      principal: localPrincipal('u_op', 'Operator', ['operator']),
    });
    const e = await refusal(url, asRunner('rnr_op1'));
    expect(e.status).toBe(403);
    expect(e.retryable).toBe(false);
  });

  it('refuses a browser: any Origin header', async () => {
    const { url } = await serverAt();
    expect(
      (await refusal(url, { ...asRunner('rnr_br1'), origin: 'https://evil.example' })).status,
    ).toBe(403);
    // Not even this server's own page: a runner is not a browser.
    expect(
      (await refusal(url, { ...asRunner('rnr_br1'), origin: 'http://127.0.0.1:4747' })).status,
    ).toBe(403);
  });

  it('can be told which origins to allow', async () => {
    const { url } = await serverAt(undefined, {
      runnerConnect: { allowedOrigins: ['https://ok.example'] },
    });
    const t = await dial(url, { ...asRunner('rnr_br2'), origin: 'https://ok.example' });
    cleanup.push(() => t.close());
    expect(t.open).toBe(true);
  });

  it('needs a well-formed runner id', async () => {
    const { url } = await serverAt();
    expect((await refusal(url, bearer)).status).toBe(400);
    expect((await refusal(url, { ...bearer, [RUNNER_ID_HEADER]: 'laptop' })).status).toBe(400);
    expect(
      (await refusal(url, { ...bearer, [RUNNER_ID_HEADER]: 'rnr_' + 'x'.repeat(200) })).status,
    ).toBe(400);
  });

  it('does not let an organisation take a runner id another organisation holds', async () => {
    const { url } = await serverAt();
    // The other organisation must exist: a runner of an organisation the server does not know is refused outright.
    await krama.orgs.add({
      id: 'org_other' as never,
      name: 'Other',
      createdAt: '2026-12-16T00:00:00.000Z',
    });
    const other = new RunnerLink({
      connect: memoryConnector((t) =>
        krama.runners.hub.accept(t, { orgId: 'org_other', runnerId: 'rnr_taken', kind: 'client' }),
      ),
      runner: { id: 'rnr_taken', kind: 'client', version: '1.0.0' },
      capabilities: CAPS,
    });
    cleanup.push(() => other.close());
    await other.start();
    expect((await refusal(url, asRunner('rnr_taken'))).status).toBe(409);
  });
});

describe('a runner that is let in', () => {
  it('becomes a runner of kind client in the hub, in the caller organisation, and resumes after a cut', async () => {
    const { url } = await serverAt();
    const link = linkTo(url, 'rnr_dev1');
    const first = await link.start();
    expect(first.status).toBe('new');
    expect(krama.runners.hub.runner('rnr_dev1')).toMatchObject({
      kind: 'client',
      orgId: 'org_local',
      connected: true,
    });

    const sessions: string[] = [];
    link.on('session', (s) => sessions.push(s.status));
    for (const s of apps.at(-1)!.websocketServer.clients) s.terminate();
    await new Promise<void>((r) => link.on('session', () => r()));
    expect(sessions).toEqual(['resumed']);
  });

  it('says it is a kind it was not given: a runner claiming to be hosted is rejected by the link', async () => {
    const { url } = await serverAt();
    const link = new RunnerLink({
      connect: webSocketConnector({ url, env: {}, headers: asRunner('rnr_kind1') }),
      runner: { id: 'rnr_kind1', kind: 'hosted', version: '1.0.0' },
      capabilities: CAPS,
    });
    cleanup.push(() => link.close());
    const rejected = new Promise((r) => link.on('rejected', r));
    void link.start().catch(() => undefined);
    expect(await rejected).toMatchObject({ code: 'runner_kind_not_allowed' });
  });
});

describe('limits', () => {
  it('allows a few sockets for one runner, then answers 429 with Retry-After, and frees the slot on close', async () => {
    const { url } = await serverAt(undefined, { runnerConnect: { maxPerRunner: 1 } });
    const first = await dial(url, asRunner('rnr_lim1'));
    const e = await refusal(url, asRunner('rnr_lim1'));
    expect(e.status).toBe(429);
    expect(e.retryable).toBe(true);
    expect(e.details.retryAfterMs).toBe(5000);
    // Another runner is not affected.
    const other = await dial(url, asRunner('rnr_lim2'));
    cleanup.push(() => other.close());
    first.close();
    await new Promise<void>((r) => first.onClose(() => r()));
    const again = await dial(url, asRunner('rnr_lim1'));
    expect(again.open).toBe(true);
    again.close();
  });

  it('caps the sockets of all runners', async () => {
    const { url } = await serverAt(undefined, { runnerConnect: { maxTotal: 2 } });
    const a = await dial(url, asRunner('rnr_tot1'));
    const b = await dial(url, asRunner('rnr_tot2'));
    expect((await refusal(url, asRunner('rnr_tot3'))).status).toBe(429);
    a.close();
    b.close();
  });

  it('closes a socket that sends a message over the limit, with 1009', async () => {
    const { url } = await serverAt(undefined, { runnerConnect: { maxMessageBytes: 2000 } });
    const t = await dial(url, asRunner('rnr_big1'));
    const closed = new Promise<string | undefined>((r) => t.onClose(r));
    t.send('x'.repeat(5000));
    expect(await closed).toMatch(/1009/);
  });

  it('closes a socket that sends binary', async () => {
    const { url } = await serverAt();
    const ws = new WebSocket(url, { headers: asRunner('rnr_bin1') });
    await new Promise((r) => ws.once('open', r));
    const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
    ws.send(Buffer.from([1, 2, 3]));
    expect(await closed).toBe(1003);
  });

  it('cuts a socket that stops answering pings', async () => {
    const { url } = await serverAt(undefined, {
      runnerConnect: { pingIntervalMs: 15, idleTimeoutMs: 60 },
    });
    const ws = new WebSocket(url, { headers: asRunner('rnr_idle1'), autoPong: false });
    await new Promise((r) => ws.once('open', r));
    const started = Date.now();
    await new Promise((r) => ws.once('close', r));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
