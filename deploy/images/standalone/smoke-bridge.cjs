// Calls a second agent the way an orchestrator does: the bridge command the wrappers generate, spoken to over MCP, against
// a small A2A agent on loopback. Run in the image with no network, it fails if the bridge would have to be downloaded.
const { spawn } = require('node:child_process');
const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const versionFile =
  process.argv[2] || '/opt/wrappers/node_modules/@a2a-wrapper/core/dist/sub-agents/version.js';
const version = /SKILLMAP_PACKAGE_VERSION = "([^"]+)"/.exec(readFileSync(versionFile, 'utf8'))[1];

const TASK = 'find the answer';
const REPLY = 'the researcher was here';
let received = '';
let bridge;

const fail = (why) => {
  console.error(why);
  bridge?.kill();
  process.exit(1);
};
setTimeout(() => fail(`no answer through a2a-mcp-skillmap@${version} within 60s`), 60_000);

const agent = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.method === 'GET') {
      return res.end(
        JSON.stringify({
          protocolVersion: '0.3.0',
          name: 'researcher',
          description: 'smoke test agent',
          version: '1.0.0',
          url: `http://127.0.0.1:${agent.address().port}/`,
          preferredTransport: 'JSONRPC',
          capabilities: {},
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [{ id: 'research', name: 'research', description: 'research', tags: [] }],
        }),
      );
    }
    received += body;
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: JSON.parse(body).id,
        result: {
          kind: 'message',
          messageId: 'm1',
          role: 'agent',
          parts: [{ kind: 'text', text: REPLY }],
        },
      }),
    );
  });
});

agent.listen(0, '127.0.0.1', () => {
  const config = join(mkdtempSync(join(tmpdir(), 'bridge-smoke-')), 'bridge.json');
  writeFileSync(
    config,
    JSON.stringify({
      agents: [
        {
          name: 'researcher',
          url: `http://127.0.0.1:${agent.address().port}/.well-known/agent-card.json`,
        },
      ],
      transport: 'stdio',
      responseMode: 'artifact',
      syncBudgetMs: 30000,
    }),
  );
  const win = process.platform === 'win32';
  bridge = spawn('npx', ['-y', `a2a-mcp-skillmap@${version}`, '--config', config], {
    stdio: ['pipe', 'pipe', 'inherit'],
    shell: win,
  });
  bridge.on('exit', (code) => fail(`the bridge exited with ${code}`));
  const send = (m) => bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  let buffer = '';
  bridge.stdout.on('data', (c) => {
    buffer += c;
    for (let nl; (nl = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('{')) continue;
      const m = JSON.parse(line);
      if (m.id === 1) {
        send({ method: 'notifications/initialized' });
        send({ id: 2, method: 'tools/list', params: {} });
      } else if (m.id === 2) {
        const tools = m.result?.tools ?? [];
        const tool = tools.find((t) => /researcher.*research/i.test(t.name));
        if (!tool) fail(`no tool for the researcher: ${JSON.stringify(tools.map((t) => t.name))}`);
        send({
          id: 3,
          method: 'tools/call',
          params: { name: tool.name, arguments: { message: TASK } },
        });
      } else if (m.id === 3) {
        const answer = JSON.stringify(m);
        if (!received.includes(TASK)) fail(`the agent never got the task: ${answer}`);
        if (!answer.includes(REPLY)) fail(`the agent's answer did not come back: ${answer}`);
        console.log(`called researcher through a2a-mcp-skillmap@${version} and got its answer`);
        bridge.removeAllListeners('exit');
        bridge.kill();
        process.exit(0);
      }
    }
  });
  send({
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'smoke', version: '1' },
    },
  });
});
