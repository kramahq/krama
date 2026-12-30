import { DomainError } from './errors.js';

/**
 * The hosts an operator lets external agents be at (`externalHosts`): `host`, `host:port` or `*.domain` (any name under
 * it, not the domain itself). A port that is not named means any port. No list: a person's consent when the pack is
 * installed decides, as on a computer of one's own. With a list, only what is on it, and this machine itself.
 */
export type ExternalHosts = readonly string[] | undefined;

/** One entry of the list, for the policy's schema. */
export const EXTERNAL_HOST =
  /^(?:(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

const isLoopbackName = (host: string): boolean =>
  host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);

/** Whether an address may be called, given the operator's list. An address that cannot be read may not. */
export function externalHostAllowed(url: string, hosts: ExternalHosts): boolean {
  if (hosts === undefined) return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  // A name may be written with a final dot, which means the same host.
  const name = u.hostname.toLowerCase().replace(/\.$/, '');
  if (isLoopbackName(name)) return true;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return hosts.some((entry) => {
    // An IPv6 address is in brackets, so what follows the last colon outside them is the port.
    const [, host = '', wanted] = /^(\[.*\]|[^:]*)(?::(\d+))?$/.exec(entry.toLowerCase()) ?? [];
    if (wanted && wanted !== port) return false;
    return host.startsWith('*.') ? name.endsWith(host.slice(1)) : name === host;
  });
}

/** Where an external agent of a pack is: its card, and the endpoint its calls go to when the pack names one. */
export const externalAddresses = (a: {
  agentCardUrl: string;
  endpointUrlOverride?: string | undefined;
}): string[] => [a.agentCardUrl, ...(a.endpointUrlOverride ? [a.endpointUrlOverride] : [])];

/** What to say about an external agent that is not on the operator's list, or nothing when all of it is. */
export function externalHostProblem(
  a: { name: string; agentCardUrl: string; endpointUrlOverride?: string | undefined },
  hosts: ExternalHosts,
): string | undefined {
  const bad = externalAddresses(a).find((u) => !externalHostAllowed(u, hosts));
  if (bad === undefined) return undefined;
  let where = bad;
  try {
    where = new URL(bad).host;
  } catch {
    /* said as it is written */
  }
  return `The external agent ${a.name} is at ${where}, which is not on this server's list of allowed hosts. Whoever runs the server can add it (externalHosts in the policy file, or KRAMA_EXTERNAL_HOSTS).`;
}

/** Refuses an external agent that is not on the operator's list. */
export function requireExternalHost(
  a: { name: string; agentCardUrl: string; endpointUrlOverride?: string | undefined },
  hosts: ExternalHosts,
): void {
  const problem = externalHostProblem(a, hosts);
  if (problem) throw new DomainError('external_host_not_allowed', problem);
}
