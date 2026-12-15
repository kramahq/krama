import { LinkServer, createMemoryPipe, type Transport } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RunnerConfigError,
  TransportUnavailableError,
  defaultConnectorFactory,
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

describe('the connector is injected', () => {
  it('says what is missing when the build has no WebSocket connector yet', async () => {
    const connect = defaultConnectorFactory({ url: 'wss://x', token: 't', runnerId: 'rnr_x' });
    const link = (await import('@kramahq/runner-link')) as Record<string, unknown>;
    if (typeof link['webSocketConnector'] === 'function') return; // M13.3a has landed
    await expect(connect()).rejects.toThrow(TransportUnavailableError);
  });
});

describe('a hosted runner', () => {
  const running: RunningContainerRunner[] = [];
  afterEach(async () => {
    for (const r of running.splice(0)) await r.stop();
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
    const config = readContainerConfig(env({ KRAMA_BACKENDS: 'a2a-claude,a2a-codex' }));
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
    const config = readContainerConfig(env({ KRAMA_LINK_LOST_EXIT_MS: '1000' }));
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
