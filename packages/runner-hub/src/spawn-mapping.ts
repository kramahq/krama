import type { SpawnSpec } from '@kramahq/engine';
import {
  OVERLAY_ALLOW_ALL,
  SPAWN_ENV_NAME,
  agentStandIn,
  endpointStandIn,
  overlayConfigViolations,
  spawnViolations,
  type AgentFile,
  type LogicalEndpoint,
  type SpawnInput,
  type SpawnParamsInput,
} from '@kramahq/runner-protocol';
import { isAgentAddress } from './a2a.js';
import type { CarriedConfig } from './agent-files.js';

/**
 * Today's `SpawnSpec` (what the engine and the orchestrator ask for) as the runner protocol's spawn: a bundle named by
 * digest, an overlay of data, stand-in references instead of addresses, secret references instead of values, and no
 * credential of the control plane.
 */

/** Put where a credential stood in an agent's environment: the agent sends it to its stand-in, which drops it. */
export const BOUND_BY_RUNNER = 'bound-by-runner';

/** What a runner starts an agent from (see `AgentBundle` in `@kramahq/runner-core`). */
export interface SpawnBundle {
  definition: {
    id: string;
    role: string;
    variant?: string;
    name: string;
    description: string;
    backend: SpawnSpec['definition']['backend'];
  };
  /** The agent's own config. `files` are the ones it names, when it runs on another machine than its source. */
  baseConfig?: { json: Record<string, unknown>; files?: AgentFile[] } | { dir: string };
}

export interface SpawnMappingContext {
  orgId: string;
  runId: string;
  agentInstanceId: string;
  /** The control plane's endpoints as the spec names them (their base URLs), so they become stand-in references. */
  endpoints: Partial<Record<LogicalEndpoint, string | undefined>>;
  leaseTtlMs: number;
  /** Files the run was given, to place in its shared workspace before the agent starts (ADR-0034). */
  inputs?: readonly SpawnInput[];
  /** The config with the instruction and skill files it names, in place of the spec's (see `carryAgentFiles`). */
  carried?: CarriedConfig;
  /** The agent instance a hub address names (hub addresses are lower case; instance ids are not). */
  agentOfHost: (host: string) => string | undefined;
  /**
   * Whether a peer runs on another runner than the one this spawn goes to. Its stand-in then forwards over the link and
   * the control plane relays the call (`relay.agent`). Default: every peer is on the same runner.
   */
  relayed?: (agentInstanceId: string) => boolean;
  /** The overlay keys this organisation lets a spawn set (default `*`). The deny-list applies whatever this says. */
  overlayAllow?: readonly string[];
  /** Nobody started this run at the machine (scheduled, webhook): the runner starts it only for a digest approved beforehand. */
  unattended?: boolean;
  /** Whether the agent is to be started inside the runner's sandbox. Absent: inside. */
  sandbox?: SpawnParamsInput['sandbox'];
}

export interface SpawnMapping {
  params: Omit<SpawnParamsInput, 'bundle'> & { bundle: Omit<SpawnParamsInput['bundle'], 'digest'> };
  /** The bundle's bytes; its digest is the sha256 of exactly these. */
  bundle: Uint8Array;
  /** The credentials the spec carried for the control plane's endpoints. They stay with the hub. */
  credentials: Partial<Record<LogicalEndpoint, string>>;
  secretRefs: string[];
}

export class SpawnMappingError extends Error {
  override name = 'SpawnMappingError';
}

/** JSON with keys in a fixed order, so the same bundle always has the same digest. */
export function canonicalJson(value: unknown): string {
  const visit = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(visit);
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
          .map((k) => [k, visit((v as Record<string, unknown>)[k])]),
      );
    return v;
  };
  return JSON.stringify(visit(value));
}

const BEARER_VAR = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const BEARER = /^Bearer (.+)$/;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const base = (u: string | undefined) => (u ? u.replace(/\/$/, '') : undefined);

export function toSpawnParams(spec: SpawnSpec, ctx: SpawnMappingContext): SpawnMapping {
  const d = spec.definition;
  // Where this server keeps an agent's source (`root`) is not a runner's business, and would be part of the digest.
  const baseConfig: SpawnBundle['baseConfig'] =
    ctx.carried ??
    (spec.baseConfig && 'json' in spec.baseConfig
      ? { json: spec.baseConfig.json }
      : spec.baseConfig);
  const bundle: SpawnBundle = {
    definition: {
      id: d.id,
      role: d.role,
      ...(d.variant ? { variant: d.variant } : {}),
      name: d.name,
      description: d.description,
      backend: d.backend,
    },
    ...(baseConfig ? { baseConfig } : {}),
  };

  const env: Record<string, string> = { ...(spec.env ?? {}) };
  const credentials: Partial<Record<LogicalEndpoint, string>> = {};
  const endpoints = new Set<LogicalEndpoint>();
  const bases = Object.entries(ctx.endpoints)
    .map(([e, u]) => [e as LogicalEndpoint, base(u)] as const)
    .filter((x): x is readonly [LogicalEndpoint, string] => !!x[1]);

  const credential = (endpoint: LogicalEndpoint, token: string) => {
    const had = credentials[endpoint];
    if (had && had !== token)
      throw new SpawnMappingError(
        `The spec gives two different credentials for the ${endpoint} endpoint`,
      );
    credentials[endpoint] = token;
  };
  /** Takes the credential out of an `Authorization` header; returns whether the header can go. */
  const takeAuth = (endpoint: LogicalEndpoint, headers: Record<string, unknown>): void => {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== 'authorization' || typeof headers[key] !== 'string') continue;
      const value = headers[key];
      const byVar = BEARER_VAR.exec(value);
      if (byVar) {
        const token = env[byVar[1]!];
        if (token !== undefined && token !== BOUND_BY_RUNNER) credential(endpoint, token);
        // The agent still sends its header to the stand-in, which drops it; the hub vouches for it instead.
        if (token !== undefined) env[byVar[1]!] = BOUND_BY_RUNNER;
        continue;
      }
      const literal = BEARER.exec(value);
      if (literal) credential(endpoint, literal[1]!);
      delete headers[key];
    }
  };

  const rewrite = (s: string): string => {
    for (const [endpoint, b] of bases)
      if (s === b || s.startsWith(`${b}/`)) {
        endpoints.add(endpoint);
        return `${endpointStandIn(endpoint)}${s.slice(b.length)}`;
      }
    if (isAgentAddress(s)) {
      const url = new URL(s);
      const id = peerOf(url);
      return `${agentStandIn(id)}${url.pathname === '/' ? '' : url.pathname}${url.search}`;
    }
    return s;
  };
  const seen = new Set<string>();
  const peerOf = (url: URL): string => {
    const id = ctx.agentOfHost(url.hostname);
    if (!id)
      throw new SpawnMappingError(
        `${url.origin} is not an agent the hub started; it cannot be a peer`,
      );
    seen.add(id);
    return id;
  };
  const visit = (v: unknown): unknown => {
    if (typeof v === 'string') return rewrite(v);
    if (Array.isArray(v)) return v.map(visit);
    if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x)]));
    return v;
  };

  const config: Record<string, unknown> = structuredClone(spec.overrides ?? {});
  if (spec.mcp)
    config.mcp = { ...structuredClone(spec.mcp), ...(isRecord(config.mcp) ? config.mcp : {}) };

  // MCP servers that are the control plane's own endpoint: the token leaves the spec, the address becomes a stand-in.
  if (isRecord(config.mcp))
    for (const entry of Object.values(config.mcp)) {
      if (!isRecord(entry) || typeof entry.url !== 'string') continue;
      const ep = bases.find(
        ([, b]) => entry.url === b || (entry.url as string).startsWith(`${b}/`),
      );
      if (ep && isRecord(entry.headers)) {
        takeAuth(ep[0], entry.headers);
        if (Object.keys(entry.headers).length === 0) delete entry.headers;
      }
    }
  // The event sink: the same, for its `httpHeaders`.
  if (isRecord(config.events) && typeof config.events.httpUrl === 'string') {
    const ep = bases.find(
      ([, b]) =>
        (config.events as { httpUrl: string }).httpUrl === b ||
        (config.events as { httpUrl: string }).httpUrl.startsWith(`${b}/`),
    );
    if (ep && isRecord(config.events.httpHeaders)) {
      takeAuth(ep[0], config.events.httpHeaders);
      if (Object.keys(config.events.httpHeaders).length === 0) delete config.events.httpHeaders;
    }
  }
  // The agents it may call, by instance id; their names from its sub-agent list where there is one.
  const subAgents =
    isRecord(config.subAgents) && Array.isArray(config.subAgents.agents)
      ? config.subAgents.agents
      : [];
  const peerNames = new Map<string, string>();
  for (const a of subAgents)
    if (
      isRecord(a) &&
      typeof a.name === 'string' &&
      typeof a.agentCardUrl === 'string' &&
      isAgentAddress(a.agentCardUrl)
    ) {
      const id = ctx.agentOfHost(new URL(a.agentCardUrl).hostname);
      if (id) peerNames.set(id, a.name);
    }
  const rewritten = visit(config) as Record<string, unknown>;
  // An artifact an agent is given by reference is fetched through its stand-in, whatever the spec names.
  if (bases.some(([e]) => e === 'artifacts')) endpoints.add('artifacts');
  // The runner fetches the run's attached files through the same endpoint, so a spawn with inputs grants it.
  const inputs = spec.workspace.mode === 'shared' ? [...(ctx.inputs ?? [])] : [];
  if (inputs.length) endpoints.add('artifacts');

  for (const name of Object.keys(env))
    if (!SPAWN_ENV_NAME.test(name))
      throw new SpawnMappingError(
        `The environment variable ${name} cannot be sent to a runner: only KRAMA_* names travel, and a secret is bound by reference in the agent's definition`,
      );

  const secretRefs = Object.entries(d.backend.secrets ?? {});
  const peerIds = [...seen];
  const params: SpawnMapping['params'] = {
    orgId: ctx.orgId as never,
    runId: ctx.runId as never,
    agentInstanceId: ctx.agentInstanceId as never,
    bundle: { kind: 'agent', source: { type: 'local', name: d.id.slice(0, 256) } },
    backend: d.backend.wrapper,
    role: d.role,
    workspace: spec.workspace,
    overlay: {
      ...(spec.systemPrompt ? { systemPrompt: spec.systemPrompt } : {}),
      ...(spec.allowedTools ? { allowedTools: spec.allowedTools } : {}),
      ...(Object.keys(rewritten).length ? { config: rewritten } : {}),
    },
    endpoints: [...endpoints],
    peers: peerIds.map((id) => ({
      name: (peerNames.get(id) ?? id).slice(0, 128),
      agentInstanceId: id as never,
      ...(ctx.relayed?.(id) ? { relay: true } : {}),
    })),
    secrets: secretRefs.map(([name, ref]) => ({ env: name, ref })),
    ...(inputs.length ? { inputs } : {}),
    env,
    unattended: ctx.unattended === true,
    ...(ctx.sandbox ? { sandbox: ctx.sandbox } : {}),
    lease: { ttlMs: ctx.leaseTtlMs },
  };

  const problems = [
    ...overlayConfigViolations(rewritten, ctx.overlayAllow ?? OVERLAY_ALLOW_ALL),
    ...spawnViolations(params),
  ];
  if (problems.length)
    throw new SpawnMappingError(
      `This agent cannot be sent to a runner: ${problems.map((p) => `${p.path}: ${p.message}`).join('; ')}`,
    );
  return {
    params,
    bundle: new TextEncoder().encode(canonicalJson(bundle)),
    credentials,
    secretRefs: secretRefs.map(([, ref]) => ref),
  };
}
