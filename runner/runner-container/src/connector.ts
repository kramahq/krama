import type { Connector } from '@kramahq/runner-link';

/** What a connector needs to dial the control plane. The token goes in a header or the first message, never in the URL. */
export interface DialOptions {
  url: string;
  /** The join token. Treat it as a secret. */
  token: string;
  runnerId: string;
}

/** Builds the connector the runner link dials with. Injected, so the transport can change without changing the runner. */
export type ConnectorFactory = (options: DialOptions) => Connector;

export class TransportUnavailableError extends Error {
  override name = 'TransportUnavailableError';
}

/**
 * The default factory uses the WebSocket connector of `@kramahq/runner-link` when this build has one (M13.3a), called as
 * `webSocketConnector({ url, token, runnerId })`. It is looked up by name so that the runner builds and its tests run
 * before that transport lands; without it, starting the runner fails at once with a message that says what is missing.
 */
const MISSING =
  'This build of @kramahq/runner-link has no WebSocket connector yet (M13.3a). A hosted runner cannot dial a control plane on another host until it does.';

/** Throws `TransportUnavailableError` when the default factory has nothing to dial with. */
export async function assertDefaultTransport(): Promise<void> {
  const link = (await import('@kramahq/runner-link')) as Record<string, unknown>;
  if (typeof link['webSocketConnector'] !== 'function')
    throw new TransportUnavailableError(MISSING);
}

export const defaultConnectorFactory: ConnectorFactory = (options) => {
  let cached: Connector | undefined;
  return async () => {
    if (!cached) {
      const link = (await import('@kramahq/runner-link')) as Record<string, unknown>;
      const make = link['webSocketConnector'];
      if (typeof make !== 'function') throw new TransportUnavailableError(MISSING);
      cached = (make as (o: DialOptions) => Connector)(options);
    }
    return cached();
  };
};
