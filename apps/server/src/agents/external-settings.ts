import type { ExternalAgent } from '@kramahq/contract';
import type {
  A2AGateway,
  AgentAuth,
  CardTrust,
  GatewayOptions,
  TlsMaterial,
} from '@kramahq/gateway';
import { z } from 'zod';

/**
 * How Krama reaches agents it did not start (issue #29, docs/external-agents.md): per agent origin, how it
 * authenticates (OAuth 2.0 client credentials or a fixed bearer token) and which TLS material it presents or trusts
 * (mutual TLS, a private CA); for every such agent, the outbound proxy and which signed agent cards it trusts. The
 * operator's settings, in the policy file. Every credential is named, never written: the name is resolved through the
 * server's secret resolver (`KRAMA_SECRET_<NAME>`, then the built-in organisation's secrets) when the server starts.
 */

/** A secret's name, as the resolver looks it up. */
const secretName = z
  .string()
  .regex(
    /^[A-Za-z][A-Za-z0-9._-]{0,63}$/,
    'a secret name (letters, digits, dot, dash, underscore)',
  );

const isOrigin = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return (
      (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === raw.replace(/\/+$/, '')
    );
  } catch {
    return false;
  }
};

const originSettings = z
  .object({
    auth: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('bearer'), secret: secretName }).strict(),
        z
          .object({
            type: z.literal('oauth2_client_credentials'),
            tokenUrl: z.string().regex(/^https?:\/\//, 'starts with https://'),
            clientId: z.string().min(1),
            /** The client secret's name. */
            secret: secretName,
            scope: z.string().optional(),
            audience: z.string().optional(),
            clientAuth: z.enum(['basic', 'body']).optional(),
          })
          .strict(),
      ])
      .optional(),
    /** Each a secret's name, holding PEM text. */
    tls: z
      .object({
        cert: secretName.optional(),
        key: secretName.optional(),
        passphrase: secretName.optional(),
        ca: secretName.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const externalAgentsSettings = z
  .object({
    /** Default `env`: `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`. `none`: straight out. Or the proxy itself. */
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
    /** Signed agent cards: the public keys (JWKs by `kid`) that may sign one, and whether a signature is required. */
    cards: z
      .object({
        keys: z.record(z.string().min(1), z.record(z.string(), z.unknown())).optional(),
        requireSigned: z.boolean().optional(),
        allowJku: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /** By agent origin (`https://agent.example.com`, `https://agent.example.com:8443`). */
    origins: z
      .record(
        z.string().refine(isOrigin, 'an origin, such as https://agent.example.com'),
        originSettings,
      )
      .optional(),
  })
  .strict();
export type ExternalAgentsSettings = z.infer<typeof externalAgentsSettings>;

/** The settings name a secret that is not set: the server does not start rather than call an agent without it. */
export class ExternalAgentsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExternalAgentsError';
  }
}

/** What the gateway is given from the settings, the secrets resolved. */
export type ExternalAgentOptions = Pick<GatewayOptions, 'auth' | 'tls' | 'proxy' | 'cards'>;

/**
 * Resolves the settings' secret names and builds the gateway's options. A secret that is named and not set is an error:
 * an agent must never be called without the credential the operator meant it to have.
 */
export async function externalAgentOptions(
  s: ExternalAgentsSettings | undefined,
  resolve: (name: string) => Promise<string | undefined>,
): Promise<ExternalAgentOptions> {
  if (!s) return {};
  const auth: Record<string, AgentAuth> = {};
  const tls: Record<string, TlsMaterial> = {};
  for (const [raw, o] of Object.entries(s.origins ?? {})) {
    const origin = new URL(raw).origin;
    const need = async (what: string, name: string): Promise<string> => {
      const v = await resolve(name);
      if (!v)
        throw new ExternalAgentsError(
          `External agent ${origin}: the ${what} secret ${name} is not set (KRAMA_SECRET_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}, or the built-in organisation's secrets)`,
        );
      return v;
    };
    if (o.auth?.type === 'bearer')
      auth[origin] = { type: 'bearer', token: await need('token', o.auth.secret) };
    else if (o.auth)
      auth[origin] = {
        type: 'oauth2_client_credentials',
        tokenUrl: o.auth.tokenUrl,
        clientId: o.auth.clientId,
        clientSecret: await need('client', o.auth.secret),
        ...(o.auth.scope ? { scope: o.auth.scope } : {}),
        ...(o.auth.audience ? { audience: o.auth.audience } : {}),
        ...(o.auth.clientAuth ? { clientAuth: o.auth.clientAuth } : {}),
      };
    if (o.tls) {
      const m: TlsMaterial = {};
      if (o.tls.cert) m.cert = await need('certificate', o.tls.cert);
      if (o.tls.key) m.key = await need('private key', o.tls.key);
      if (o.tls.passphrase) m.passphrase = await need('passphrase', o.tls.passphrase);
      if (o.tls.ca) m.ca = await need('CA', o.tls.ca);
      if (!!m.cert !== !!m.key)
        throw new ExternalAgentsError(
          `External agent ${origin}: a client certificate needs both cert and key`,
        );
      tls[origin] = m;
    }
  }
  const cards: CardTrust | undefined = s.cards && {
    ...(s.cards.keys ? { keys: s.cards.keys as CardTrust['keys'] } : {}),
    ...(s.cards.requireSigned !== undefined ? { requireSigned: s.cards.requireSigned } : {}),
    ...(s.cards.allowJku !== undefined ? { allowJku: s.cards.allowJku } : {}),
  };
  return {
    ...(Object.keys(auth).length ? { auth } : {}),
    ...(Object.keys(tls).length ? { tls } : {}),
    ...(s.proxy ? { proxy: s.proxy } : {}),
    ...(cards ? { cards } : {}),
  };
}

/** Where the gateway reads a card, so where the one an agent is given must be for the check to be of the same card. */
const CARD_PATHS = ['/', '/.well-known/agent-card.json'];

/**
 * Refuses an external agent whose card is not signed by a key the operator trusts (`cards.requireSigned`). It looks where
 * the calling agent will: at the endpoint when the pack names one, else at the card's address.
 */
export async function requireSignedCard(
  gateway: Pick<A2AGateway, 'inspect'>,
  a: ExternalAgent,
): Promise<void> {
  const url = a.endpointUrlOverride ?? a.agentCardUrl;
  const refused = (why: string) =>
    new ExternalAgentsError(
      `The external agent ${a.name} cannot be used: this server requires signed agent cards. ${why}`,
    );
  const at = new URL(url);
  if (!CARD_PATHS.includes(at.pathname) || at.search)
    throw refused(`Its card must be at ${at.origin}/.well-known/agent-card.json to be checked.`);
  try {
    await gateway.inspect({ id: a.name, role: a.name, backend: 'a2a', url, external: true });
  } catch (e) {
    throw refused(e instanceof Error ? e.message : 'Its card could not be read.');
  }
}

/** What the start-up output says about the settings: which origins have which, never a secret or a proxy password. */
export function externalAgentLines(
  s: ExternalAgentsSettings | undefined,
  hosts?: readonly string[],
): string[] {
  const out: string[] = [];
  if (hosts)
    out.push(`External agents: only on ${hosts.length ? hosts.join(', ') : 'this machine'}`);
  if (!s) return out;
  for (const [origin, o] of Object.entries(s.origins ?? {})) {
    const parts = [
      o.auth && (o.auth.type === 'bearer' ? 'bearer token' : 'OAuth client credentials'),
      o.tls?.cert && 'client certificate',
      o.tls?.ca && 'private CA',
    ].filter(Boolean);
    if (parts.length) out.push(`External agent ${origin}: ${parts.join(', ')}`);
  }
  if (s.cards?.requireSigned) out.push('External agents: signed agent cards required');
  if (typeof s.proxy === 'object')
    try {
      out.push(`External agents proxy: ${new URL(s.proxy.url).host}`);
    } catch {
      /* the schema checked it */
    }
  return out;
}
