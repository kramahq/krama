import type { RescueEntry } from '@kramahq/runner-link';
import type { RescueReason } from '@kramahq/runner-protocol';

/**
 * What the web app shows of a runner that reaches the service only through the rescue channel (feature `rescue`):
 * it is alive, it cannot keep a WebSocket, and here is what usually causes that. Two levels: `hint` is one sentence for
 * anyone; `reason`, `attempts` and the times are the detail an administrator needs.
 */
export interface RunnerFallback {
  /** When it started reaching the service this way (ISO). */
  since: string;
  /** Its last poll (ISO). */
  lastPollAt: string;
  reason: RescueReason;
  /** Attempts to open the WebSocket that failed in a row, as the runner counted them. */
  attempts: number;
  /** What usually causes it, for a person. */
  hint: string;
}

const HINTS: Record<RescueReason, string> = {
  ws_refused:
    'Something between this machine and Krama refuses WebSocket connections: usually a proxy or firewall that does not pass the Upgrade header. Ask for WebSockets to be allowed to this address.',
  ws_timeout:
    'The WebSocket connection does not complete in time: usually a firewall that drops it silently, or a proxy that holds it.',
  ws_closed:
    'The WebSocket opens and is cut soon after: usually a proxy or load balancer with a short idle timeout, or one that does not support WebSockets.',
  tls_failed:
    'The connection is intercepted: the certificate is not trusted. A TLS-inspecting proxy needs its certificate authority given to the runner, or this address exempted from inspection.',
  proxy_error:
    'The proxy this machine is set to use refuses or fails the connection. Check the proxy address and whether it allows connections to Krama.',
  unknown:
    'The WebSocket connection fails for a reason the runner could not tell. A proxy, firewall or network filter is the usual cause.',
};

/** The one sentence a person sees for a reason. */
export const rescueHint = (reason: RescueReason): string => HINTS[reason];

/** The view of a desk entry. */
export const fallbackOf = (e: RescueEntry): RunnerFallback => ({
  since: e.since,
  lastPollAt: e.lastPollAt,
  reason: e.reason,
  attempts: e.attempts,
  hint: rescueHint(e.reason),
});
