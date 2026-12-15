import { API_BASE } from './client';

/** Asks the server whether this browser has a sign-in session (the cookie is sent by the browser, never read here). */
export async function fetchSession(): Promise<{
  authenticated: boolean;
  method?: string;
  csrfToken?: string;
  signInAvailable?: boolean;
}> {
  const res = await fetch(`${API_BASE}/auth/session`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Ends the sign-in session; the answer may name the provider's end-session address. */
export async function endSession(csrfToken: string): Promise<{ redirectTo?: string }> {
  const res = await fetch(`${API_BASE}/auth/sign-out`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'x-krama-csrf': csrfToken },
  });
  return res.ok ? res.json() : {};
}

/** Where the browser goes to sign in with an identity provider. */
export const signInUrl = (email: string, returnTo: string): string =>
  `${API_BASE}/auth/sign-in?${new URLSearchParams({ email, returnTo })}`;
