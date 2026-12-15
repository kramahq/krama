import { MutationCache, QueryCache } from '@tanstack/react-query';
import { ApiError } from '@kramahq/sdk';
import { useSyncExternalStore } from 'react';

/** Where the access token of this server is kept. */
export const TOKEN_KEY = 'krama.token';
/** The organisation chosen in the switcher. Not a credential: the server checks membership on every request. */
export const ORG_KEY = 'krama.org';

/**
 * A sign-in with an identity provider lives on the server; the browser holds only its `HttpOnly` cookie, which this code
 * cannot read. What the app keeps is the session's CSRF token, in memory, to send back on requests that change something.
 */
interface SessionState {
  csrfToken: string;
}
let session: SessionState | undefined;
/** What the server said about sign-in, once asked. */
let signInAvailable = false;

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** The token being tried by the sign-in form, which is not stored until the server accepts it. */
let probe: string | undefined;
/** Why the person is looking at the sign-in screen when they did not ask to sign out. */
let notice: 'refused' | 'expired' | undefined;

/** Only used when the browser refuses storage (private mode): the token then lasts for this page load. */
let memory: string | null = null;

function read(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? memory;
  } catch {
    return memory;
  }
}

/** The token every request carries, read when the request is made so a sign-in or sign-out needs no new client. */
export const currentToken = (): string | undefined => probe ?? read() ?? undefined;

export function storeToken(token: string): void {
  notice = undefined;
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    memory = token;
  }
  emit();
}

export function clearToken(): void {
  memory = null;
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // nothing stored, nothing to remove
  }
  emit();
}

/** Headers a request made with the session cookie carries: the CSRF token on anything that changes something. */
export function sessionHeaders(method: string): Record<string, string> {
  if (!session || ['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return {};
  return { 'x-krama-csrf': session.csrfToken };
}

/** The organisation chosen in the switcher, if any. */
export function currentOrg(): string | undefined {
  try {
    return localStorage.getItem(ORG_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function chooseOrg(orgId: string): void {
  try {
    localStorage.setItem(ORG_KEY, orgId);
  } catch {
    // the choice then lasts until the page is left
  }
  emit();
}

/** Records what `GET /auth/session` answered. */
export function adoptSession(s: {
  authenticated: boolean;
  method?: string;
  csrfToken?: string;
  signInAvailable?: boolean;
}): void {
  signInAvailable = !!s.signInAvailable;
  session =
    s.authenticated && s.method === 'session' && s.csrfToken
      ? { csrfToken: s.csrfToken }
      : undefined;
  emit();
}

/** A person chose to sign out. With a session, the server ends it and may send the browser to the provider to end it there. */
export async function signOut(
  endSession?: (csrfToken: string) => Promise<{ redirectTo?: string }>,
): Promise<void> {
  notice = undefined;
  const s = session;
  session = undefined;
  clearToken();
  if (s && endSession) {
    try {
      const { redirectTo } = await endSession(s.csrfToken);
      if (redirectTo) window.location.assign(redirectTo);
    } catch {
      // The cookie is the server's to clear; signed out here either way.
    }
  }
}

/** The server answered 401: the stored token or the session is no good, so drop it and ask again. */
export function refuseToken(): void {
  if (session) {
    session = undefined;
    notice = 'expired';
    emit();
    return;
  }
  if (read() === null) return;
  notice = 'refused';
  clearToken();
}

/**
 * Tries a token with a call that needs one, and keeps it only if the server accepts it. Throws what the call threw, so the
 * form can say why.
 */
export async function trySignIn(token: string, check: () => Promise<unknown>): Promise<void> {
  const before = probe;
  probe = token;
  try {
    await check();
  } catch (e) {
    probe = before;
    throw e;
  }
  probe = before;
  storeToken(token);
}

/**
 * The sign-in link the server prints ends in `#token=<value>`. Keep the token and take it out of the address bar at once, so
 * it is not left in history, a screenshot or a copied link. A fragment is never sent to a server.
 */
export function adoptTokenFromUrl(): boolean {
  const hash = window.location.hash;
  if (!hash.includes('token=')) return false;
  const params = new URLSearchParams(hash.replace(/^#\??/, ''));
  const token = params.get('token')?.trim();
  if (!token) return false;
  params.delete('token');
  const rest = params.toString();
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ''}`,
  );
  storeToken(token);
  return true;
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  window.addEventListener('storage', cb);
  return () => {
    listeners.delete(cb);
    window.removeEventListener('storage', cb);
  };
};

const snapshot = () => `${read() ?? ''}|${session?.csrfToken ?? ''}|${signInAvailable}`;

/** Whether there is a token or a session, whether the last one was refused, and whether sign-in is offered. */
export function useAuth(): {
  signedIn: boolean;
  refused: boolean;
  expired: boolean;
  signInAvailable: boolean;
} {
  useSyncExternalStore(subscribe, snapshot, () => '');
  return {
    signedIn: !!read() || !!session,
    refused: notice === 'refused',
    expired: notice === 'expired',
    signInAvailable,
  };
}

const onError = (e: unknown) => {
  if (e instanceof ApiError && e.status === 401) refuseToken();
};

/** Query and mutation caches that send the person to the sign-in screen when any request answers 401. */
export const authCaches = () => ({
  queryCache: new QueryCache({ onError }),
  mutationCache: new MutationCache({ onError }),
});
