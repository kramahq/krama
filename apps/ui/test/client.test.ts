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
});
