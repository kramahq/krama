import { createHash } from 'node:crypto';
import {
  CHANGES_OBJECT_PATH,
  MAX_CHANGE_BODY_BYTES,
  primitives,
  type LogicalEndpoint,
} from '@kramahq/runner-protocol';
import type { HubEndpointHandler } from './hub.js';

/**
 * Serves an endpoint by handing the call to the control plane's own HTTP handler at `baseUrl` (the orchestrator's MCP
 * endpoint, the event sink), on this machine. The caller's identity is the binding the hub checked; the handler learns it
 * the way it always has, from the credential the hub kept for that binding, which is added here and never crossed the
 * link. A binding without a credential is sent without one, and the handler refuses it as it would any caller.
 */
export function forwardToHttp(
  baseUrl: () => string | undefined,
  o: { fetch?: typeof fetch } = {},
): HubEndpointHandler {
  const doFetch = o.fetch ?? fetch;
  return async (req) => {
    const base = baseUrl();
    if (!base)
      return {
        status: 503,
        headers: [['content-type', 'application/json']],
        body: once('{"error":"not ready"}'),
      };
    const headers = new Headers();
    for (const [k, v] of req.headers) headers.append(k, v);
    const credential = req.binding.credentials[req.endpoint as LogicalEndpoint];
    if (credential) headers.set('authorization', `Bearer ${credential}`);
    const res = await doFetch(`${base.replace(/\/$/, '')}${req.path}`, {
      method: req.method,
      headers,
      ...(req.body.length ? { body: req.body } : {}),
      redirect: 'manual',
      signal: req.signal,
    });
    const out: [string, string][] = [];
    res.headers.forEach((v, k) => out.push([k, v]));
    return {
      status: res.status,
      headers: out,
      body: res.body as unknown as AsyncIterable<Uint8Array> | null,
    };
  };
}

async function* once(text: string): AsyncIterable<Uint8Array> {
  yield new TextEncoder().encode(text);
}

/** The content of one artifact, read in ranges, as a store gives it. */
export interface RunArtifact {
  size: number;
  /** The inclusive byte range `start..end`; `undefined` when the content is missing. */
  read(range: { start: number; end: number }): Promise<Uint8Array | undefined>;
}

const CONTENT_PATH = new RegExp(
  `^${primitives.API_BASE_PATH}/artifacts/([A-Za-z0-9_-]{1,128})/content$`,
);
const CHUNK = 1024 * 1024;

const notFound = () => ({
  status: 404,
  headers: [['content-type', 'application/json']] as [string, string][],
  body: once('{"error":"not found"}'),
});

/**
 * The `artifacts` endpoint of a control plane that has agents on other machines. A request with a ticket is a link an
 * agent was handed: it goes to `ticketed` (the HTTP API, which checks the ticket). A request with none is a runner
 * placing a run's attached files in a workspace (`inputs` of a spawn): the binding the hub checked says which run is
 * asking, and `open` finds the artifact only if that run was given it. The content is streamed in pieces.
 */
export function serveRunArtifacts(o: {
  open: (runId: string, artifactId: string) => Promise<RunArtifact | undefined>;
  ticketed: HubEndpointHandler;
}): HubEndpointHandler {
  return async (req) => {
    const url = new URL(req.path, 'http://control-plane.invalid');
    if (url.searchParams.has('ticket')) return o.ticketed(req);
    const match = CONTENT_PATH.exec(url.pathname);
    if (!match || url.search || req.method !== 'GET') return notFound();
    const artifact = await o.open(req.binding.runId, match[1]!);
    if (!artifact) return notFound();
    return {
      status: 200,
      headers: [
        ['content-type', 'application/octet-stream'],
        ['cache-control', 'no-store'],
      ],
      body: pieces(artifact, req.signal),
    };
  };
}

async function* pieces(a: RunArtifact, signal: AbortSignal): AsyncIterable<Uint8Array> {
  for (let at = 0; at < a.size && !signal.aborted; at += CHUNK) {
    const piece = await a.read({ start: at, end: Math.min(a.size, at + CHUNK) - 1 });
    if (!piece) throw new Error('The content of an artifact is missing');
    yield piece;
  }
}

const answer = (status: number, body: unknown) => ({
  status,
  headers: [['content-type', 'application/json']] as [string, string][],
  body: once(JSON.stringify(body)),
});

/**
 * The `changes` endpoint (feature `workspace.changes`): a runner uploads one body of a turn's workspace changes, addressed
 * by the sha256 of its bytes. The path names the hash and the hub checks it against what arrived, so a body is stored under
 * its own hash or not at all; the same body twice is stored once (`200`, the first time `201`). `store` keeps it for the
 * organisation and run the binding names (the hub has already checked the binding against its own record).
 */
export function serveChangeBodies(o: {
  store: (body: {
    orgId: string;
    runId: string;
    agentInstanceId: string;
    sha256: string;
    bytes: Uint8Array;
    mediaType: string;
  }) => Promise<'created' | 'exists'>;
  /** Largest body taken. Default `MAX_CHANGE_BODY_BYTES` (8 MiB). */
  maxBytes?: number;
}): HubEndpointHandler {
  return async (req) => {
    const match = CHANGES_OBJECT_PATH.exec(req.path);
    if (!match || req.method !== 'POST') return answer(404, { error: 'not found' });
    const max = o.maxBytes ?? MAX_CHANGE_BODY_BYTES;
    if (req.body.length > max) return answer(413, { error: 'the body is too large' });
    const sha256 = match[1]!;
    if (createHash('sha256').update(req.body).digest('hex') !== sha256)
      return answer(400, { error: 'the body does not match its hash' });
    const mediaType =
      req.headers.find(([k]) => k === 'content-type')?.[1]?.slice(0, 255) ??
      'application/octet-stream';
    const result = await o.store({
      orgId: req.binding.orgId,
      runId: req.binding.runId,
      agentInstanceId: req.binding.agentInstanceId,
      sha256,
      bytes: req.body,
      mediaType,
    });
    return answer(result === 'created' ? 201 : 200, { sha256, size: req.body.length });
  };
}
