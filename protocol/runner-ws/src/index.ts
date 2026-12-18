/**
 * The runner link over a WebSocket (ADR-0035): `webSocketConnector` is the runner's outbound `Connector` (HTTP CONNECT
 * proxies, custom certificate authorities, keep-alive); `webSocketTransport` adapts any open `ws` socket to the link's
 * `Transport`, which the control plane does for each accepted connection.
 */
export * from './connector.js';
export * from './transport.js';
export * from './rescue.js';
export { proxyFor, parseProxyUrl, stripCredentials } from './proxy.js';
export { certificateAuthorities, type CaOptions } from './tls.js';
