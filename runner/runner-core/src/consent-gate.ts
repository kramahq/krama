import type { AgentFile, ConsentRequest, SpawnParams } from '@kramahq/runner-protocol';
import { ConsentStore, toConsentRequest, type PendingConsent } from './consent.js';
import { mcpServersRefused, sourceTrusted, type McpAsk, type PolicyStore } from './local-policy.js';

/** What the gate decided for one spawn. */
export type ConsentVerdict =
  | { ok: true; by: 'approved' | 'trusted-source' }
  | { ok: false; code: 'policy_denied'; message: string }
  | {
      ok: false;
      code: 'consent_required';
      message: string;
      consent: ConsentRequest;
      digest: string;
    };

/** The parts of a bundle the gate reads. A bundle is data from the control plane: nothing in it is trusted. */
export interface BundleFacts {
  digest: string;
  kind: 'agent' | 'pack';
  /** The bundle's own name for the agent. */
  name: string;
  backend: string;
  model?: string | undefined;
  secrets: string[];
  /** The agent's own configuration (`baseConfig.json`) and what the spawn adds to it. */
  config?: Record<string, unknown> | undefined;
  /** The instruction and skill files it brings. */
  files?: readonly Pick<AgentFile, 'path' | 'executable'>[] | undefined;
  overlayConfig?: Record<string, unknown> | undefined;
  allowedTools?: string[] | undefined;
  source?: SpawnParams['bundle']['source'];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * The MCP servers a configuration names. Wrappers keep them under `mcp` or `mcpServers`, at the top or one level down
 * (under the provider's key), as a map from name to a description with a `command` or a `url`.
 */
export function mcpServersOf(config: unknown, depth = 0): McpAsk[] {
  if (!isRecord(config) || depth > 2) return [];
  const out: McpAsk[] = [];
  for (const [k, v] of Object.entries(config)) {
    if ((k === 'mcp' || k === 'mcpServers') && isRecord(v)) {
      for (const [name, s] of Object.entries(v)) {
        const command = isRecord(s) && typeof s['command'] === 'string' ? s['command'] : undefined;
        const args =
          isRecord(s) && Array.isArray(s['args'])
            ? s['args'].filter((a) => typeof a === 'string')
            : [];
        out.push({
          name,
          ...(command ? { command: [command, ...args].join(' ').slice(0, 400) } : {}),
        });
      }
    } else if (isRecord(v)) out.push(...mcpServersOf(v, depth + 1));
  }
  return out;
}

/** What the bundle asks of the machine: the backend, MCP servers, tools and secrets, as short strings for a person. */
export function asksOf(f: BundleFacts): PendingConsent['asks'] {
  const servers = [...mcpServersOf(f.config), ...mcpServersOf(f.overlayConfig)];
  const seen = new Set<string>();
  const mcpServers: string[] = [];
  for (const s of servers) {
    const text = s.command ? `${s.name}: ${s.command}` : s.name;
    if (!seen.has(text)) {
      seen.add(text);
      mcpServers.push(text.slice(0, 500));
    }
  }
  const baseTools =
    isRecord(f.config) && Array.isArray(f.config['allowedTools']) ? f.config['allowedTools'] : [];
  const tools = [
    ...new Set(
      [...baseTools, ...(f.allowedTools ?? [])].filter((t): t is string => typeof t === 'string'),
    ),
  ];
  return {
    backend: f.backend,
    ...(f.model ? { model: f.model } : {}),
    mcpServers: mcpServers.slice(0, 64),
    tools: tools.slice(0, 256).map((t) => t.slice(0, 256)),
    secrets: [...new Set(f.secrets)].slice(0, 128),
    ...(f.files?.length
      ? {
          files: f.files.map((x) => ({
            path: x.path.slice(0, 1024),
            ...(x.executable ? { executable: true as const } : {}),
          })),
        }
      : {}),
  };
}

export interface ConsentGateOptions {
  policy: PolicyStore;
  consent: ConsentStore;
  /** What this machine is called, for the message the control plane shows. */
  machine?: string;
}

/**
 * Decides whether a spawn may go on, from the local policy and the consent store alone. Everything the control plane
 * says (the source, the unattended flag, the names) only selects which local rule applies; it never grants anything.
 *
 * Order: the policy file must be readable; the MCP servers must be allowed; a digest declined here stays declined;
 * unattended runs need `acceptUnattended`; then the digest must be approved, or its source trusted. Otherwise the
 * spawn is held: a request with a short code is recorded and `consent_required` is returned with the details.
 */
export class ConsentGate {
  constructor(private readonly o: ConsentGateOptions) {}

  check(f: BundleFacts, unattended: boolean): ConsentVerdict {
    const state = this.o.policy.state();
    if (state.error)
      return {
        ok: false,
        code: 'policy_denied',
        message: `This machine's runner policy cannot be read, so nothing is started. ${state.error}`,
      };
    const policy = state.policy;
    const consentError = this.o.consent.error;
    if (consentError) return { ok: false, code: 'policy_denied', message: consentError };

    const refused = mcpServersRefused(policy, [
      ...mcpServersOf(f.config),
      ...mcpServersOf(f.overlayConfig),
    ]);
    if (refused.length)
      return {
        ok: false,
        code: 'policy_denied',
        message: `This machine does not allow the MCP server${refused.length > 1 ? 's' : ''} ${[...new Set(refused)].join(', ')} (see mcpServers in runner.yaml).`,
      };

    if (this.o.consent.isDenied(f.digest))
      return {
        ok: false,
        code: 'policy_denied',
        message: `You declined "${f.name}" on this machine. Run \`krama runner forget ${f.digest.slice(0, 19)}…\` to be asked again.`,
      };

    if (unattended && !policy.acceptUnattended)
      return {
        ok: false,
        code: 'policy_denied',
        message:
          'This machine only runs agents while you are at it. Nobody started this run here; set acceptUnattended: true in runner.yaml to allow scheduled runs.',
      };

    if (this.o.consent.isApproved(f.digest)) return { ok: true, by: 'approved' };
    if (sourceTrusted(policy, f.source, f.digest)) return { ok: true, by: 'trusted-source' };

    const p = this.o.consent.addPending({
      digest: f.digest,
      name: f.name,
      kind: f.kind,
      source: f.source,
      asks: asksOf(f),
      unattended,
    });
    const consent = toConsentRequest(p, this.o.machine);
    return {
      ok: false,
      code: 'consent_required',
      digest: f.digest,
      consent,
      message: unattended
        ? `"${f.name}" is not approved on this machine, and nobody is here to ask. Approve it first: krama runner approve ${p.code}`
        : `Waiting for your approval on ${this.o.machine ?? 'your machine'}: run \`krama runner approve ${p.code}\``,
    };
  }
}
