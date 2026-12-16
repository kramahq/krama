import { z } from 'zod';
import { API_BASE_PATH } from './primitives.js';

/**
 * How a runner proves who it is (ADR-0038, ADR-0035): Krama is the OAuth authorization server for its runners. A runner
 * attaches once (authorization code with PKCE over a loopback redirect, RFC 8252; or the device authorization grant,
 * RFC 8628; or a one-time enrolment token), registers its own public key (RFC 7591), and from then on authenticates with
 * `private_key_jwt` (RFC 7523) and receives short-lived JWT access tokens (RFC 9068) bound to that key with DPoP
 * (RFC 9449). This file holds what both ends must agree on: the paths, the names and the registration messages.
 */

/** The client every runner attaches through. It is public (PKCE, no secret) and native (loopback redirect). */
export const ATTACH_CLIENT_ID = 'krama-runner-attach';

/** `scope` of the short-lived token the attach flow ends in: good for one registration. */
export const SCOPE_REGISTER = 'runner:register';
/** `scope` of a runner's access token: good for the runner connect endpoint. */
export const SCOPE_CONNECT = 'runner:connect';

/** Where the runner connect endpoint lives, relative to the API base path. The access token's audience is its address. */
export const RUNNER_CONNECT_PATH = '/runners/connect' as const;

/**
 * The path of the loopback redirect URI: `http://127.0.0.1:<any port>/callback` or `http://[::1]:<any port>/callback`
 * (RFC 8252, section 7.3). The host is an IP literal, never `localhost`; the path is exact.
 */
export const LOOPBACK_REDIRECT_PATH = '/callback' as const;

/** The paths of the authorization server, relative to its issuer (the server's public URL). */
export const AUTH_PATHS = {
  /** RFC 8414 metadata. */
  metadata: '/.well-known/oauth-authorization-server',
  authorize: '/oauth/authorize',
  token: '/oauth/token',
  jwks: '/oauth/jwks',
  register: '/oauth/register',
  revoke: '/oauth/revoke',
  /** RFC 8628, section 3.1. */
  deviceAuthorization: '/oauth/device/auth',
  /** Where a person types the user code (RFC 8628, section 3.3). */
  deviceVerification: '/oauth/device',
  /** A runner replaces its key here, proving both keys. */
  rotateKey: '/oauth/rotate',
} as const;

/** The signature algorithms a runner key may use: Ed25519 (the default) or ECDSA P-256. */
export const RUNNER_KEY_ALGS = ['EdDSA', 'ES256'] as const;
export type RunnerKeyAlg = (typeof RUNNER_KEY_ALGS)[number];

/** The most a runner clock may differ from the server's, in seconds, in a DPoP proof or an assertion. */
export const PROOF_WINDOW_SECONDS = 60;

/** Parameters the attach request may carry besides the standard ones, to say what is being attached. */
export const ATTACH_PARAMS = {
  /** What the person sees: "Attach *<machine_name>* to *<org>*?". At most 64 characters. */
  machineName: 'machine_name',
  /** `windows`, `macos` or `linux` (shown to administrators). */
  os: 'os',
  /** The organisation to attach to, when the person belongs to several. */
  org: 'krama_org',
} as const;

/** A public JWK of a runner: Ed25519 or P-256, no private members. */
export const runnerPublicJwk = z.union([
  z.object({
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    x: z.string().min(1).max(128),
    kid: z.string().max(128).optional(),
    alg: z.literal('EdDSA').optional(),
    use: z.literal('sig').optional(),
  }),
  z.object({
    kty: z.literal('EC'),
    crv: z.literal('P-256'),
    x: z.string().min(1).max(128),
    y: z.string().min(1).max(128),
    kid: z.string().max(128).optional(),
    alg: z.literal('ES256').optional(),
    use: z.literal('sig').optional(),
  }),
]);
export type RunnerPublicJwk = z.infer<typeof runnerPublicJwk>;

/**
 * What a runner sends to `POST /oauth/register` (RFC 7591), with one public key. Anything else the RFC allows (redirect
 * URIs, a key set by URL, a secret) is refused: a runner is a confidential client by key, never by a shared secret.
 */
export const registrationRequest = z.strictObject({
  client_name: z.string().trim().min(1).max(64),
  jwks: z.strictObject({ keys: z.array(runnerPublicJwk).length(1) }),
  token_endpoint_auth_method: z.literal('private_key_jwt').optional(),
  token_endpoint_auth_signing_alg: z.enum(RUNNER_KEY_ALGS).optional(),
  grant_types: z.tuple([z.literal('client_credentials')]).optional(),
  scope: z.literal(SCOPE_CONNECT).optional(),
  dpop_bound_access_tokens: z.literal(true).optional(),
  software_id: z.literal('krama-runner').optional(),
  software_version: z.string().max(64).optional(),
  /** Reported by the runner, shown to administrators, never trusted for a decision. */
  os: z.enum(['windows', 'macos', 'linux']).optional(),
});
export type RegistrationRequest = z.infer<typeof registrationRequest>;

/** What `POST /oauth/register` answers (RFC 7591, section 3.2.1), plus where to go next. */
export const registrationResponse = z.object({
  client_id: z.string(),
  client_id_issued_at: z.number().int(),
  client_name: z.string(),
  token_endpoint_auth_method: z.literal('private_key_jwt'),
  token_endpoint_auth_signing_alg: z.enum(RUNNER_KEY_ALGS),
  grant_types: z.tuple([z.literal('client_credentials')]),
  scope: z.literal(SCOPE_CONNECT),
  dpop_bound_access_tokens: z.literal(true),
  jwks: z.object({ keys: z.array(z.record(z.string(), z.unknown())) }),
  /** The organisation the runner now belongs to. */
  krama_org_id: z.string(),
  /** The audience to ask for (`resource`): the runner connect endpoint. */
  krama_resource: z.string(),
  krama_kind: z.enum(['client', 'hosted']),
});
export type RegistrationResponse = z.infer<typeof registrationResponse>;

/** `POST /oauth/rotate`: the new key and a proof that its holder agrees. The request is authenticated like the token endpoint. */
export const rotationRequest = z.strictObject({
  client_id: z.string(),
  client_assertion_type: z.literal('urn:ietf:params:oauth:client-assertion-type:jwt-bearer'),
  /** `private_key_jwt` signed with the current key. */
  client_assertion: z.string(),
  jwk: runnerPublicJwk,
  /** A JWT signed with the new key: `iss` and `sub` = the client id, `aud` = the rotation URL, `jti`, `iat`, `exp`. */
  new_key_assertion: z.string(),
});
export type RotationRequest = z.infer<typeof rotationRequest>;

/** The address of an authorization server path under an issuer (the server's public URL, with or without a base path). */
export const authUrl = (issuer: string, path: string): string =>
  `${issuer.replace(/\/+$/, '')}${path}`;

/** The address of the runner connect endpoint under an issuer: the audience of a runner's access token. */
export const connectUrl = (issuer: string): string =>
  `${issuer.replace(/\/+$/, '')}${API_BASE_PATH}${RUNNER_CONNECT_PATH}`;
