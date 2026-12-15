import { createClient } from '@kramahq/sdk';
import { currentOrg, currentToken, sessionHeaders } from './auth';

/** Where the API lives. Same origin by default: the dev server proxies `/api` to the mock or a real server. */
export const API_BASE: string = import.meta.env.VITE_KRAMA_API ?? '/api/v1';

/**
 * Adds the current token to every request, including each reconnect of the event stream. Without one, the request goes
 * with the session cookie (sent by the browser, same origin only), the session's CSRF token and the organisation chosen
 * in the switcher.
 */
const withToken: typeof fetch = (input, init) => {
  const token = currentToken();
  // The switcher is for people signed in with a provider; the static token stands for one organisation.
  const org = token ? undefined : currentOrg();
  const extra: Record<string, string> = token
    ? { authorization: `Bearer ${token}` }
    : sessionHeaders(init?.method ?? 'GET');
  if (org) extra['x-krama-org'] = org;
  if (!Object.keys(extra).length) return fetch(input, init);
  const headers = new Headers(init?.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return fetch(input, { ...init, headers });
};

export const api = createClient({ baseUrl: API_BASE, fetch: withToken });
