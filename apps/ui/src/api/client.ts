import { createClient } from '@kramahq/sdk';
import { currentToken } from './auth';

/** Where the API lives. Same origin by default: the dev server proxies `/api` to the mock or a real server. */
export const API_BASE: string = import.meta.env.VITE_KRAMA_API ?? '/api/v1';

/** Adds the current token to every request, including each reconnect of the event stream. */
const withToken: typeof fetch = (input, init) => {
  const token = currentToken();
  if (!token) return fetch(input, init);
  const headers = new Headers(init?.headers);
  headers.set('authorization', `Bearer ${token}`);
  return fetch(input, { ...init, headers });
};

export const api = createClient({ baseUrl: API_BASE, fetch: withToken });
