import { useQueryClient } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { adoptTokenFromUrl, useAuth } from '@/api/auth';
import { SignInPage } from '@/pages/sign-in';

/**
 * The app when there is a token, the sign-in screen when there is not. Nothing of the app (the live connection, its
 * queries) runs behind the sign-in screen, and what it fetched under a token is dropped when that token goes.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const { signedIn, refused } = useAuth();
  const qc = useQueryClient();

  useEffect(() => {
    if (!signedIn) qc.clear();
  }, [signedIn, qc]);

  // Following the sign-in link in a tab that is already open changes only the fragment, so look again when it does.
  useEffect(() => {
    const onHash = () => void adoptTokenFromUrl();
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return signedIn ? <>{children}</> : <SignInPage refused={refused} />;
}
