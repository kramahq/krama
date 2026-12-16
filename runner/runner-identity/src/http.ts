import { dpopProof } from './proofs.js';
import type { DeviceKey } from './keys.js';

/** The server said no, in OAuth's words. Never carries a credential. */
export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string | undefined,
    readonly status: number,
  ) {
    super(description ? `${error}: ${description}` : error);
    this.name = 'OAuthError';
  }
}

export type FetchLike = typeof fetch;

/** Plain http is for a server on this machine (development); everything else is https. */
export function checkIssuer(issuer: string): URL {
  const u = new URL(issuer);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback))
    throw new Error(
      'The Krama server address must be https (http only for a server on this machine)',
    );
  if (u.search || u.hash || u.username || u.password)
    throw new Error('The Krama server address must be a plain URL');
  return u;
}

async function readError(res: Response): Promise<OAuthError> {
  let body: { error?: unknown; error_description?: unknown } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // not JSON: the status says enough
  }
  return new OAuthError(
    typeof body.error === 'string' ? body.error : `http_${res.status}`,
    typeof body.error_description === 'string' ? body.error_description : undefined,
    res.status,
  );
}

/**
 * One request signed with a DPoP proof. A server may answer `use_dpop_nonce` with a nonce to include (RFC 9449,
 * section 8): the request is made once more with it, with a new proof.
 */
export async function dpopRequest(
  f: FetchLike,
  key: DeviceKey,
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; accessToken?: string },
  timeoutMs = 15_000,
): Promise<Response> {
  let nonce: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const res = await f(url, {
      method: init.method,
      headers: {
        ...(init.headers ?? {}),
        dpop: await dpopProof(key, {
          method: init.method,
          url,
          ...(init.accessToken ? { accessToken: init.accessToken } : {}),
          ...(nonce ? { nonce } : {}),
        }),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const next = res.headers.get('dpop-nonce');
    if (attempt === 0 && next && (res.status === 400 || res.status === 401)) {
      nonce = next;
      await res.body?.cancel();
      continue;
    }
    return res;
  }
}

export const form = (o: Record<string, string>): string => new URLSearchParams(o).toString();
export const FORM = {
  'content-type': 'application/x-www-form-urlencoded',
  accept: 'application/json',
};

/** Reads a JSON answer, or throws the OAuth error it carried. */
export async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw await readError(res);
  return (await res.json()) as T;
}
