import { Link, type ErrorComponentProps } from '@tanstack/react-router';
import { ApiError } from '@kramahq/sdk';
import { CloudOff, SearchX, TriangleAlert } from 'lucide-react';
import { Button, EmptyState, Page, buttonStyle } from '@/components/ui/primitives';

export function NotFound() {
  return (
    <Page className="min-h-[60vh] justify-center">
      <EmptyState
        icon={<SearchX aria-hidden />}
        title="That page does not exist"
        action={
          <>
            <Link to="/" className={buttonStyle({ variant: 'primary' })}>
              Go to Home
            </Link>
            <Link to="/runs" className={buttonStyle()}>
              See runs
            </Link>
          </>
        }
      >
        The link may be old, or the item may have been removed
      </EmptyState>
    </Page>
  );
}

/** What a screen shows when its data could not be loaded: says what happened and offers a retry. */
export function LoadError({ error, retry }: { error: unknown; retry?: () => void }) {
  const api = error instanceof ApiError ? error : undefined;
  const unreachable = api?.status === 0;
  return (
    <EmptyState
      icon={unreachable ? <CloudOff aria-hidden /> : <TriangleAlert aria-hidden />}
      title={
        unreachable
          ? 'Cannot reach the Krama server'
          : api?.status === 404
            ? 'Not found'
            : 'Something went wrong'
      }
      {...(retry
        ? {
            action: (
              <Button variant="secondary" onClick={retry}>
                Try again
              </Button>
            ),
          }
        : {})}
    >
      {unreachable ? (
        'Check that the server is running. This page will keep trying and recover on its own.'
      ) : (
        <>
          {api?.message ?? (error instanceof Error ? error.message : 'Unknown error')}
          {api?.traceId && (
            <span className="mt-1 block text-ink3">
              Trace <span className="measured text-xs">{api.traceId}</span>
            </span>
          )}
        </>
      )}
    </EmptyState>
  );
}

export function RouteError({ error, reset }: ErrorComponentProps) {
  return (
    <Page className="min-h-[60vh] justify-center">
      <LoadError error={error} retry={reset} />
    </Page>
  );
}
