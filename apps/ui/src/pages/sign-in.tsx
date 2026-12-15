import { ApiError } from '@kramahq/sdk';
import { useState, type FormEvent } from 'react';
import { trySignIn } from '@/api/auth';
import { api } from '@/api/client';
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

/** Shown instead of the app when there is no token, or the server refused the one we had. */
export function SignInPage({ refused }: { refused: boolean }) {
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
        <Card className="p-6">
          <h1 className="m-0 font-serif text-[28px] leading-tight font-normal">Sign in</h1>
          <p className="mt-2 mb-0 text-ink2">
            Krama needs the access token of this server. <code>krama serve</code> prints a sign-in
            link, and the token is in the <code>token</code> file in the Krama home folder.
          </p>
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
