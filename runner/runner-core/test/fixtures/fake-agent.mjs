// A wrapper agent for the runner core's tests, started by the agent runtime exactly like a real one:
//   node fake-agent.mjs --config <file> --port <n> ...
// It answers its agent card, shows its config, and on request calls the endpoints its config names, as an agent does.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const config = JSON.parse(readFileSync(arg('--config'), 'utf8'));
const port = Number(arg('--port'));
const host = arg('--hostname') ?? '127.0.0.1';

const call = async (url, init) => {
  try {
    const res = await fetch(url, init);
    const headers = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    return { status: res.status, headers, body: await res.text() };
  } catch (e) {
    return { status: 0, error: String(e) };
  }
};

const server = createServer(async (req, res) => {
  const json = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname === '/.well-known/agent-card.json')
    return json(200, { name: config.agentCard?.name, protocolVersion: '1.0' });
  if (url.pathname === '/debug') return json(200, { config, env: process.env });
  if (url.pathname === '/debug/emit') {
    // Reports one activity event to the event sink its config names.
    return json(
      200,
      await call(config.events.httpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(config.events.httpHeaders ?? {}) },
        body: JSON.stringify({
          eventType: 'tool_call',
          data: { n: Number(url.searchParams.get('n')) },
        }),
      }),
    );
  }
  if (url.pathname === '/debug/mcp') {
    // Calls a tool on the MCP server its config names, with a token it should not need.
    return json(
      200,
      await call(config.mcp.krama.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer agent-held-token',
          cookie: 'a=b',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'ping' },
        }),
      }),
    );
  }
  return json(404, { error: 'not found' });
});
server.listen(port, host, () => console.log(`fake agent listening on ${host}:${port}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
