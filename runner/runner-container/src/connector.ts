import type { Connector } from '@kramahq/runner-link';
import { webSocketConnector } from '@kramahq/runner-ws';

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
