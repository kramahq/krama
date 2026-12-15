import { LinkServer, RunnerLink, type SessionInfo } from '@kramahq/runner-link';
import type { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { webSocketConnector, webSocketTransport } from '../src/index.js';
import { until, wsServer, type TestServer } from './helpers.js';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

/** The runner link over real sockets: a drop is a close the link answers by reconnecting and resuming. */
describe('the runner link over a WebSocket', () => {
  it('reconnects after the socket is cut and resumes the same session', async () => {
    const link = new LinkServer({ handshakeTimeoutMs: 2000 });
    const sockets: WebSocket[] = [];
    const s: TestServer = await wsServer({
      onSocket: (ws) => {
        sockets.push(ws);
        link.accept(webSocketTransport(ws), {
          orgId: 'org_local',
          runnerId: 'rnr_ws',
          kind: 'client',
        });
      },
    });
    cleanup.push(() => s.close());
    const runner = new RunnerLink({
      connect: webSocketConnector({ url: s.url, env: {} }),
      runner: { id: 'rnr_ws', kind: 'client', version: '1.0.0' },
      capabilities: {
        os: { platform: 'linux', arch: 'x64' },
        backends: [],
        labels: [],
        capacity: { maxAgents: 1, runningAgents: 0 },
      },
      backoff: { initialMs: 5, maxMs: 20 },
    });
    cleanup.push(() => runner.close());
    const sessions: SessionInfo[] = [];
    runner.on('session', (i) => sessions.push(i));
    const first = await runner.start();
    expect(first.status).toBe('new');

    sockets[0]!.terminate();
    await until(() => sessions.length === 2, 5000);
    expect(sessions[1]!.status).toBe('resumed');
    expect(sessions[1]!.id).toBe(first.id);
    expect(runner.state).toBe('connected');
    expect(s.sockets).toHaveLength(2);
  });
});
