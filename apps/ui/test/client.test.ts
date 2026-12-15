import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real client here (the page tests replace it): what matters is the header each request carries.
describe('the API client', () => {
  const fetchSpy = vi.fn();
  beforeEach(() => {
    localStorage.clear();
    fetchSpy.mockReset();
    fetchSpy.mockImplementation(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => vi.unstubAllGlobals());

  const sentAuth = () => new Headers(fetchSpy.mock.calls.at(-1)![1].headers).get('authorization');

  it('sends the token that is stored when the request is made, so a sign-in or sign-out needs no new client', async () => {
    const { api } = await import('@/api/client');
    await api.me();
    expect(sentAuth()).toBeNull();
    localStorage.setItem('krama.token', 'first');
    await api.me();
    expect(sentAuth()).toBe('Bearer first');
    localStorage.setItem('krama.token', 'second');
    await api.me();
    expect(sentAuth()).toBe('Bearer second');
    localStorage.removeItem('krama.token');
    await api.me();
    expect(sentAuth()).toBeNull();
  });

  it('with a sign-in session, sends no token but the CSRF token on changes and the chosen organisation', async () => {
    const { api } = await import('@/api/client');
    const { adoptSession, chooseOrg } = await import('@/api/auth');
    const sent = () => new Headers(fetchSpy.mock.calls.at(-1)![1]?.headers);
    adoptSession({
      authenticated: true,
      method: 'session',
      csrfToken: 'c1',
      signInAvailable: true,
    });
    chooseOrg('org_acme');
    await api.me();
    expect(sent().get('authorization')).toBeNull();
    expect(sent().get('x-krama-csrf')).toBeNull();
    expect(sent().get('x-krama-org')).toBe('org_acme');
    await api.runs.pause('run_1');
    expect(sent().get('x-krama-csrf')).toBe('c1');
    // The static token stands for one organisation, so the choice is not sent with it.
    localStorage.setItem('krama.token', 'tok');
    await api.me();
    expect(sent().get('authorization')).toBe('Bearer tok');
    expect(sent().get('x-krama-org')).toBeNull();
    adoptSession({ authenticated: false });
  });
});
