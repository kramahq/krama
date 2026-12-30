import { readFileSync } from 'node:fs';
import { delegationMode, quotaOverrides, type DelegationMode } from '@kramahq/contract';
import { EXTERNAL_HOST, type HibernationPolicy, type Policy } from '@kramahq/engine';
import type { ProxyConfig } from '@kramahq/gateway';
import { z } from 'zod';
import { PrivateNetwork, PrivateNetworkError } from '../identity/egress.js';
import {
  externalAgentsSettings,
  type ExternalAgentsSettings,
} from '../agents/external-settings.js';
import {
  DEFAULT_OFFICIAL_SOURCE,
  officialSourceProblem,
  type OfficialSource,
} from '../official-source.js';

const backendId = z.string().regex(/^[a-z][a-z0-9-]*$/);

/**
 * How Krama's own calls to the integrations an organisation names (identity providers, a secret manager) leave the
 * server (docs/integrations-egress.md): an outbound proxy, and the private hosts or networks each may reach. Both are the
 * operator's, off by default, and neither ever applies to agents.
 */
const integrationsSettings = z
  .object({
    /** `none` (default): straight out. `env`: `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`. Or the proxy itself. */
    proxy: z
      .union([
        z.enum(['none', 'env']),
        z
          .object({
            url: z.string().regex(/^https?:\/\//, 'starts with http:// or https://'),
            noProxy: z.string().optional(),
          })
          .strict(),
      ])
      .optional(),
    /** Per integration: host names, `*.domain` wildcards, addresses or networks it may reach although private. */
    privateNetwork: z
      .object({
        identity: z.array(z.string().min(1)).optional(),
        secrets: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
type IntegrationsSettings = z.infer<typeof integrationsSettings>;

/**
 * Hibernating runs that wait (ADR-0035), as an operator writes it: minutes and mebibytes. `nonResumable` says what
 * happens to a run with an agent whose backend cannot continue a conversation in a new process: `keep` its sandbox (the
 * default), or hibernate it anyway and `restart` that agent, which is then told so.
 */
const hibernationSettings = z
  .object({
    enabled: z.boolean().optional(),
    /** How long a run waits for a person before it is hibernated. Default 30. */
    afterMinutes: z.number().min(1).optional(),
    nonResumable: z.enum(['keep', 'restart']).optional(),
    /** A run whose snapshot would be larger keeps its sandbox. Default 2048. */
    maxSnapshotMb: z.number().positive().optional(),
  })
  .strict();
type HibernationSettings = z.infer<typeof hibernationSettings>;

const toHibernation = (h: HibernationSettings): Partial<HibernationPolicy> => ({
  ...(h.enabled !== undefined ? { enabled: h.enabled } : {}),
  ...(h.afterMinutes !== undefined ? { afterMs: Math.round(h.afterMinutes * 60_000) } : {}),
  ...(h.nonResumable ? { nonResumable: h.nonResumable } : {}),
  ...(h.maxSnapshotMb !== undefined
    ? { maxSnapshotBytes: Math.round(h.maxSnapshotMb * 1024 * 1024) }
    : {}),
});

/** The platform policy file (`policy.json`): what the operator allows, whatever a pack or a run asks for. */
export const policyFile = z
  .object({
    /** Used only when the pack names no orchestrator. */
    defaultOrchestrator: z
      .object({ definitionId: z.string(), backend: backendId, model: z.string().optional() })
      .optional(),
    /** Empty or absent = every installed backend. */
    allowedBackends: z.array(backendId).optional(),
    delegation: z
      .object({
        mode: delegationMode.optional(),
        /** Route worker calls through Krama's A2A proxy (M4.7). */
        proxy: z.enum(['on', 'off']).optional(),
      })
      .strict()
      .optional(),
    /**
     * Hosts external agents may be at: `host`, `host:port` or `*.domain`. Absent: any host a person allowed when they
     * installed the pack. An empty list: none beyond this machine.
     */
    externalHosts: z
      .array(
        z
          .string()
          .regex(
            EXTERNAL_HOST,
            'Write a host, host:port or *.domain, with no https:// and no path',
          ),
      )
      .optional(),
    defaultMaxLoops: z.number().int().min(0).optional(),
    defaultBudgetUsd: z.number().positive().optional(),
    raiseFactor: z.number().gt(1).optional(),
    /**
     * The limits every organisation has unless it has its own (ADR-0036); the built-in organisation of a local install is
     * unlimited whatever this says. Absent: no limits.
     */
    quotas: quotaOverrides.strict().optional(),
    /**
     * Hibernating runs that wait, for every organisation, and under `orgs` what single organisations (by id) set
     * differently. It only ever acts on runs that hold a hosted sandbox.
     */
    hibernation: hibernationSettings
      .extend({
        orgs: z.record(z.string().regex(/^org_[A-Za-z0-9]+$/), hibernationSettings).optional(),
      })
      .strict()
      .optional(),
    /** People (their id or email) who may set organisations' limits. The local token always may. */
    platformAdmins: z.array(z.string().min(1)).optional(),
    /**
     * The official source (docs/official-source-design.md): the repository the reviewed agents and the built-in packs
     * come from, and the full commit it is pinned to. Either may be given; what is not given is the release's. `false`:
     * no official packs, and nothing is fetched for them.
     */
    officialSource: z
      .union([
        z.literal(false),
        z.object({ url: z.string().min(1).optional(), sha: z.string().min(1).optional() }).strict(),
      ])
      .optional(),
    integrations: integrationsSettings.optional(),
    /**
     * Agents Krama did not start (docs/external-agents.md): per origin how it authenticates and which TLS material it
     * presents or trusts, the outbound proxy and which signed cards are trusted. Credentials are secret names only.
     */
    externalAgents: externalAgentsSettings.optional(),
  })
  .strict();
export type PolicyFile = z.infer<typeof policyFile>;

/** What the server enforces: the engine's policy plus the parts only the server needs. */
export interface ServerPolicy {
  engine: Policy;
  delegation: { mode: DelegationMode; proxy: 'on' | 'off' };
  /** The hosts external agents may be at. Absent: the operator set no list. */
  externalHosts?: readonly string[];
  /** Who may set organisations' limits, besides the local token: ids or email addresses. */
  platformAdmins: readonly string[];
  /** Where the reviewed agents and the built-in packs come from. Absent: turned off (`off`). */
  officialSource?: OfficialSource;
  /** How calls to identity providers and secret managers leave the server. */
  integrations: IntegrationsPolicy;
  /** How agents Krama did not start are reached: the settings as written, secret names unresolved. */
  externalAgents?: ExternalAgentsSettings;
}

/** The integrations' egress, resolved: the proxy (default `none`) and each one's private-network allow-list. */
export interface IntegrationsPolicy {
  proxy: ProxyConfig;
  privateNetwork: { identity: PrivateNetwork; secrets: PrivateNetwork };
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

/** Reads and validates a policy file. A missing path means "no file"; a bad file is an error, never ignored. */
export function readPolicyFile(path: string): PolicyFile {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    throw new PolicyError(`Cannot read the policy file ${path}: ${(e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new PolicyError(`The policy file ${path} is not valid JSON: ${(e as Error).message}`);
  }
  const r = policyFile.safeParse(json);
  if (!r.success)
    throw new PolicyError(
      `The policy file ${path} is not valid: ` +
        r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
    );
  return r.data;
}

const csv = (v: string | undefined): string[] | undefined =>
  v === undefined
    ? undefined
    : v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

/** The environment variables that set a default limit. */
const QUOTA_ENV = [
  ['KRAMA_QUOTA_CONCURRENT_RUNS', 'concurrentRuns'],
  ['KRAMA_QUOTA_RUNS_PER_DAY', 'runsPerDay'],
  ['KRAMA_QUOTA_SANDBOX_MINUTES_PER_MONTH', 'sandboxMinutesPerMonth'],
  ['KRAMA_QUOTA_STORAGE_BYTES', 'storageBytes'],
  ['KRAMA_QUOTA_RUNNERS', 'runners'],
] as const;

/** Policy overrides from the environment (`KRAMA_*`). Invalid values are errors. */
export function policyFromEnv(env: NodeJS.ProcessEnv): PolicyFile {
  const out: Record<string, unknown> = {};
  const allowed = csv(env['KRAMA_ALLOWED_BACKENDS']);
  if (allowed) out['allowedBackends'] = allowed;
  const hosts = csv(env['KRAMA_EXTERNAL_HOSTS']);
  if (hosts) out['externalHosts'] = hosts;
  const delegation: Record<string, unknown> = {};
  if (env['KRAMA_DELEGATION_MODE']) delegation['mode'] = env['KRAMA_DELEGATION_MODE'];
  if (env['KRAMA_DELEGATION_PROXY']) delegation['proxy'] = env['KRAMA_DELEGATION_PROXY'];
  if (Object.keys(delegation).length) out['delegation'] = delegation;
  if (env['KRAMA_DEFAULT_BUDGET_USD'])
    out['defaultBudgetUsd'] = Number(env['KRAMA_DEFAULT_BUDGET_USD']);
  if (env['KRAMA_DEFAULT_MAX_LOOPS'])
    out['defaultMaxLoops'] = Number(env['KRAMA_DEFAULT_MAX_LOOPS']);
  const admins = csv(env['KRAMA_PLATFORM_ADMINS']);
  if (admins) out['platformAdmins'] = admins;
  const officialUrl = env['KRAMA_OFFICIAL_SOURCE']?.trim();
  const officialSha = env['KRAMA_OFFICIAL_SOURCE_SHA']?.trim();
  if (officialUrl && /^(off|false|0|none)$/i.test(officialUrl)) out['officialSource'] = false;
  else if (officialUrl || officialSha)
    out['officialSource'] = {
      ...(officialUrl ? { url: officialUrl } : {}),
      ...(officialSha ? { sha: officialSha } : {}),
    };
  const integrations: Record<string, unknown> = {};
  const proxy = env['KRAMA_INTEGRATIONS_PROXY']?.trim();
  if (proxy)
    integrations['proxy'] =
      proxy === 'none' || proxy === 'env'
        ? proxy
        : {
            url: proxy,
            ...(env['KRAMA_INTEGRATIONS_NO_PROXY'] !== undefined
              ? { noProxy: env['KRAMA_INTEGRATIONS_NO_PROXY'].trim() }
              : {}),
          };
  const privateNetwork: Record<string, string[]> = {};
  const identityHosts = csv(env['KRAMA_IDENTITY_PRIVATE_HOSTS']);
  if (identityHosts) privateNetwork['identity'] = identityHosts;
  const secretHosts = csv(env['KRAMA_SECRETS_PRIVATE_HOSTS']);
  if (secretHosts) privateNetwork['secrets'] = secretHosts;
  if (Object.keys(privateNetwork).length) integrations['privateNetwork'] = privateNetwork;
  if (Object.keys(integrations).length) out['integrations'] = integrations;
  const quotas: Record<string, number> = {};
  for (const [name, key] of QUOTA_ENV) {
    const v = env[name]?.trim();
    if (v) quotas[key] = Number(v);
  }
  if (Object.keys(quotas).length) out['quotas'] = quotas;
  const r = policyFile.safeParse(out);
  if (!r.success)
    throw new PolicyError(
      'Invalid policy in the environment: ' +
        r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  return r.data;
}

/**
 * Layers policy sources, later ones winning per key: built-in defaults, the policy file, the environment, the
 * command line. A list replaces the earlier list; it is not merged.
 */
export function resolvePolicy(...layers: (PolicyFile | undefined)[]): ServerPolicy {
  const m: PolicyFile = {};
  const delegation: NonNullable<PolicyFile['delegation']> = {};
  // Field by field, like the delegation: a layer that names only the commit keeps the address an earlier layer named.
  let official: { url: string; sha: string } | false = { ...DEFAULT_OFFICIAL_SOURCE };
  // Field by field too: the proxy from one layer, an integration's allow-list (replaced whole) from another.
  const integrations: IntegrationsSettings & {
    privateNetwork: NonNullable<IntegrationsSettings['privateNetwork']>;
  } = { privateNetwork: {} };
  for (const l of layers) {
    if (!l) continue;
    const { delegation: d, officialSource: os, integrations: i, ...rest } = l;
    if (i?.proxy) integrations.proxy = i.proxy;
    if (i?.privateNetwork?.identity)
      integrations.privateNetwork.identity = i.privateNetwork.identity;
    if (i?.privateNetwork?.secrets) integrations.privateNetwork.secrets = i.privateNetwork.secrets;
    if (os === false) official = false;
    else if (os)
      official = {
        url: os.url?.trim() ?? (official || DEFAULT_OFFICIAL_SOURCE).url,
        sha: os.sha?.trim().toLowerCase() ?? (official || DEFAULT_OFFICIAL_SOURCE).sha,
      };
    for (const [k, v] of Object.entries(rest))
      if (v !== undefined)
        // Limits are set quota by quota, so a layer that sets one leaves the others as an earlier layer had them.
        (m as Record<string, unknown>)[k] = k === 'quotas' ? { ...m.quotas, ...(v as object) } : v;
    if (d?.mode) delegation.mode = d.mode;
    if (d?.proxy) delegation.proxy = d.proxy;
  }
  const engine: Policy = {
    ...(m.allowedBackends?.length ? { allowedBackends: m.allowedBackends } : {}),
    ...(m.defaultOrchestrator ? { defaultOrchestrator: m.defaultOrchestrator } : {}),
    ...(m.defaultMaxLoops !== undefined ? { defaultMaxLoops: m.defaultMaxLoops } : {}),
    ...(m.defaultBudgetUsd !== undefined ? { defaultBudgetUsd: m.defaultBudgetUsd } : {}),
    ...(m.raiseFactor !== undefined ? { raiseFactor: m.raiseFactor } : {}),
    ...(m.quotas && Object.keys(m.quotas).length ? { quotas: { defaults: m.quotas } } : {}),
    ...(m.hibernation
      ? {
          hibernation: {
            ...toHibernation(m.hibernation),
            ...(m.hibernation.orgs
              ? {
                  orgs: Object.fromEntries(
                    Object.entries(m.hibernation.orgs).map(([id, h]) => [id, toHibernation(h)]),
                  ),
                }
              : {}),
          },
        }
      : {}),
    defaultDelegation: delegation.mode ?? 'native',
  };
  if (official) {
    const problem = officialSourceProblem(official);
    if (problem) throw new PolicyError(problem);
  }
  const network = (what: string, entries: string[] | undefined): PrivateNetwork => {
    try {
      return new PrivateNetwork(entries ?? []);
    } catch (e) {
      if (e instanceof PrivateNetworkError)
        throw new PolicyError(`integrations.privateNetwork.${what}: ${e.message}`);
      throw e;
    }
  };
  return {
    engine,
    integrations: {
      proxy: integrations.proxy ?? 'none',
      privateNetwork: {
        identity: network('identity', integrations.privateNetwork.identity),
        secrets: network('secrets', integrations.privateNetwork.secrets),
      },
    },
    delegation: { mode: engine.defaultDelegation!, proxy: delegation.proxy ?? 'off' },
    ...(m.externalHosts ? { externalHosts: m.externalHosts } : {}),
    platformAdmins: m.platformAdmins ?? [],
    ...(official ? { officialSource: official } : {}),
    ...(m.externalAgents ? { externalAgents: m.externalAgents } : {}),
  };
}

/**
 * What the start-up output says about the integrations' egress when the operator changed it: the proxy (its host only,
 * never a password) and each allow-list, so a widened guard is never silent.
 */
export function integrationLines(i: IntegrationsPolicy): string[] {
  const out: string[] = [];
  if (i.proxy !== 'none') {
    let where = 'from HTTPS_PROXY / HTTP_PROXY';
    if (typeof i.proxy === 'object')
      try {
        where = i.proxy.url ? new URL(i.proxy.url).host : where;
      } catch {
        where = 'the configured proxy';
      }
    out.push(`Integrations proxy: ${where} (identity providers and secret managers)`);
  }
  for (const [what, n] of Object.entries(i.privateNetwork))
    if (!n.empty) out.push(`Private network open to ${what}: ${n.entries.join(', ')}`);
  return out;
}
