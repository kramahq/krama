// A runner in its own process for `quiet-stream.e2e.test.ts`: the real link over a real WebSocket, with the production
// timers (the link's heartbeat from the control plane's welcome, the WebSocket keep-alive defaults of
// `@kramahq/runner-ws`), and the runner's real loopback client to its agent (`forwardAgentStream`). It "starts" one
// agent, which is already listening at the address it is given.
//
//   node quiet-runner.mjs <ws url> <agent url> <runner id>
import { forwardAgentStream } from '@kramahq/runner-core';
import { RunnerLink } from '@kramahq/runner-link';
import { webSocketConnector } from '@kramahq/runner-ws';

const [url, agentUrl, runnerId] = process.argv.slice(2);
const started = new Map();

const link = new RunnerLink({
  connect: webSocketConnector({ url, env: {} }),
  runner: { id: runnerId, kind: 'client', version: '1.0.0' },
  capabilities: {
    os: { platform: 'linux', arch: 'x64' },
    backends: [],
    labels: [],
    capacity: { maxAgents: 4, runningAgents: 0 },
  },
  backoff: { initialMs: 100, maxMs: 1000 },
  handlers: {
    request: (req) => {
      if (req.method === 'agent.spawn') {
        started.set(req.params.agentInstanceId, req.params.runId);
        return {
          agent: {
            agentInstanceId: req.params.agentInstanceId,
            runId: req.params.runId,
            digest: req.params.bundle.digest,
            backend: req.params.backend,
            role: req.params.role,
            status: 'idle',
            startedAt: new Date().toISOString(),
          },
        };
      }
      if (req.method === 'agent.list') return { agents: [] };
      if (req.method === 'agent.stop') return { stopped: true };
      throw new Error(`not served here: ${req.method}`);
    },
    stream: (s) => {
      if (started.get(s.open.target.agentInstanceId) !== s.open.runId)
        return s.abort('not_allowed', { dispatched: false });
      void forwardAgentStream(s, agentUrl);
    },
  },
});
link.on('session', (s) => console.log(`session ${s.status} ${s.id}`));
link.on('disconnected', (d) => console.log(`disconnected ${d.code ?? ''} ${d.message ?? ''}`));
process.on('SIGTERM', () => {
  link.close();
  process.exit(0);
});
await link.start();
