import { ApiError } from '@kramahq/sdk';
import { useState, type FormEvent } from 'react';
import { trySignIn } from '@/api/auth';
import { api } from '@/api/client';
import { signInUrl } from '@/api/session';
import { Button, Card } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';

function reason(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 401 || e.status === 403)
      return 'That token was not accepted. Check it and try again.';
    if (e.status === 0) return 'Cannot reach the Krama server. Check that it is running.';
    return e.message;
  }
  return e instanceof Error ? e.message : 'Could not sign in.';
}

/** What the server's `?signInError=` code means, for the person. */
const SIGN_IN_ERRORS: Record<string, string> = {
  no_connection: 'No organisation here signs in people with that address.',
  ambiguous_connection:
    'More than one organisation takes that address. Use your organisation’s own sign-in link.',
  domain_not_allowed: 'Your organisation does not let that address sign in here.',
  email_unverified: 'Your identity provider has not verified that address.',
  email_verification_unknown:
    'Your identity provider did not say whether that address is verified, so this organisation does not accept it. Ask an administrator.',
  email_missing: 'Your identity provider did not share an email address.',
  not_a_member: 'You are not a member of this organisation yet. Ask an administrator.',
  expired: 'The sign-in took too long or was started elsewhere. Try again.',
  provider_unreachable: 'Your identity provider cannot be reached. Try again later.',
  provider_error: 'Your identity provider did not sign you in.',
  invalid_response: 'The answer from your identity provider could not be trusted. Try again.',
};

function providerError(): string | undefined {
  const code = new URLSearchParams(window.location.search).get('signInError');
  return code ? (SIGN_IN_ERRORS[code] ?? 'Could not sign in.') : undefined;
}

/** Signing in with the organisation's identity provider: the browser goes there and comes back with a session cookie. */
function ProviderSignIn() {
  const [email, setEmail] = useState('');
  const failed = providerError();
  function submit(e: FormEvent) {
    e.preventDefault();
    const value = email.trim();
    if (!value) return;
    const here = window.location.pathname === '/' ? '/' : window.location.pathname;
    window.location.assign(signInUrl(value, here));
  }
  return (
    <Card className="p-6">
      <h2 className="m-0 font-serif text-xl font-normal">Sign in with your organisation</h2>
      {failed && (
        <p role="alert" className="mt-2 mb-0 text-sm text-bad">
          {failed}
        </p>
      )}
      <form onSubmit={submit} className="mt-4 flex flex-col gap-4" noValidate>
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Work email</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            className="h-9 rounded-lg border border-line2 bg-raised px-2.5 text-sm"
          />
        </label>
        <Button type="submit" variant="primary" size="lg" disabled={!email.trim()}>
          Continue
        </Button>
      </form>
    </Card>
  );
}

/** Shown instead of the app when there is no token or session, or the server refused the one we had. */
export function SignInPage({
  refused,
  expired = false,
  signInAvailable = false,
}: {
  refused: boolean;
  expired?: boolean;
  signInAvailable?: boolean;
}) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const value = token.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      // The user query needs a token, and the app asks for it anyway, so it is the cheapest honest check.
      await trySignIn(value, () => api.me());
    } catch (err) {
      setError(reason(err));
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-bg p-4 text-ink">
      <div className="flex w-full max-w-md flex-col gap-5">
        <div className="flex items-center gap-2.5 px-1">
          <span className="grid size-8 place-items-center rounded-[8px] bg-ink text-bg" aria-hidden>
            <svg
              viewBox="0 0 32 32"
              className="size-[18px]"
              fill="none"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M10 8v16M10 16l9-8M10 16l9 8" />
            </svg>
          </span>
          <span className="font-serif text-2xl">Krama</span>
        </div>
        {signInAvailable && <ProviderSignIn />}
        <Card className="p-6">
          <h1 className="m-0 font-serif text-[28px] leading-tight font-normal">Sign in</h1>
          <p className="mt-2 mb-0 text-ink2">
            Krama needs the access token of this server. <code>krama serve</code> prints a sign-in
            link, and the token is in the <code>token</code> file in the Krama home folder.
          </p>
          {expired && !error && (
            <p role="status" className="mt-3 mb-0 text-sm text-ink2">
              Your session ended, so you were signed out.
            </p>
          )}
          {refused && !error && (
            <p role="status" className="mt-3 mb-0 text-sm text-ink2">
              The server did not accept the saved token, so you were signed out.
            </p>
          )}
          <form onSubmit={(e) => void submit(e)} className="mt-5 flex flex-col gap-4" noValidate>
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">Access token</span>
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? 'sign-in-error' : undefined}
                className={cn(
                  'h-9 rounded-lg border bg-raised px-2.5 font-mono text-sm',
                  error ? 'border-bad' : 'border-line2',
                )}
              />
            </label>
            {error && (
              <p id="sign-in-error" role="alert" className="m-0 text-sm text-bad">
                {error}
              </p>
            )}
            <Button type="submit" variant="primary" size="lg" busy={busy} disabled={!token.trim()}>
              Sign in
            </Button>
          </form>
        </Card>
      </div>
    </main>
  );
}
