import { Input } from '@/components/ui/base/input';
import { ApiError } from '@kramahq/sdk';
import { useState, type FormEvent } from 'react';
import { trySignIn } from '@/api/auth';
import { api } from '@/api/client';
import { signInUrl } from '@/api/session';
import { Button, Field, Notice } from '@/components/ui/primitives';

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

/** Where to come back to after the identity provider: the whole address, less a sign-in error from the last try. */
function returnAddress(): string {
  const params = new URLSearchParams(window.location.search);
  params.delete('signInError');
  const search = params.toString();
  return `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`;
}

const CARD = 'flex flex-col gap-4 panel p-5';

/** Signing in with the organisation's identity provider: the browser goes there and comes back with a session cookie. */
function ProviderSignIn({ failed }: { failed: string | undefined }) {
  const [email, setEmail] = useState('');
  function submit(e: FormEvent) {
    e.preventDefault();
    const value = email.trim();
    if (!value) return;
    window.location.assign(signInUrl(value, returnAddress()));
  }
  return (
    <section className={CARD}>
      <h2 className="m-0 text-base font-medium">Sign in with your organisation</h2>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <Field label="Work email" htmlFor="sign-in-email" error={failed}>
          <Input
            id="sign-in-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoFocus
            autoComplete="email"
            placeholder="you@example.com"
            className="w-full"
            aria-describedby={failed ? 'sign-in-email-error' : undefined}
          />
        </Field>
        <Button
          type="submit"
          variant="primary"
          size="lg"
          disabled={!email.trim()}
          className="w-full"
        >
          Continue
        </Button>
        {!email.trim() && (
          <p className="m-0 -mt-2 text-center text-[13px] text-ink3">
            Enter your work email to continue
          </p>
        )}
      </form>
    </section>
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
  // One alert at a time: a fresh token error replaces what the provider said about the last attempt.
  const failed = signInAvailable && !error ? providerError() : undefined;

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
    <main className="min-h-dvh text-ink">
      <div className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-6 px-4 py-10">
        <div className="flex flex-col gap-5">
          <div className="flex items-center gap-2.5">
            <span
              className="grid size-7 shrink-0 place-items-center rounded-lg bg-ink text-bg"
              aria-hidden
            >
              <svg
                viewBox="0 0 32 32"
                className="size-4"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M10 8v16M10 16l9-8M10 16l9 8" />
              </svg>
            </span>
            <span className="text-[17px] font-semibold tracking-[-0.02em]">Krama</span>
          </div>
          <h1 className="m-0 text-2xl leading-8 font-medium tracking-[-0.02em]">Sign in</h1>
        </div>

        {expired && !error && <Notice>Your session ended, so you were signed out.</Notice>}
        {refused && !error && (
          <Notice>The server did not accept the saved token, so you were signed out.</Notice>
        )}

        {signInAvailable && <ProviderSignIn failed={failed} />}

        <section className={CARD}>
          {signInAvailable && <h2 className="m-0 text-base font-medium">Use an access token</h2>}
          <p className="m-0 text-[13px] text-ink2">
            Krama needs the access token of this server.{' '}
            <code className="measured">krama serve</code> prints a sign-in link, and the token is in
            the <code className="measured">token</code> file in the Krama home folder.
          </p>
          <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4" noValidate>
            <Field label="Access token" htmlFor="sign-in-token" error={error}>
              <Input
                id="sign-in-token"
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                autoFocus={!signInAvailable}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? 'sign-in-token-error' : undefined}
                className="measured w-full"
              />
            </Field>
            <Button
              type="submit"
              variant={signInAvailable ? 'secondary' : 'primary'}
              size="lg"
              busy={busy}
              disabled={!token.trim()}
              className="w-full"
            >
              Sign in
            </Button>
            {!token.trim() && (
              <p className="m-0 -mt-2 text-center text-[13px] text-ink3">
                Paste the access token to sign in
              </p>
            )}
          </form>
        </section>
      </div>
    </main>
  );
}
