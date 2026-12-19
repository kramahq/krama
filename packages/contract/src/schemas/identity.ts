import { z } from 'zod';
import { id, iso } from './common.js';
import { orgId, orgRole } from './organization.js';

// ---- Sign-in with an organisation's own identity provider (ADR-0038) ---------
//
// Krama is an OpenID Connect relying party. Each organisation connects one or more standard providers by configuration
// (issuer, client, allowed email domains); nothing here is specific to one provider.

/** An identity provider connection id: `idp_` and a ULID, or a name chosen in a self-hosted configuration file. */
export const connectionId = id('idp');
export type ConnectionId = z.infer<typeof connectionId>;

/** Whether a value has the shape of a connection id. */
export const isConnectionId = (value: unknown): value is ConnectionId =>
  typeof value === 'string' && /^idp_[0-9A-Za-z_-]+$/.test(value);

/** How Krama authenticates to the provider's token endpoint. Both keep the secret on the server. */
export const clientAuthMethod = z.enum(['client_secret_basic', 'private_key_jwt']);
export type ClientAuthMethod = z.infer<typeof clientAuthMethod>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * An issuer identifier: `https`, without query or fragment (OpenID Connect Discovery 1.0). Plain `http` is accepted only
 * on a loopback host, for a provider running on the same machine (development and tests).
 */
export const issuerUrl = z.url().refine(
  (s) => {
    const u = new URL(s);
    if (u.search || u.hash || u.username || u.password) return false;
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname));
  },
  { message: 'The issuer must be an https URL without query or fragment (http only on loopback)' },
);

/** A lower-case DNS domain, such as `example.com`. */
export const emailDomain = z
  .string()
  .regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, {
    message: 'A lower-case domain name such as example.com',
  });

/**
 * Maps a claim of the provider's ID token (or UserInfo response) to Krama roles, evaluated at every sign-in. The claim may
 * hold a string or a list of strings (`groups`, `roles`, `email`, ...); each value found in `values` grants that role.
 */
export const roleMapping = z.object({
  claim: z.string().min(1).max(200),
  values: z.record(z.string().min(1), orgRole),
});
export type RoleMapping = z.infer<typeof roleMapping>;

/** A provider connection as the API shows it. Secrets are never returned, only whether one is set. */
export const identityConnection = z.object({
  id: connectionId,
  orgId,
  /** Shown on the sign-in screen. */
  name: z.string(),
  issuer: issuerUrl,
  clientId: z.string(),
  clientAuth: clientAuthMethod,
  /** Whether a client secret (`client_secret_basic`) or a private key (`private_key_jwt`) is held. */
  credentialSet: z.boolean(),
  /** For `private_key_jwt`: the public half of the key, to register with the provider. */
  publicJwk: z.record(z.string(), z.unknown()).optional(),
  scopes: z.array(z.string()),
  /** People sign in through this connection only with an email address in one of these domains. */
  allowedDomains: z.array(emailDomain).min(1),
  /** The role given on first sign-in (just-in-time membership). Absent: only people already members, or mapped, get in. */
  defaultRole: orgRole.optional(),
  roleMapping: roleMapping.optional(),
  /**
   * Let people in whose provider does not say whether their address is verified (no `email_verified` claim). Off by
   * default: such a sign-in is refused. An address the provider marks unverified is always refused.
   */
  trustUnverifiedEmail: z.boolean(),
  enabled: z.boolean(),
  /** `config`: from the server's identity file, read-only through the API. */
  source: z.enum(['api', 'config']),
  createdAt: iso,
  updatedAt: iso,
});
export type IdentityConnection = z.infer<typeof identityConnection>;

/** One person of an organisation, with the role they hold in it. */
export const orgMember = z.object({
  /** `usr_` and a ULID. */
  userId: z.string(),
  name: z.string(),
  /** The address the identity provider gave, when it gave one. */
  email: z.string().optional(),
  /** The highest role the person holds; the roles below it come with it. */
  role: orgRole,
  /** Every role the person holds, as stored. */
  roles: z.array(orgRole),
  createdAt: iso,
  lastSignInAt: iso.optional(),
  /** Whether this is the caller. */
  you: z.boolean(),
});
export type OrgMember = z.infer<typeof orgMember>;

/** Changes the role a person holds in the caller's organisation. */
export const updateMember = z.object({ role: orgRole });
export type UpdateMember = z.infer<typeof updateMember>;

/** A JSON Web Key holding a private key (RFC 7517), with the algorithm it signs with. */
export const privateJwk = z
  .object({ kty: z.string(), alg: z.string(), d: z.string() })
  .catchall(z.unknown());

const connectionFields = {
  name: z.string().min(1).max(200),
  issuer: issuerUrl,
  clientId: z.string().min(1).max(500),
  clientAuth: clientAuthMethod,
  /** For `client_secret_basic`. Write-only. */
  clientSecret: z.string().min(1).max(4096).optional(),
  /** For `private_key_jwt`. Write-only. */
  privateKeyJwk: privateJwk.optional(),
  scopes: z.array(z.string().regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/)).max(50),
  allowedDomains: z.array(emailDomain).min(1).max(100),
  defaultRole: orgRole.optional(),
  roleMapping: roleMapping.optional(),
  trustUnverifiedEmail: z.boolean(),
  enabled: z.boolean(),
};

/** Creates a connection in the caller's organisation. */
export const createIdentityConnection = z
  .object({
    ...connectionFields,
    scopes: connectionFields.scopes.default(['openid', 'email', 'profile']),
    trustUnverifiedEmail: connectionFields.trustUnverifiedEmail.default(false),
    enabled: connectionFields.enabled.default(true),
  })
  .superRefine((c, ctx) => {
    if (c.clientAuth === 'client_secret_basic' && !c.clientSecret)
      ctx.addIssue({
        code: 'custom',
        path: ['clientSecret'],
        message: 'client_secret_basic needs a clientSecret',
      });
    if (c.clientAuth === 'private_key_jwt' && !c.privateKeyJwk)
      ctx.addIssue({
        code: 'custom',
        path: ['privateKeyJwk'],
        message: 'private_key_jwt needs a privateKeyJwk',
      });
  });
export type CreateIdentityConnection = z.input<typeof createIdentityConnection>;

/** Changes a connection; fields left out stay as they are. `null` removes `defaultRole` or `roleMapping`. */
export const updateIdentityConnection = z.object({
  name: connectionFields.name.optional(),
  issuer: issuerUrl.optional(),
  clientId: connectionFields.clientId.optional(),
  clientAuth: clientAuthMethod.optional(),
  clientSecret: connectionFields.clientSecret,
  privateKeyJwk: connectionFields.privateKeyJwk,
  scopes: connectionFields.scopes.optional(),
  allowedDomains: connectionFields.allowedDomains.optional(),
  defaultRole: orgRole.nullable().optional(),
  roleMapping: roleMapping.nullable().optional(),
  trustUnverifiedEmail: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
export type UpdateIdentityConnection = z.input<typeof updateIdentityConnection>;

/**
 * Starts a sign-in. Give `email` (the organisation is found from its domain, and the address is passed to the provider as
 * a login hint) or `org` (and `connection` when the organisation has several). `returnTo` is a path in this app.
 */
export const signInQuery = z.object({
  email: z.email().max(320).optional(),
  org: orgId.optional(),
  connection: connectionId.optional(),
  returnTo: z.string().max(2000).optional(),
});
export type SignInQuery = z.infer<typeof signInQuery>;

/** The provider's authorization response (RFC 6749 section 4.1.2, RFC 9207). */
export const signInCallbackQuery = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  iss: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
  session_state: z.string().optional(),
});

/** The caller's sign-in, as the web app needs it. A session never carries a provider token to the browser. */
export const authSession = z.object({
  authenticated: z.boolean(),
  /** `token`: the static local token (Authorization header). `session`: a sign-in session cookie. */
  method: z.enum(['token', 'session']).optional(),
  /**
   * For a session: send it back in the `X-Krama-CSRF` header on every request that changes something. It is not a
   * credential on its own.
   */
  csrfToken: z.string().optional(),
  expiresAt: iso.optional(),
  /** Whether this server offers sign-in with an identity provider. */
  signInAvailable: z.boolean(),
});
export type AuthSession = z.infer<typeof authSession>;

/** The end of a session. Navigate to `redirectTo`, when present, to sign out at the provider too. */
export const signOutResult = z.object({
  redirectTo: z.string().optional(),
});
export type SignOutResult = z.infer<typeof signOutResult>;

/** The headers the web app uses with a session cookie. */
export const CSRF_HEADER = 'x-krama-csrf';
/** Chooses the organisation a request acts in, for a principal that belongs to several. */
export const ORG_HEADER = 'x-krama-org';
