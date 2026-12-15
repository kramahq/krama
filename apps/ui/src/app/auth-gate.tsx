import { useQueryClient } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { adoptSession, adoptTokenFromUrl, useAuth } from '@/api/auth';
import { fetchSession } from '@/api/session';
import { SignInPage } from '@/pages/sign-in';

/**
 * The app when there is a token, the sign-in screen when there is not. Nothing of the app (the live connection, its
 * queries) runs behind the sign-in screen, and what it fetched under a token is dropped when that token goes.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const { signedIn, refused, expired, signInAvailable } = useAuth();
  const qc = useQueryClient();

  // Without a token, ask whether this browser has a sign-in session (its cookie is HttpOnly, so only the server knows),
  // and whether sign-in with an identity provider is offered at all.
  useEffect(() => {
    if (signedIn) return;
    let live = true;
    fetchSession()
      .then((s) => live && adoptSession(s))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [signedIn]);

  useEffect(() => {
    if (!signedIn) qc.clear();
  }, [signedIn, qc]);

  // Following the sign-in link in a tab that is already open changes only the fragment, so look again when it does.
  useEffect(() => {
    const onHash = () => void adoptTokenFromUrl();
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return signedIn ? (
    <>{children}</>
  ) : (
    <SignInPage refused={refused} expired={expired} signInAvailable={signInAvailable} />
  );
}
