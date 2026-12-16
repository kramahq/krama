import type { z } from 'zod';

import type { RunnerKind, StreamAbortCode } from './common.js';
import {
  RUNNER_METHOD_NAMES,
  SERVER_METHOD_NAMES,
  standInRefs,
  type LogicalEndpoint,
} from './control.js';
import {
  toRunnerFrame,
  toServerFrame,
  type Direction,
  type RunnerFrame,
  type ToRunnerFrame,
  type ToServerFrame,
} from './frames.js';
import {
  isRunnerOnlyEndpoint,
  type AgentStreamOpen,
  type EndpointStreamOpen,
  type RelayStreamOpen,
} from './http.js';

/**
 * The rules of the protocol that must hold however it grows, as code. `checkFrame` is the one gate: both ends pass
 * every frame through it, on the way out and on the way in, and act only on the frame it returns.
 *
 * 1. No generic execution. Nothing sent to a runner names a program, arguments, a shell or a script.
 * 2. No secret value towards a machine the service does not run. Only a hosted runner is ever sent one.
 * 3. No credential in a spawn. A spawn carries secret references; tokens of the control plane stay there.
 * 4. Every HTTP stream is bound to a run and an agent instance, and names its target by id or by endpoint name. A call
 *    relayed between agents (`relay.agent`) is bound to the calling agent and names the called one by id.
 * 5. A spawn's configuration names addresses only through stand-ins the same spawn declares.
 */

export type InvariantRule =
  | 'schema'
  | 'no_generic_exec'
  | 'no_secret_value_off_hosted'
  | 'no_credential_in_spawn'
  | 'stream_binding'
  | 'no_arbitrary_target'
  | 'stand_in_undeclared'
  /** An overlay key outside the allow-list (see `overlay.ts`); policy, not checked by `checkFrame`. */
  | 'overlay_not_allowed';

export interface Violation {
  rule: InvariantRule;
  /** Where in the frame, as a dotted path. */
  path: string;
  message: string;
}

export interface FrameContext {
  direction: Direction;
  /** The kind of the runner at the other end of the link (or at this end, on the runner). */
  runnerKind: RunnerKind;
}

export type FrameCheck<F extends RunnerFrame = RunnerFrame> =
  { ok: true; frame: F } | { ok: false; violations: Violation[] };

// ---- 1. No generic execution ----------------------------------------------

const normal = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Keys that would let the sender choose what runs. Compared without case, `_` or `-`. */
export const EXEC_KEYS: ReadonlySet<string> = new Set([
  'command',
  'commands',
  'commandline',
  'cmd',
  'cmdline',
  'args',
  'argv',
  'arguments',
  'exec',
  'execute',
  'executable',
  'shell',
  'script',
  'scripts',
  'entrypoint',
  'program',
  'binary',
  'bin',
  'run',
  'eval',
  'preexec',
  'postexec',
  'hooks',
]);

/** In a wrapper configuration these also decide what a child process is or sees. */
export const CONFIG_EXEC_KEYS: ReadonlySet<string> = new Set([
  ...EXEC_KEYS,
  'env',
  'environment',
  'cwd',
  'workingdirectory',
  'stdin',
  'stdio',
]);

const EXEC_METHOD =
  /(^|[._/-])(exec|execute|shell|sh|bash|powershell|cmd|command|eval|script)([._/-]|$)/i;

/** Whether a method name reads like "run this". No such method exists; this names the reason in the refusal. */
export const isExecLikeMethod = (method: string): boolean => EXEC_METHOD.test(method);

/**
 * The places in a JSON value that look like a program to run: a key from `keys`, or a transport of `stdio` (a server
 * started as a child process). Returns dotted paths; empty when there are none.
 */
export function findExecLike(value: unknown, keys: ReadonlySet<string> = EXEC_KEYS): string[] {
  const found: string[] = [];
  const visit = (v: unknown, path: string): void => {
    if (Array.isArray(v)) return v.forEach((item, i) => visit(item, `${path}[${i}]`));
    if (!v || typeof v !== 'object') return;
    for (const [k, child] of Object.entries(v)) {
      const here = path ? `${path}.${k}` : k;
      if (keys.has(normal(k))) found.push(here);
      else if (
        (normal(k) === 'type' || normal(k) === 'transport') &&
        typeof child === 'string' &&
        child.toLowerCase() === 'stdio'
      )
        found.push(here);
      visit(child, here);
    }
  };
  visit(value, '');
  return found;
}

// ---- 2 and 3. Secrets -------------------------------------------------------

/** The one field that carries a secret value (`secret.request` result). */
export const SECRET_VALUE_KEY = 'secretValue' as const;

/** Tokens the control plane issues for its own endpoints (`krm_evt_…`, `krm_mcp_…`). They are not sent to runners. */
export const KRAMA_TOKEN = /\bkrm_[a-z0-9]+_[A-Za-z0-9_-]{16,}/;

function findKey(value: unknown, key: string): string[] {
  const found: string[] = [];
  const visit = (v: unknown, path: string): void => {
    if (Array.isArray(v)) return v.forEach((item, i) => visit(item, `${path}[${i}]`));
    if (!v || typeof v !== 'object') return;
    for (const [k, child] of Object.entries(v)) {
      const here = path ? `${path}.${k}` : k;
      if (k === key) found.push(here);
      visit(child, here);
    }
  };
  visit(value, '');
  return found;
}

function findStrings(value: unknown, test: RegExp): string[] {
  const found: string[] = [];
  const visit = (v: unknown, path: string): void => {
    if (typeof v === 'string') {
      if (test.test(v)) found.push(path);
    } else if (Array.isArray(v)) v.forEach((item, i) => visit(item, `${path}[${i}]`));
    else if (v && typeof v === 'object')
      for (const [k, child] of Object.entries(v)) visit(child, path ? `${path}.${k}` : k);
  };
  visit(value, '');
  return found;
}

/** Whether a runner of this kind may be sent secret values. Only a sandbox the service itself runs. */
export const maySendSecretValues = (kind: RunnerKind): boolean => kind === 'hosted';

// ---- The gate --------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const TARGET_KEYS = ['url', 'uri', 'href', 'host', 'hostname', 'port', 'authority', 'scheme'];

function rawViolations(raw: Record<string, unknown>, ctx: FrameContext): Violation[] {
  const out: Violation[] = [];
  const t = raw.t;
  const method = typeof raw.method === 'string' ? raw.method : undefined;

  if (ctx.direction === 'toRunner') {
    // A body chunk is opaque text for an agent; everything else sent to a runner is read by the runner.
    if (t !== 'http.data') {
      for (const path of findExecLike(raw))
        out.push({
          rule: 'no_generic_exec',
          path,
          message: 'A frame to a runner cannot name a program, arguments, a shell or a script',
        });
    }
    if (t === 'req' && method !== undefined) {
      const known = (SERVER_METHOD_NAMES as string[]).includes(method);
      if (!known && isExecLikeMethod(method))
        out.push({
          rule: 'no_generic_exec',
          path: 'method',
          message: `There is no method that runs a command ("${method}")`,
        });
    }
    if (!maySendSecretValues(ctx.runnerKind)) {
      for (const path of findKey(raw, SECRET_VALUE_KEY))
        out.push({
          rule: 'no_secret_value_off_hosted',
          path,
          message: `A secret value is never sent to a runner of kind "${ctx.runnerKind}"; it resolves the reference itself`,
        });
      if (t === 'res' && method === 'secret.request')
        out.push({
          rule: 'no_secret_value_off_hosted',
          path: 'method',
          message: `secret.request is answered with values only for a hosted runner; answer "${ctx.runnerKind}" with secret_values_forbidden`,
        });
    }
    if (t === 'req' && method === 'agent.spawn') out.push(...spawnViolations(raw.params));
  } else if (t === 'req' && method !== undefined) {
    if (!(RUNNER_METHOD_NAMES as string[]).includes(method) && method.startsWith('secret.'))
      out.push({
        rule: 'schema',
        path: 'method',
        message: 'The only secret message is secret.request',
      });
  }

  if (t === 'http.open') {
    for (const key of TARGET_KEYS)
      for (const path of findKey(raw, key))
        out.push({
          rule: 'no_arbitrary_target',
          path,
          message: 'A stream names an agent instance or an endpoint, never an address',
        });
    const target = isRecord(raw.target) ? raw.target : {};
    const bound =
      ctx.direction === 'toRunner'
        ? target.kind === 'agent' &&
          typeof target.agentInstanceId === 'string' &&
          typeof raw.runId === 'string'
        : (target.kind === 'endpoint' ||
            // Relayed (`relay.agent`): the target is another agent, and the caller is still stated.
            (target.kind === 'agent' && typeof target.agentInstanceId === 'string')) &&
          isRecord(raw.binding) &&
          typeof raw.binding.runId === 'string' &&
          typeof raw.binding.agentInstanceId === 'string';
    if (!bound)
      out.push({
        rule: 'stream_binding',
        path: ctx.direction === 'toRunner' ? 'target' : 'binding',
        message:
          ctx.direction === 'toRunner'
            ? 'A stream to a runner names one agent instance and the run it was started for'
            : 'A stream to the control plane names an endpoint or an agent, and the run and agent instance that is calling',
      });
  }
  return out;
}

/** The rules a spawn must keep beyond its shape. `params` is the raw `agent.spawn` params. */
export function spawnViolations(params: unknown): Violation[] {
  const out: Violation[] = [];
  if (!isRecord(params)) return out;
  const overlay = isRecord(params.overlay) ? params.overlay : {};

  for (const path of findExecLike(overlay.config, CONFIG_EXEC_KEYS))
    out.push({
      rule: 'no_generic_exec',
      path: `params.overlay.config.${path}`,
      message:
        'A spawn cannot add a program, its arguments, environment or working directory to an agent; those come from the bundle',
    });

  for (const path of findStrings(params, KRAMA_TOKEN))
    out.push({
      rule: 'no_credential_in_spawn',
      path: `params.${path}`,
      message:
        'A spawn carries secret references, not credentials; the runner vouches for the calling agent on each stream',
    });

  const refs = standInRefs(params);
  const endpoints = Array.isArray(params.endpoints) ? params.endpoints : [];
  const peers = (Array.isArray(params.peers) ? params.peers : []).map((p) =>
    isRecord(p) ? p.agentInstanceId : undefined,
  );
  for (const bad of refs.malformed)
    out.push({
      rule: 'stand_in_undeclared',
      path: 'params',
      message: `"${bad}" is not a stand-in reference (krama-standin://endpoint/<name> or krama-standin://agent/<id>)`,
    });
  for (const e of refs.endpoints)
    if (!endpoints.includes(e))
      out.push({
        rule: 'stand_in_undeclared',
        path: 'params.endpoints',
        message: `The configuration refers to the "${e}" endpoint, which the spawn does not grant`,
      });
  for (const a of refs.agents)
    if (!peers.includes(a))
      out.push({
        rule: 'stand_in_undeclared',
        path: 'params.peers',
        message: `The configuration refers to agent ${a}, which is not one of the spawn's peers`,
      });
  return out;
}

const dotted = (path: PropertyKey[]): string =>
  path.reduce<string>(
    (acc, p) => (typeof p === 'number' ? `${acc}[${p}]` : acc ? `${acc}.${String(p)}` : String(p)),
    '',
  );

/**
 * Checks one frame against the protocol and its invariants. `raw` is the frame as it came off the wire or is about to
 * go on it. On success the returned frame is the parsed one: unknown fields are gone and defaults are filled in.
 */
export function checkFrame(
  raw: unknown,
  ctx: FrameContext & { direction: 'toRunner' },
): FrameCheck<ToRunnerFrame>;
export function checkFrame(
  raw: unknown,
  ctx: FrameContext & { direction: 'toServer' },
): FrameCheck<ToServerFrame>;
export function checkFrame(raw: unknown, ctx: FrameContext): FrameCheck;
export function checkFrame(raw: unknown, ctx: FrameContext): FrameCheck {
  if (!isRecord(raw))
    return {
      ok: false,
      violations: [{ rule: 'schema', path: '', message: 'A frame is a JSON object' }],
    };
  const violations = rawViolations(raw, ctx);
  const schema: z.ZodType<RunnerFrame> =
    ctx.direction === 'toRunner' ? toRunnerFrame(ctx.runnerKind) : toServerFrame;
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    for (const issue of parsed.error.issues)
      violations.push({ rule: 'schema', path: dotted(issue.path), message: issue.message });
  if (violations.length > 0 || !parsed.success) return { ok: false, violations };
  return { ok: true, frame: parsed.data };
}

// ---- 4. Streams, with what each end knows ----------------------------------

export type StreamDecision =
  { allowed: true } | { allowed: false; code: StreamAbortCode; dispatched: false };

const refuse = (code: StreamAbortCode): StreamDecision => ({
  allowed: false,
  code,
  dispatched: false,
});

/**
 * The runner's check before it forwards an A2A request: the target must be an agent this runner started, for the run
 * the stream names, and it must be running. `started` is the runner's own table of agents.
 */
export function authorizeAgentStream(
  open: Pick<AgentStreamOpen, 'target' | 'runId'>,
  started: ReadonlyMap<string, { runId: string; status: string }>,
): StreamDecision {
  const agent = started.get(open.target.agentInstanceId);
  if (!agent) return refuse('agent_not_found');
  if (agent.runId !== open.runId) return refuse('not_allowed');
  if (agent.status === 'stopped') return refuse('agent_not_running');
  return { allowed: true };
}

/**
 * The control plane's check before it serves a request from a stand-in: the calling agent must be one it asked this
 * runner to start, for that run, and the spawn must have granted the endpoint. `spawned` holds this runner's agents only.
 */
export function authorizeEndpointStream(
  open: Pick<EndpointStreamOpen, 'target' | 'binding'>,
  spawned: ReadonlyMap<string, { runId: string; endpoints: readonly LogicalEndpoint[] }>,
): StreamDecision {
  const agent = spawned.get(open.binding.agentInstanceId);
  if (!agent || agent.runId !== open.binding.runId) return refuse('binding_invalid');
  // A runner-only endpoint is the runner's own business: it needs a binding the control plane recorded, not a grant.
  if (
    !isRunnerOnlyEndpoint(open.target.endpoint) &&
    !agent.endpoints.includes(open.target.endpoint as LogicalEndpoint)
  )
    return refuse('not_allowed');
  return { allowed: true };
}

/** What the control plane has on record of an agent, as the relay check reads it. */
export interface RelayParty {
  runnerId: string;
  orgId: string;
  runId: string;
  /** The agents its spawn named as peers: the only ones it may call. */
  peers: readonly string[];
  /** Stopped on purpose. */
  stopped?: boolean | undefined;
}

/**
 * The control plane's check before it relays a call from one agent to another (`relay.agent`), from its own records
 * only. `from` is the runner and organisation of the connection the stream arrived on; `agents` is every agent the
 * control plane started, whichever runner holds it. The call is relayed when the caller is an agent this runner was
 * asked to start for the run it names, the callee is an agent of the same run and the same organisation, the caller's
 * spawn named the callee as a peer, and neither was stopped. Nothing a runner says is trusted beyond its own
 * connection: a runner cannot name a caller it does not hold, and the callee's runner is read from the record.
 */
export function authorizeRelayStream(
  open: Pick<RelayStreamOpen, 'target' | 'binding'>,
  from: { runnerId: string; orgId: string },
  agents: ReadonlyMap<string, RelayParty>,
): StreamDecision {
  const caller = agents.get(open.binding.agentInstanceId);
  if (
    !caller ||
    caller.stopped ||
    caller.runnerId !== from.runnerId ||
    caller.orgId !== from.orgId ||
    caller.runId !== open.binding.runId
  )
    return refuse('binding_invalid');
  const callee = agents.get(open.target.agentInstanceId);
  // An agent of another run or organisation is answered exactly like one that does not exist: nothing is learnt.
  if (!callee || callee.runId !== caller.runId || callee.orgId !== caller.orgId)
    return refuse('agent_not_found');
  if (!caller.peers.includes(open.target.agentInstanceId)) return refuse('not_allowed');
  if (callee.stopped) return refuse('agent_not_running');
  return { allowed: true };
}

// ---- Logging ---------------------------------------------------------------

/** A copy of a frame that is safe to log: secret values and body bytes are replaced by a note of their size. */
export function redactFrameForLog(frame: unknown): unknown {
  const visit = (v: unknown, key?: string): unknown => {
    if (key === SECRET_VALUE_KEY) return '[secret]';
    if (Array.isArray(v)) return v.map((item) => visit(item));
    if (!isRecord(v)) return v;
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v)) out[k] = visit(child, k);
    if (out.t === 'http.data' && typeof out.data === 'string')
      out.data = `[${out.data.length} characters]`;
    return out;
  };
  return visit(frame);
}
