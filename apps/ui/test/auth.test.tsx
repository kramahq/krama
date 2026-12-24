import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adoptTokenFromUrl } from '@/api/auth';
import { apiMock, events, resetApi } from './api-mock';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const unauthorized = () =>
  new ApiError('A valid bearer token is required', 401, {
    type: 'x',
    title: 'Unauthenticated',
    status: 401,
    code: 'unauthenticated',
  });

beforeEach(() => {
  resetApi();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(() => window.history.replaceState(null, '', '/'));

describe('sign-in', () => {
  it('keeps a token from the link’s fragment, takes it out of the address bar, and shows the app', async () => {
    window.history.replaceState(null, '', '/#token=abc123');
    expect(adoptTokenFromUrl()).toBe(true);
    expect(localStorage.getItem('krama.token')).toBe('abc123');
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain('abc123');
    renderApp('/runs');
    expect(await screen.findByRole('heading', { name: 'Runs' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Sign in' })).toBeNull();
  });

  it('leaves an address without a token alone', () => {
    window.history.replaceState(null, '', '/#section');
    expect(adoptTokenFromUrl()).toBe(false);
    expect(window.location.hash).toBe('#section');
  });

  it('shows the sign-in screen, and starts nothing of the app, when there is no token', async () => {
    renderApp('/runs', { token: null });
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.getByText(/token is in the/)).toBeTruthy();
    expect((screen.getByLabelText('Access token') as HTMLInputElement).type).toBe('password');
    expect((screen.getByRole('button', { name: 'Sign in' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(events.open).not.toHaveBeenCalled();
    expect(apiMock.capabilities).not.toHaveBeenCalled();
  });

  it('checks the token with the server, stores it when accepted, and shows the app without a reload', async () => {
    const user = userEvent.setup();
    renderApp('/runs', { token: null });
    await user.type(await screen.findByLabelText('Access token'), ' good-token ');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Runs' })).toBeTruthy();
    expect(apiMock.me).toHaveBeenCalled();
    expect(localStorage.getItem('krama.token')).toBe('good-token');
  });

  it('says so when the token is refused, keeps nothing, and lets you try again', async () => {
    const user = userEvent.setup();
    (apiMock.me as ReturnType<typeof vi.fn>).mockRejectedValueOnce(unauthorized());
    renderApp('/runs', { token: null });
    await user.type(await screen.findByLabelText('Access token'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/was not accepted/);
    expect(localStorage.getItem('krama.token')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();

    await user.clear(screen.getByLabelText('Access token'));
    await user.type(screen.getByLabelText('Access token'), 'right');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Runs' })).toBeTruthy();
    expect(localStorage.getItem('krama.token')).toBe('right');
  });

  it('says when the server cannot be reached', async () => {
    const user = userEvent.setup();
    (apiMock.me as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ApiError('Cannot reach the Krama server at /api/v1', 0),
    );
    renderApp('/runs', { token: null });
    await user.type(await screen.findByLabelText('Access token'), 'x');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Cannot reach the Krama server/);
  });

  it('signs out from the shell and shows the sign-in screen', async () => {
    const user = userEvent.setup();
    renderApp('/runs');
    await user.click(await screen.findByRole('button', { name: 'Your account' }));
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(localStorage.getItem('krama.token')).toBeNull();
  });

  it('goes to the sign-in screen when any request answers 401', async () => {
    ((apiMock.runs as Spies).list as ReturnType<typeof vi.fn>).mockRejectedValue(unauthorized());
    renderApp('/runs');
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.getByText(/did not accept the saved token/)).toBeTruthy();
    await waitFor(() => expect(localStorage.getItem('krama.token')).toBeNull());
  });

  describe('with an identity provider', () => {
    const answer = (body: object) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
      );
    afterEach(async () => {
      vi.unstubAllGlobals();
      (await import('@/api/auth')).adoptSession({ authenticated: false });
    });

    it('offers sign-in with the organisation when the server has a provider', async () => {
      answer({ authenticated: false, signInAvailable: true });
      renderApp('/runs', { token: null });
      expect(
        await screen.findByRole('heading', { name: 'Sign in with your organisation' }),
      ).toBeTruthy();
      expect(screen.getByLabelText('Work email')).toBeTruthy();
      const { signInUrl } = await import('@/api/session');
      expect(signInUrl('ana@example.com', '/runs')).toBe(
        '/api/v1/auth/sign-in?email=ana%40example.com&returnTo=%2Fruns',
      );
    });

    it('says why the provider sign-in failed', async () => {
      answer({ authenticated: false, signInAvailable: true });
      window.history.replaceState(null, '', '/?signInError=domain_not_allowed');
      renderApp('/runs', { token: null });
      expect((await screen.findByRole('alert')).textContent).toMatch(/does not let that address/);
    });

    it('says when the provider did not vouch for the address', async () => {
      answer({ authenticated: false, signInAvailable: true });
      window.history.replaceState(null, '', '/?signInError=email_verification_unknown');
      renderApp('/runs', { token: null });
      expect((await screen.findByRole('alert')).textContent).toMatch(
        /did not say whether that address is verified/,
      );
    });

    it('shows the app to a browser with a session, without any token', async () => {
      answer({ authenticated: true, method: 'session', csrfToken: 'c1', signInAvailable: true });
      renderApp('/runs', { token: null });
      expect(await screen.findByRole('heading', { name: 'Runs' })).toBeTruthy();
      expect(localStorage.getItem('krama.token')).toBeNull();
    });

    it('offers only the token where there is no provider', async () => {
      answer({ authenticated: false, signInAvailable: false });
      renderApp('/runs', { token: null });
      expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
      expect(screen.queryByRole('heading', { name: 'Sign in with your organisation' })).toBeNull();
    });
  });
});
