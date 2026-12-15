import { logicalEndpoint, standInRefs, type LogicalEndpoint } from '@kramahq/runner-protocol';
import { RunnerError } from './errors.js';

/** What a spawn may name through stand-in references: the endpoints it was granted and the agents it may call. */
export interface StandInGrants {
  endpoints: readonly LogicalEndpoint[];
  agents: readonly string[];
}

/** The loopback origin (`http://127.0.0.1:<port>`) that serves each granted reference on this runner. */
export interface StandInAddresses {
  endpoints: Partial<Record<LogicalEndpoint, string>>;
  agents: Readonly<Record<string, string>>;
}

const REF = /krama-standin:\/\/(endpoint|agent)\/([A-Za-z0-9_-]+)/g;

/**
 * Refuses a value that names anything through a stand-in reference (`krama-standin://endpoint/<name>`,
 * `krama-standin://agent/<id>`) the spawn does not grant, or that holds a malformed one.
 */
export function checkStandIns(value: unknown, grants: StandInGrants): void {
  const refs = standInRefs(value);
  if (refs.malformed.length)
    throw new RunnerError(
      'invalid_params',
      `Not a stand-in reference: ${refs.malformed.join(', ')} (use krama-standin://endpoint/<name> or krama-standin://agent/<id>).`,
    );
  for (const e of refs.endpoints) {
    if (!logicalEndpoint.safeParse(e).success)
      throw new RunnerError('invalid_params', `Unknown endpoint in a stand-in reference: "${e}".`);
    if (!grants.endpoints.includes(e as LogicalEndpoint))
      throw new RunnerError('forbidden', `The spawn names the ${e} endpoint without granting it.`);
  }
  for (const a of refs.agents)
    if (!grants.agents.includes(a))
      throw new RunnerError('forbidden', `The spawn names agent ${a}, which it may not call.`);
}

/**
 * A copy of `value` with every stand-in reference replaced by the loopback origin that serves it, so
 * `krama-standin://endpoint/mcp/mcp` becomes `http://127.0.0.1:<port>/mcp`. Check the value with `checkStandIns` first;
 * a reference without an address here is refused.
 */
export function resolveStandIns<T>(value: T, addresses: StandInAddresses): T {
  const replace = (s: string): string =>
    s.replace(REF, (_m, kind: 'endpoint' | 'agent', name: string) => {
      const origin =
        kind === 'endpoint' ? addresses.endpoints[name as LogicalEndpoint] : addresses.agents[name];
      if (!origin)
        throw new RunnerError(
          kind === 'agent' ? 'not_found' : 'invalid_params',
          kind === 'agent'
            ? `Agent ${name} is not running on this runner for this run.`
            : `No stand-in serves the ${name} endpoint.`,
        );
      return origin.replace(/\/$/, '');
    });
  const visit = (v: unknown): unknown => {
    if (typeof v === 'string') return replace(v);
    if (Array.isArray(v)) return v.map(visit);
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, child]) => [k, visit(child)]));
    return v;
  };
  return visit(value) as T;
}
