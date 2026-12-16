/**
 * A hosted sandbox joins through `GET /api/v1/runners/connect` with its one-time join token (M13.4a): the endpoint exists
 * whenever a provisioner is configured, without the development flag, and takes the join token (an admin token only with
 * `--dev-runner-connect`).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerLink } from '@kramahq/runner-link';
import { WebSocketConnectError, webSocketConnector } from '@kramahq/runner-ws';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  RUNNER_CONNECT_PATH,
  buildApi,
  createKrama,
  loadConfig,
  type Krama,
} from '../src/index.js';

const TOKEN = 'hosted-join-token-0123456789';
const CAPS = {
  os: { platform: 'linux' as const, arch: 'arm64' },
  backends: [],
  labels: ['hosted'],
  capacity: { maxAgents: 1, runningAgents: 0 },
};

let root: string;
let krama: Krama;
let app: FastifyInstance;
let url: string;
const links: RunnerLink[] = [];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'krama-hosted-join-'));
  mkdirSync(join(root, 'home'));
  krama = await createKrama({
    home: join(root, 'home'),
    packs: [],
    definitions: [],
    // No engine is ever reached: nothing here provisions a sandbox.
    hosted: {
      kind: 'docker',
      image: 'krama/runner:test',
      controlUrl: 'ws://127.0.0.1:1/api/v1/runners/connect',
      host: 'tcp://127.0.0.1:1',
      owner: 'krama-join-test',
      hostedPacks: [],
      resources: {},
    },
  });
  app = await buildApi({
    krama,
    config: loadConfig({
      argv: ['--home', join(root, 'home'), '--token', TOKEN, '--port', '0', '--no-ui'],
      env: {},
    }),
  });
  url =
    (await app.listen({ host: '127.0.0.1', port: 0 })).replace('http', 'ws') + RUNNER_CONNECT_PATH;
}, 60_000);

afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

afterAll(async () => {
  await app?.close();
  await krama?.close();
  rmSync(root, { recursive: true, force: true });
});

const scope = (runnerId: string, runId = 'run_1') => ({ orgId: 'org_local', runId, runnerId });
const dial = (token: string) =>
  webSocketConnector({ url, env: {}, headers: { authorization: `Bearer ${token}` } })();
const refusal = async (token: string) => {
  const e = await dial(token).then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(WebSocketConnectError);
  return e as WebSocketConnectError;
};

describe('the runner endpoint with a provisioner configured', () => {
  it('admits a sandbox as hosted for its one run with its join token', async () => {
    const token = krama.runners.joinTokens.mint(scope('rnr_h_join1'), 60_000);
    const link = new RunnerLink({
      connect: webSocketConnector({ url, env: {}, headers: { authorization: `Bearer ${token}` } }),
      runner: { id: 'rnr_h_join1' as `rnr_${string}`, kind: 'hosted', version: '0.0.0' },
      capabilities: CAPS,
    });
    links.push(link);
    await link.start();
    expect(krama.runners.hub.runner('rnr_h_join1')).toMatchObject({
      kind: 'hosted',
      orgId: 'org_local',
      runId: 'run_1',
      connected: true,
    });
  });

  it('refuses a token that was used, forged or malformed, before upgrading', async () => {
    const token = krama.runners.joinTokens.mint(scope('rnr_h_join2'), 60_000);
    const link = new RunnerLink({
      connect: webSocketConnector({ url, env: {}, headers: { authorization: `Bearer ${token}` } }),
      runner: { id: 'rnr_h_join2' as `rnr_${string}`, kind: 'hosted', version: '0.0.0' },
      capabilities: CAPS,
    });
    links.push(link);
    await link.start();
    expect((await refusal(token)).status).toBe(401);
    expect((await refusal('krj1.forged.token')).status).toBe(401);
    expect((await refusal(TOKEN)).status).toBe(401); // the admin token is not a credential here without the dev flag
  });

  it('keeps refusing a browser origin', async () => {
    const token = krama.runners.joinTokens.mint(scope('rnr_h_join3'), 60_000);
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(url, {
        headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' },
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => resolve(101));
      ws.on('error', () => undefined);
    });
    expect(status).toBe(403);
    // The refusal came before the token was used.
    expect(krama.runners.hub.peekJoin(token)).toBeDefined();
  });
});
