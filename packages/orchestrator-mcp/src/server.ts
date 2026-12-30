import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { OrgId, Run } from '@kramahq/contract';
import type { AgentRef, ResolvedRole, SpawnSpec } from '@kramahq/engine';
import { resolverOf, type OrgAccess, type OrgResolver } from './orgs.js';
import {
  ATTACHMENT_TOOL_NAMES,
  ToolContent,
  type AttachmentSettings,
  type DownloadUrl,
} from './attachments.js';
import { toToolError } from './errors.js';
import { KRAMA_MODE_ONLY_TOOLS, TOOLS, type SharedState, type ToolCtx } from './tools.js';
import { ensureInstance, ensureWorker, stopInstance, type Instance } from './workers.js';
import { TokenRegistry, mcpEntryFor, type Scope } from './tokens.js';

export type OrchestratorMcpOptions = OrgAccess & McpSettings;

interface McpSettings {
  tokens?: TokenRegistry;
  /** How a run's attached files reach agents, and where its workspace is. Default: copied into the workspace, which is unknown, so not copied. */
  attachments?: AttachmentSettings;
  /** Makes a one-use download link for an artifact on this deployment's API. Without it `attachment_url` needs a store that can presign. */
  downloadUrl?: DownloadUrl;
  /** Masks secrets in what an agent sends, before it is acted on or kept. The content of an artifact is left as it is. */
  mask?: <T>(args: T) => T;
  /** Log sink for unexpected failures (never receives tokens). */
  onError?: (e: unknown, tool: string) => void;
}

const MAX_BODY = 1024 * 1024;

/**
 * MCP server (Streamable HTTP) that exposes the orchestration verbs to an orchestrator agent.
 * Each request is authenticated by a scoped token and served by a server instance bound to that run,
 * so the caller can only ever act on its own run, and every call goes through the engine's invariants.
 */
export class OrchestratorMcp {
  readonly tokens: TokenRegistry;
  readonly attachments: AttachmentSettings;
  /** Where agents reach this endpoint, once it listens (add `/mcp`). */
  baseUrl: string | undefined;
  private readonly state: SharedState = {
    inflight: new Map(),
    agents: new Map(),
    contexts: new Map(),
    urls: new Map(),
  };
  private http: Server | undefined;
  private readonly forOrg: OrgResolver;

  /** What an agent sent, with secrets masked; the bytes of a file it stores are the file, and are not touched. */
  private masked(tool: string, args: unknown): unknown {
    const mask = this.o.mask;
    if (!mask || typeof args !== 'object' || args === null) return args;
    if (tool !== 'store_artifact') return mask(args);
    const { text, base64, ...rest } = args as Record<string, unknown>;
    return {
      ...mask(rest),
      ...(text === undefined ? {} : { text }),
      ...(base64 === undefined ? {} : { base64 }),
    };
  }

  constructor(private readonly o: OrchestratorMcpOptions) {
    this.forOrg = resolverOf(o);
    this.tokens = o.tokens ?? new TokenRegistry();
    this.attachments = o.attachments ?? { delivery: 'workspace' };
  }

  /**
   * What a worker agent of a run with attached files needs to reach Krama's file tools: an MCP entry with a token that
   * opens only those tools. Nothing for a run without attachments, or before the endpoint has an address.
   */
  workerAccess(
    run: Run,
    backend: string,
    orgId: OrgId,
  ): { mcp: Record<string, unknown>; env: Record<string, string> } | undefined {
    if (!this.baseUrl || (run.input.attachments ?? []).length === 0) return undefined;
    const token = this.tokens.issue(
      run.id,
      undefined,
      run.orchestrator.delegation ?? 'krama',
      'worker',
      orgId,
    );
    return mcpEntryFor(this.baseUrl, token, undefined, backend);
  }

  /** An MCP server whose tools act as `scope`'s run. Exposed for in-process use and tests. */
  buildServer(scope: Scope): McpServer {
    const server = new McpServer({ name: 'krama-orchestrator', version: '0.0.0' });
    // The run's own organisation, from the token: a call can reach no other.
    const org = this.forOrg(scope.orgId);
    const ctx: ToolCtx = {
      scope,
      engine: org.engine,
      ports: org.ports,
      directory: org.directory,
      state: this.state,
      attachments: this.attachments,
      downloadUrl: this.o.downloadUrl,
      workerAccess: (r, b) => this.workerAccess(r, b, scope.orgId),
    };
    // The SDK types handlers per input shape; our tools are heterogeneous, so register through a loose signature.
    const register = server.registerTool.bind(server) as unknown as (
      name: string,
      cfg: unknown,
      cb: (args: unknown) => Promise<unknown>,
    ) => void;
    for (const t of TOOLS) {
      if (scope.delegation === 'native' && KRAMA_MODE_ONLY_TOOLS.has(t.name)) continue;
      if (scope.role === 'worker' && !ATTACHMENT_TOOL_NAMES.includes(t.name)) continue;
      register(
        t.name,
        { title: t.title, description: t.description, inputSchema: t.input },
        async (sent: unknown) => {
          const args = this.masked(t.name, sent);
          const transcript = org.ports.transcript;
          const actor = {
            type: 'orchestrator' as const,
            id: scope.role === 'worker' ? 'worker' : 'orchestrator',
          };
          const started = Date.now();
          // The call is on record before it runs, and its outcome before the orchestrator hears of it.
          await transcript?.record({
            runId: scope.runId,
            actor,
            kind: 'tool.call',
            source: 'mcp',
            payload: { tool: t.name, args },
          });
          try {
            const result = await (t.run as (c: ToolCtx, a: unknown) => Promise<unknown>)(ctx, args);
            await transcript?.record({
              runId: scope.runId,
              actor,
              kind: 'tool.result',
              source: 'mcp',
              // Image bytes stay out of the record: it keeps what the result says about them.
              payload: {
                tool: t.name,
                ok: true,
                result: result instanceof ToolContent ? result.summary : result,
                durationMs: Date.now() - started,
              },
            });
            if (result instanceof ToolContent)
              return { content: result.content, structuredContent: result.summary };
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(result) }],
              structuredContent: result as Record<string, unknown>,
            };
          } catch (e) {
            const body = toToolError(e);
            if (body.code === 'internal') this.o.onError?.(e, t.name);
            await transcript?.record({
              runId: scope.runId,
              actor,
              kind: 'tool.result',
              source: 'mcp',
              payload: { tool: t.name, ok: false, error: body, durationMs: Date.now() - started },
            });
            return {
              isError: true,
              content: [{ type: 'text' as const, text: JSON.stringify({ error: body }) }],
              structuredContent: { error: body },
            };
          }
        },
      );
    }
    return server;
  }

  /** Starts (or finds) the worker for a role and records it against the run, so `releaseRun` stops it with the run. */
  ensureWorker(orgId: OrgId, run: Run, resolved: ResolvedRole): Promise<AgentRef> {
    const org = this.forOrg(orgId);
    return ensureWorker(
      {
        ports: org.ports,
        directory: org.directory,
        state: this.state,
        workerAccess: (r, b) => this.workerAccess(r, b, orgId),
        attachments: this.attachments,
      },
      run,
      resolved,
    );
  }

  /** Starts (or finds) one agent of the run's graph, shared by every parent that references it. */
  ensureInstance(
    orgId: OrgId,
    run: Run,
    key: string,
    spec: () => Promise<SpawnSpec>,
  ): Promise<Instance> {
    const org = this.forOrg(orgId);
    return ensureInstance(
      { ports: org.ports, directory: org.directory, state: this.state },
      run,
      key,
      spec,
    );
  }

  /** Stops one agent of the run's graph and forgets it, so the next `ensureInstance` starts it afresh (on its old port when free). */
  stopInstance(orgId: OrgId, run: Run, key: string): Promise<void> {
    const org = this.forOrg(orgId);
    return stopInstance(
      { ports: org.ports, directory: org.directory, state: this.state },
      run,
      key,
    );
  }

  /** Ends a run's session state: returns the worker agent ids spawned for it and forgets conversations and in-flight calls. */
  releaseRun(runId: string): string[] {
    const ids: string[] = [];
    for (const [slot, id] of [...this.state.agents]) {
      if (slot.startsWith(`${runId}:`)) {
        ids.push(id);
        this.state.agents.delete(slot);
      }
    }
    for (const slot of [...this.state.contexts.keys()])
      if (slot.startsWith(`${runId}:`)) this.state.contexts.delete(slot);
    for (const slot of [...this.state.urls.keys()])
      if (slot.startsWith(`${runId}:`)) this.state.urls.delete(slot);
    this.tokens.revokeRun(runId);
    return ids;
  }

  /** Starts the HTTP endpoint on loopback. Returns the base URL (add `/mcp`). */
  async listen(port = 0, host = '127.0.0.1'): Promise<string> {
    this.http = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.http!.listen(port, host, resolve));
    const addr = this.http.address() as { port: number };
    this.baseUrl = `http://${host}:${addr.port}`;
    return this.baseUrl;
  }

  async close(): Promise<void> {
    const s = this.http;
    this.http = undefined;
    if (s) {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = (code: number, body: unknown, headers: Record<string, string> = {}) => {
      res
        .writeHead(code, { 'content-type': 'application/json', ...headers })
        .end(JSON.stringify(body));
    };
    try {
      if (req.url?.split('?')[0] !== '/mcp') return json(404, { error: 'not found' });
      // DNS-rebinding guard: only loopback hosts.
      const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host))
        return json(403, { error: 'forbidden host' });
      const auth = String(req.headers.authorization ?? '');
      const scope = this.tokens.verify(
        auth.startsWith('Bearer ') ? auth.slice(7).trim() : undefined,
      );
      if (!scope)
        return json(401, { error: 'invalid or expired token' }, { 'www-authenticate': 'Bearer' });
      if (req.method !== 'POST')
        return json(405, { error: 'method not allowed' }, { allow: 'POST' });

      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BODY) return json(413, { error: 'request too large' });
      }
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return json(400, { error: 'invalid JSON' });
      }

      const server = this.buildServer(scope);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      this.o.onError?.(e, 'http');
      if (!res.headersSent) json(500, { error: 'internal error' });
    }
  }
}
