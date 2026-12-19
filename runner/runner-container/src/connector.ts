import type { Connector, RunnerRescueOptions } from '@kramahq/runner-link';
import { rescueUrlFor } from '@kramahq/runner-protocol';
import { rescuePoller, rescueReason, webSocketConnector } from '@kramahq/runner-ws';

/** What a connector needs to dial the control plane. The token goes in a header, never in the URL. */
export interface DialOptions {
  url: string;
  /** The join token. Treat it as a secret. */
  token: string;
  runnerId: string;
  /** Allow `ws://` to a host that is not loopback (a sandbox reaching its host over the container network). */
  allowInsecure?: boolean;
  /** Told why an attempt failed (the message holds neither the token nor the address's credentials). */
  onError?: (message: string) => void;
}

/** Builds the connector the runner link dials with. Injected, so tests and other transports can replace it. */
export type ConnectorFactory = (options: DialOptions) => Connector;

/**
 * The default connector: the WebSocket connector of `@kramahq/runner-ws`, presenting the join token as the bearer
 * credential of the upgrade request (`GET /api/v1/runners/connect`). Certificates are always checked.
 */
export const defaultConnectorFactory: ConnectorFactory = (o) =>
  webSocketConnector({
    url: o.url,
    headers: { authorization: `Bearer ${o.token}` },
    ...(o.allowInsecure ? { allowInsecure: true } : {}),
    userAgent: 'krama-runner-container',
    ...(o.onError ? { onError: (e) => o.onError!(e.message) } : {}),
  });

/** Builds the rescue channel the runner link polls when its WebSocket is blocked (feature `rescue`). Injected, as above. */
export type RescueFactory = (options: DialOptions) => RunnerRescueOptions;

/**
 * The default rescue channel: an HTTPS long poll to `POST /api/v1/runners/rescue`, presenting the join token like the
 * connection request. A sandbox whose WebSocket is blocked (an egress proxy) is then listed as reaching the service
 * through the fallback, with the reason, instead of only failing to start. The poll carries no frame and no secret in its
 * body; the token is checked there and not used up.
 */
export const defaultRescueFactory: RescueFactory = (o) => ({
  poll: rescuePoller({
    url: rescueUrlFor(o.url),
    headers: () => ({ authorization: `Bearer ${o.token}` }),
    ...(o.allowInsecure ? { allowInsecure: true } : {}),
    userAgent: 'krama-runner-container',
  }),
  classify: rescueReason,
  home: o.url,
});
