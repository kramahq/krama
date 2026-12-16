// A wrapper agent for the runner core's tests, started by the agent runtime exactly like a real one:
//   node fake-agent.mjs --config <file> --port <n> ...
// It answers its agent card, shows its config, and on request calls the endpoints its config names, as an agent does.
import { createServer } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const config = JSON.parse(readFileSync(arg('--config'), 'utf8'));
const port = Number(arg('--port'));
// Its "session": what it was told, kept beside its config as a wrapper keeps a conversation, so it is still there for a
// new process that is given the same folder.
const sessionFile = join(dirname(arg('--config')), 'session', 'history.txt');
const host = arg('--hostname') ?? '127.0.0.1';

/** The A2A messages this agent was sent. */
const received = [];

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
    return json(200, {
      name: config.agentCard?.name,
      protocolVersion: '1.0',
      url: `http://${host}:${port}/a2a`,
    });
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
  if (url.pathname === '/debug/peer') {
    // Calls the first sub-agent its config names, as a native delegation does: reads its card, then sends it a message
    // at the address the card gives.
    const peer = config.subAgents.agents[0];
    const card = await call(peer.agentCardUrl, { headers: { accept: 'application/json' } });
    let target;
    try {
      target = JSON.parse(card.body).url;
    } catch {
      return json(200, { card });
    }
    const send = await call(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer agent-held-token' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'message/send',
        params: {
          message: {
            messageId: url.searchParams.get('messageId') ?? 'msg-1',
            role: 'user',
            parts: [{ kind: 'text', text: url.searchParams.get('text') ?? 'hello' }],
          },
        },
      }),
    });
    return json(200, { card, target, send });
  }
  if (url.pathname === '/a2a' && req.method === 'POST') {
    // Answers a message the way a worker does: with what it was asked and who it is.
    let body = '';
    for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    received.push(rpc);
    return json(200, {
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        kind: 'message',
        role: 'agent',
        parts: [
          {
            kind: 'text',
            text: `${config.agentCard?.name} got: ${rpc.params?.message?.parts?.[0]?.text}`,
          },
        ],
      },
    });
  }
  if (url.pathname === '/debug/received') return json(200, { received });
  if (url.pathname === '/debug/remember') {
    const text = url.searchParams.get('text') ?? '';
    mkdirSync(dirname(sessionFile), { recursive: true });
    appendFileSync(sessionFile, `${text}\n`);
    // And something in its workspace, as an agent that works leaves files behind.
    if (config.fake?.cwd) writeFileSync(join(config.fake.cwd, 'remembered.txt'), text);
    return json(200, { ok: true });
  }
  if (url.pathname === '/debug/recall')
    return json(200, {
      history: existsSync(sessionFile)
        ? readFileSync(sessionFile, 'utf8').split('\n').filter(Boolean)
        : [],
      pid: process.pid,
    });
  if (req.method === 'POST' && url.pathname === '/') {
    // A2A: a message is a turn. The agent writes a file in its workspace and answers with a finished task (or a stream).
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const text = rpc.params?.message?.parts?.[0]?.text ?? 'done';
    const ws = process.env.WORKSPACE_DIR ?? config.cwd;
    if (ws) writeFileSync(join(ws, 'turn.txt'), `${text}\n`);
    const task = { kind: 'task', id: 'task-1', contextId: 'ctx-1', status: { state: 'completed' } };
    if (rpc.method === 'message/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ...task, status: { state: 'working' } } })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { kind: 'status-update', taskId: 'task-1', status: { state: 'completed' }, final: true } })}\n\n`,
      );
      return res.end();
    }
    return json(200, { jsonrpc: '2.0', id: rpc.id, result: task });
  }
  return json(404, { error: 'not found' });
});
server.listen(port, host, () => console.log(`fake agent listening on ${host}:${port}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
