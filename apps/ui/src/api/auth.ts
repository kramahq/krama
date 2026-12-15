import { MutationCache, QueryCache } from '@tanstack/react-query';
import { ApiError } from '@kramahq/sdk';
import { useSyncExternalStore } from 'react';

/** Where the access token of this server is kept. */
export const TOKEN_KEY = 'krama.token';

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** The token being tried by the sign-in form, which is not stored until the server accepts it. */
let probe: string | undefined;
/** Why the person is looking at the sign-in screen when they did not ask to sign out. */
let notice: 'refused' | undefined;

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

/** A person chose to sign out. */
export function signOut(): void {
  notice = undefined;
  clearToken();
}

/** The server answered 401: the stored token is no good, so drop it and ask again. */
export function refuseToken(): void {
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

/** Whether there is a token, and whether the last one was refused. */
export function useAuth(): { signedIn: boolean; refused: boolean } {
  const stored = useSyncExternalStore(subscribe, read, () => null);
  return { signedIn: !!stored, refused: notice === 'refused' };
}

const onError = (e: unknown) => {
  if (e instanceof ApiError && e.status === 401) refuseToken();
};

/** Query and mutation caches that send the person to the sign-in screen when any request answers 401. */
export const authCaches = () => ({
  queryCache: new QueryCache({ onError }),
  mutationCache: new MutationCache({ onError }),
});
