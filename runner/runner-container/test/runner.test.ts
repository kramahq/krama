import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LinkServer, createMemoryPipe, type Transport } from '@kramahq/runner-link';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  RunnerConfigError,
  defaultConnectorFactory,
  defaultRescueFactory,
  readContainerConfig,
  startContainerRunner,
  type RunningContainerRunner,
} from '../src/index.js';

const SECRET = 'krj1.payload.mac-SECRET-VALUE';
const env = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  KRAMA_CONTROL_URL: 'https://krama.example.com/runner-link',
  KRAMA_JOIN_TOKEN: SECRET,
  KRAMA_RUNNER_ID: 'rnr_h_0123',
  KRAMA_RUN_ID: 'run_1',
  ...extra,
});

describe('container configuration', () => {
  it('reads the environment, turns http into ws, and keeps the token out of the config object', () => {
    const c = readContainerConfig(env());
    expect(c).toMatchObject({
      controlUrl: 'wss://krama.example.com/runner-link',
      runnerId: 'rnr_h_0123',
      runId: 'run_1',
      maxAgents: 8,
    });
    expect(c.token()).toBe(SECRET);
    expect(JSON.stringify(c)).not.toContain(SECRET);
    expect(String(Object.values(c))).not.toContain(SECRET);
  });

  it('refuses what is missing or unsafe, without echoing the token', () => {
    expect(() => readContainerConfig(env({ KRAMA_CONTROL_URL: undefined }))).toThrow(
      RunnerConfigError,
    );
    expect(() => readContainerConfig(env({ KRAMA_JOIN_TOKEN: undefined }))).toThrow(
      /KRAMA_JOIN_TOKEN/,
    );
    expect(() => readContainerConfig(env({ KRAMA_RUNNER_ID: undefined }))).toThrow(
      /KRAMA_RUNNER_ID/,
    );
    expect(() =>
      readContainerConfig(env({ KRAMA_CONTROL_URL: `wss://h/x?token=${SECRET}` })),
    ).toThrow(/no query/);
    try {
      readContainerConfig(env({ KRAMA_CONTROL_URL: `wss://u:${SECRET}@h/x` }));
    } catch (e) {
      expect(String(e)).not.toContain(SECRET);
    }
    expect(() => readContainerConfig(env({ KRAMA_MAX_AGENTS: '0' }))).toThrow(/KRAMA_MAX_AGENTS/);
  });
});

describe('the default connector', () => {
  it('refuses ws:// to another host unless allowed, and never takes a token in the URL', () => {
    expect(() =>
      defaultConnectorFactory({
        url: 'ws://host.docker.internal:4747/x',
        token: 't',
        runnerId: 'rnr_x',
      }),
    ).toThrow(/Refusing ws:\/\//);
    expect(() =>
      defaultConnectorFactory({
        url: 'ws://host.docker.internal:4747/x',
        token: 't',
        runnerId: 'rnr_x',
        allowInsecure: true,
      }),
    ).not.toThrow();
  });

  it('sends the join token as the bearer credential of the upgrade', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    const seen = new Promise<string | undefined>((res) =>
      wss.on('connection', (_s, req) => res(req.headers.authorization)),
    );
    await new Promise((r) => wss.once('listening', r));
    const { port } = wss.address() as { port: number };
    const t = await defaultConnectorFactory({
      url: `ws://127.0.0.1:${port}/api/v1/runners/connect`,
      token: SECRET,
      runnerId: 'rnr_x',
    })();
    expect(await seen).toBe(`Bearer ${SECRET}`);
    t.close();
    wss.close();
  });
});

describe('the rescue channel of a hosted runner', () => {
  it('polls the rescue address with the join token when its WebSocket is refused, and says why', async () => {
    const polls: { auth?: string; path?: string; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        polls.push({ auth: req.headers.authorization, path: req.url, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ directive: { do: 'wait', afterMs: 60_000 }, holdMs: 50_000 }));
      });
    });
    // A proxy that turns every WebSocket upgrade away.
    server.on('upgrade', (_req, socket) =>
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const dataDir = mkdtempSync(join(tmpdir(), 'krama-runner-'));
    const config = readContainerConfig(
      env({
        KRAMA_CONTROL_URL: `http://127.0.0.1:${port}/api/v1/runners/connect`,
        KRAMA_RUNNER_DATA: dataDir,
        KRAMA_LINK_LOST_EXIT_MS: '4000',
      }),
    );
    // It never connects, so starting gives up after the time above; the polls come before that.
    const started = startContainerRunner(config, { searchPath: '' });
    started.catch(() => undefined);
    try {
      const until = Date.now() + 15_000;
      while (polls.length === 0 && Date.now() < until) await new Promise((x) => setTimeout(x, 20));
      expect(polls[0]).toMatchObject({ auth: `Bearer ${SECRET}`, path: '/api/v1/runners/rescue' });
      const poll = JSON.parse(polls[0]!.body) as { reason: string; attempts: number };
      expect(poll.attempts).toBeGreaterThanOrEqual(3);
      expect(['ws_refused', 'proxy_error', 'unknown']).toContain(poll.reason);
      // The token travels in the header only.
      expect(polls[0]!.body).not.toContain(SECRET);
    } finally {
      await started.catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((x) => server.close(() => x()));
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('makes its poller for the rescue address next to the connect address', () => {
    const o = defaultRescueFactory({
      url: 'wss://krama.example.com/api/v1/runners/connect',
      token: SECRET,
      runnerId: 'rnr_x',
    });
    expect(String(o.home)).toBe('wss://krama.example.com/api/v1/runners/connect');
    expect(typeof o.poll).toBe('function');
  });
});

describe('a hosted runner', () => {
  const running: RunningContainerRunner[] = [];
  // The default data directory is /workspace/.krama, which exists in the image and is not writable elsewhere.
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'krama-runner-'));
  });
  afterEach(async () => {
    for (const r of running.splice(0)) await r.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('dials the control plane as kind hosted, with the descriptors of the wrappers on its PATH, and stops on request', async () => {
    const server = new LinkServer({});
    const sessions: { kind: string; backends: string[]; labels: string[] }[] = [];
    server.on('session', ({ session }) =>
      sessions.push({
        kind: session.identity.kind,
        backends: session.hello.capabilities.backends.filter((b) => b.installed).map((b) => b.id),
        labels: [...session.hello.capabilities.labels],
      }),
    );
    let dialed: Transport | undefined;
    const connect = async () => {
      const pipe = createMemoryPipe();
      server.accept(pipe.b, { orgId: 'org_a', runnerId: 'rnr_h_0123', kind: 'hosted' });
      return (dialed = pipe.a);
    };
    const config = readContainerConfig(
      env({ KRAMA_BACKENDS: 'a2a-claude,a2a-codex', KRAMA_RUNNER_DATA: dataDir }),
    );
    const r = await startContainerRunner(config, { connect, searchPath: '' });
    running.push(r);
    expect(sessions).toEqual([{ kind: 'hosted', backends: [], labels: ['hosted', 'container'] }]);
    expect(dialed?.open).toBe(true);
    await r.stop('test');
    expect(await r.exited).toBe(0);
    server.close();
  });

  it('exits with 1 when the link stays down for good', async () => {
    const pipes: ReturnType<typeof createMemoryPipe>[] = [];
    const server = new LinkServer({});
    let first = true;
    const connect = async () => {
      if (!first) throw new Error('refused');
      first = false;
      const pipe = createMemoryPipe();
      pipes.push(pipe);
      server.accept(pipe.b, { orgId: 'org_a', runnerId: 'rnr_h_0123', kind: 'hosted' });
      return pipe.a;
    };
    const config = readContainerConfig(
      env({ KRAMA_LINK_LOST_EXIT_MS: '1000', KRAMA_RUNNER_DATA: dataDir }),
    );
    const errors: string[] = [];
    const r = await startContainerRunner(config, {
      connect,
      searchPath: '',
      onError: (e) => errors.push(String(e)),
    });
    running.push(r);
    pipes[0]!.disconnect('network');
    expect(await r.exited).toBe(1);
    expect(errors.join('\n')).not.toContain(SECRET);
    server.close();
  });
});

describe('join file (a warm sandbox)', () => {
  it('waits for the file, reads the identity from it, deletes it, and leaves other environments alone', async () => {
    const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { applyJoinFile } = await import('../src/index.js');
    const dir = mkdtempSync(join(tmpdir(), 'krama-join-'));
    const file = join(dir, 'join.json');
    try {
      expect(await applyJoinFile({ A: '1' })).toEqual({ A: '1' });
      let looks = 0;
      const out = await applyJoinFile(
        { KRAMA_JOIN_FILE: file, KRAMA_JOIN_FILE_WAIT_SEC: '5', KRAMA_CONTROL_URL: 'wss://x' },
        {
          pollMs: 1,
          sleep: async () => {
            if (++looks === 2)
              writeFileSync(
                file,
                JSON.stringify({
                  runnerId: 'rnr_h_1',
                  token: SECRET,
                  orgId: 'org_a',
                  runId: 'run_1',
                }),
              );
          },
        },
      );
      expect(looks).toBe(2);
      expect(out).toMatchObject({
        KRAMA_RUNNER_ID: 'rnr_h_1',
        KRAMA_JOIN_TOKEN: SECRET,
        KRAMA_ORG_ID: 'org_a',
        KRAMA_RUN_ID: 'run_1',
        KRAMA_CONTROL_URL: 'wss://x',
      });
      expect(out['KRAMA_JOIN_FILE']).toBeUndefined();
      expect(existsSync(file)).toBe(false);
      // Nobody claims it: it gives up with a message that holds no token.
      await expect(
        applyJoinFile(
          { KRAMA_JOIN_FILE: join(dir, 'never.json'), KRAMA_JOIN_FILE_WAIT_SEC: '0' },
          { pollMs: 1 },
        ),
      ).rejects.toThrow(/nobody claimed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
