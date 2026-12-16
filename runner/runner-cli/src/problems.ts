import { OAuthError, RunnerRevokedError } from '@kramahq/runner-identity';
import { WebSocketConnectError } from '@kramahq/runner-ws';

export const CLOCK_HINT =
  "Check this computer's clock: sign-in proofs are only good for a few minutes, so a clock that is wrong by more than that is refused.";

const STALE =
  /(dpop|proof|assertion|iat|exp(ired)?|too old|in the future|clock|skew|not yet valid)/i;

/** Whether an error looks like a proof that was out of date, which a wrong clock causes. */
export function looksStale(e: unknown): boolean {
  if (e instanceof OAuthError)
    return (
      e.error === 'invalid_dpop_proof' ||
      (e.error !== 'invalid_client' && STALE.test(e.description ?? ''))
    );
  return false;
}

/** What went wrong with the sign-in or the connection, and what to do, in plain words. `undefined`: nothing helpful to add. */
export function explainProblem(e: unknown, issuer: string): string | undefined {
  if (e instanceof RunnerRevokedError) return attachAgain(issuer);
  if (looksStale(e)) return `The server did not accept this machine's sign-in proof. ${CLOCK_HINT}`;
  if (e instanceof WebSocketConnectError) {
    switch (e.status) {
      case 401:
        return `The server did not accept this machine's sign-in (401). If this keeps happening: ${CLOCK_HINT}`;
      case 403:
        return 'The server refused this machine (403). An administrator may have blocked it.';
      case 404:
        return `${issuer} does not take runner connections (404). Check the address.`;
      case 429:
        return `The server has too many connections for this machine (429)${e.details.retryAfterMs ? `; trying again in ${Math.round(e.details.retryAfterMs / 1000)} s` : ''}.`;
      default:
        return `${e.message}${e.retryable ? '. Trying again.' : '. This will not get better by itself.'}`;
    }
  }
  return undefined;
}

export const attachAgain = (issuer: string): string =>
  `This machine was removed from Krama, or its key is no longer accepted. Attach it again with: krama runner connect --server ${issuer}`;
