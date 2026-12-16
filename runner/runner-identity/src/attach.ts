import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ATTACH_CLIENT_ID,
  ATTACH_PARAMS,
  AUTH_PATHS,
  LOOPBACK_REDIRECT_PATH,
  SCOPE_REGISTER,
  authUrl,
  registrationResponse,
  type RegistrationRequest,
} from '@kramahq/runner-protocol';
import { generateDeviceKey, type DeviceKey, type KeyStore, type RunnerIdentity } from './keys.js';
import { FORM, OAuthError, checkIssuer, dpopRequest, form, json, type FetchLike } from './http.js';

/** What every way of attaching needs. */
export interface AttachBase {
  /** The Krama server's public URL. */
  issuer: string;
  /** What the person will see: "Attach <machineName> to <organisation>?". At most 64 characters. */
  machineName: string;
  /** Where the identity is kept. The key is made here and never leaves. */
  keyStore: KeyStore;
  os?: 'windows' | 'macos' | 'linux';
  version?: string;
  /** For a person in several organisations: which one. Optional. */
  org?: string;
  fetch?: FetchLike;
  signal?: AbortSignal;
  /** Use this key instead of making one (a test, or a key the CLI made earlier). */
  key?: DeviceKey;
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const s256 = (verifier: string) =>
  createHash('sha256').update(verifier, 'ascii').digest('base64url');

interface Metadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  device_authorization_endpoint: string;
  registration_endpoint: string;
}

/**
 * The server's RFC 8414 document. The endpoints must be the server's own: a document that names another host is refused,
 * so a hostile redirect or a mix-up cannot send the key or the codes elsewhere.
 */
export async function discover(issuer: string, f: FetchLike = fetch): Promise<Metadata> {
  const base = checkIssuer(issuer);
  const url = `${base.origin}${AUTH_PATHS.metadata}${base.pathname.replace(/\/+$/, '')}`;
  const res = await f(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json' },
  });
  const meta = await json<Metadata>(res);
  const want = issuer.replace(/\/+$/, '');
  if (meta.issuer !== want)
    throw new Error('The server names a different issuer than the address it was reached at');
  for (const k of [
    'authorization_endpoint',
    'token_endpoint',
    'device_authorization_endpoint',
    'registration_endpoint',
  ] as const)
    if (new URL(meta[k]).origin !== base.origin)
      throw new Error(`The server's ${k} is on another host`);
  return meta;
}

/** Registers the public key with the access token the attach ended in (or the enrolment token), signed with that key. */
async function register(
  f: FetchLike,
  meta: Metadata,
  key: DeviceKey,
  auth: { scheme: 'DPoP' | 'Bearer'; token: string },
  o: AttachBase,
  issuer: string,
): Promise<RunnerIdentity> {
  const body: RegistrationRequest = {
    client_name: o.machineName.slice(0, 64),
    jwks: { keys: [key.publicJwk as never] },
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_signing_alg: key.alg,
    grant_types: ['client_credentials'],
    dpop_bound_access_tokens: true,
    software_id: 'krama-runner',
    ...(o.os ? { os: o.os } : {}),
    ...(o.version ? { software_version: o.version } : {}),
  };
  const res = await dpopRequest(f, key, meta.registration_endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `${auth.scheme} ${auth.token}`,
    },
    body: JSON.stringify(body),
    accessToken: auth.token,
  });
  const reg = registrationResponse.parse(await json(res));
  if (new URL(reg.krama_resource).origin !== new URL(issuer).origin)
    throw new Error('The server named a connect address on another host');
  return {
    version: 1,
    issuer,
    clientId: reg.client_id,
    orgId: reg.krama_org_id,
    name: reg.client_name,
    kind: reg.krama_kind,
    resource: reg.krama_resource,
    key,
    attachedAt: new Date().toISOString(),
  };
}

const attachParams = (o: AttachBase): Record<string, string> => ({
  [ATTACH_PARAMS.machineName]: o.machineName.slice(0, 64),
  ...(o.os ? { [ATTACH_PARAMS.os]: o.os } : {}),
  ...(o.org ? { [ATTACH_PARAMS.org]: o.org } : {}),
});

/** Exchanges what the person approved for the short-lived registration token, proving possession of the key (DPoP). */
async function tokenRequest(
  f: FetchLike,
  meta: Metadata,
  key: DeviceKey,
  params: Record<string, string>,
): Promise<string> {
  const res = await dpopRequest(f, key, meta.token_endpoint, {
    method: 'POST',
    headers: FORM,
    body: form(params),
  });
  const t = await json<{ access_token: string; token_type: string }>(res);
  if (t.token_type?.toLowerCase() !== 'dpop')
    throw new Error('The server did not bind the token to the key');
  return t.access_token;
}

export interface BrowserAttach extends AttachBase {
  /** Opens the address in the person's browser. The CLI decides how (`open`, `xdg-open`, `start`) or prints it. */
  openUrl(url: string): void | Promise<void>;
  /** How long the person has to approve. Default 5 minutes. */
  timeoutMs?: number;
}

const CLOSE_PAGE = `<!doctype html><meta charset="utf-8"><title>Krama</title><body style="font:16px system-ui;margin:3rem auto;max-width:30rem"><h1>You can close this window</h1><p>Go back to your terminal.</p>`;

/**
 * Attaches this machine through the browser (RFC 8252): a listener on a random `127.0.0.1` port waits for one redirect,
 * the person signs in and approves in their browser, and the code that comes back (bound to this runner by PKCE, and
 * checked for `state` and for the server's own `iss`, RFC 9207) is exchanged for a one-time registration token. The
 * runner then registers its public key, signed with its private key. No secret is on any command line.
 */
export async function attachWithBrowser(o: BrowserAttach): Promise<RunnerIdentity> {
  const f = o.fetch ?? fetch;
  const issuer = o.issuer.replace(/\/+$/, '');
  const meta = await discover(issuer, f);
  const key = o.key ?? (await generateDeviceKey());
  const verifier = b64(randomBytes(48));
  const state = b64(randomBytes(24));

  const server = createServer();
  const closed = new Promise<void>((r) => server.once('close', () => r()));
  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => res());
  });
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}${LOOPBACK_REDIRECT_PATH}`;

  const code = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for approval in the browser')),
      o.timeoutMs ?? 5 * 60_000,
    );
    o.signal?.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
    server.on('request', (req, res) => {
      const u = new URL(req.url ?? '/', redirectUri);
      if (req.method !== 'GET' || u.pathname !== LOOPBACK_REDIRECT_PATH) {
        res.writeHead(404).end();
        return;
      }
      const fail = (m: string) => {
        res.writeHead(400, { 'content-type': 'text/plain' }).end(m);
        clearTimeout(timer);
        reject(new Error(m));
      };
      // Anything but the answer to the request this runner made is refused, and ends the attempt.
      if (u.searchParams.get('state') !== state)
        return fail('The answer does not belong to this request');
      if (u.searchParams.get('iss') !== issuer)
        return fail('The answer is from a different server');
      const error = u.searchParams.get('error');
      if (error)
        return fail(
          error === 'access_denied'
            ? 'The attach was not approved'
            : `The server refused: ${error}`,
        );
      const c = u.searchParams.get('code');
      if (!c) return fail('The answer carries no code');
      res
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        })
        .end(CLOSE_PAGE);
      clearTimeout(timer);
      resolve(c);
    });
  });

  // A failure while opening the browser must not leave this promise rejecting unobserved.
  code.catch(() => undefined);
  try {
    const url = new URL(meta.authorization_endpoint);
    for (const [k, v] of Object.entries({
      response_type: 'code',
      client_id: ATTACH_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: SCOPE_REGISTER,
      resource: authUrl(issuer, AUTH_PATHS.register),
      code_challenge: s256(verifier),
      code_challenge_method: 'S256',
      state,
      // The key this approval is for: the server shows its thumbprint to administrators and binds the token to it.
      dpop_jkt: key.thumbprint,
      ...attachParams(o),
    }))
      url.searchParams.set(k, v);
    await o.openUrl(url.href);
    const token = await tokenRequest(f, meta, key, {
      grant_type: 'authorization_code',
      code: await code,
      redirect_uri: redirectUri,
      client_id: ATTACH_CLIENT_ID,
      code_verifier: verifier,
    });
    const identity = await register(f, meta, key, { scheme: 'DPoP', token }, o, issuer);
    await o.keyStore.save(identity);
    return identity;
  } finally {
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

export interface DeviceAttach extends AttachBase {
  /** Shows the person what to do: the address to open and the code to type. */
  onUserCode(c: {
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
    expiresInSeconds: number;
  }): void;
  /** Sleeps between polls; tests make it instant. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Attaches a machine that has no browser (RFC 8628): the person opens an address on another device, types a code and
 * approves; this machine polls the token endpoint, at the pace the server asks for, until it is answered. It is opt-in
 * (`--device`): a code is easier to phish than a redirect, so the page the person lands on asks them to check it.
 */
export async function attachWithDevice(o: DeviceAttach): Promise<RunnerIdentity> {
  const f = o.fetch ?? fetch;
  const issuer = o.issuer.replace(/\/+$/, '');
  const meta = await discover(issuer, f);
  const key = o.key ?? (await generateDeviceKey());
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = await json<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    expires_in: number;
    interval?: number;
  }>(
    await f(meta.device_authorization_endpoint, {
      method: 'POST',
      headers: FORM,
      body: form({
        client_id: ATTACH_CLIENT_ID,
        scope: SCOPE_REGISTER,
        resource: authUrl(issuer, AUTH_PATHS.register),
        ...attachParams(o),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    }),
  );
  o.onUserCode({
    userCode: started.user_code,
    verificationUri: started.verification_uri,
    ...(started.verification_uri_complete
      ? { verificationUriComplete: started.verification_uri_complete }
      : {}),
    expiresInSeconds: started.expires_in,
  });
  let interval = Math.max(1, started.interval ?? 5) * 1000;
  const until = Date.now() + started.expires_in * 1000;
  for (;;) {
    if (o.signal?.aborted) throw new Error('Cancelled');
    await sleep(interval);
    if (Date.now() > until) throw new Error('The code expired before it was approved');
    try {
      const token = await tokenRequest(f, meta, key, {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: started.device_code,
        client_id: ATTACH_CLIENT_ID,
      });
      const identity = await register(f, meta, key, { scheme: 'DPoP', token }, o, issuer);
      await o.keyStore.save(identity);
      return identity;
    } catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      if (e.error === 'authorization_pending') continue;
      if (e.error === 'slow_down') {
        interval += 5000;
        continue;
      }
      if (e.error === 'access_denied') throw new Error('The attach was not approved', { cause: e });
      if (e.error === 'expired_token')
        throw new Error('The code expired before it was approved', { cause: e });
      throw e;
    }
  }
}

export interface EnrolmentAttach extends AttachBase {
  /** The one-time token an administrator made (`KRAMA_ENROLL`). Used once, and only with the key made here. */
  enrolmentToken: string;
}

/** Attaches an unattended machine with a one-time enrolment token: it works once, with this machine's new key only. */
export async function attachWithEnrolment(o: EnrolmentAttach): Promise<RunnerIdentity> {
  const f = o.fetch ?? fetch;
  const issuer = o.issuer.replace(/\/+$/, '');
  const meta = await discover(issuer, f);
  const key = o.key ?? (await generateDeviceKey());
  const identity = await register(
    f,
    meta,
    key,
    { scheme: 'Bearer', token: o.enrolmentToken },
    o,
    issuer,
  );
  await o.keyStore.save(identity);
  return identity;
}
