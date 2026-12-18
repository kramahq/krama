import type { ClientRequest, IncomingMessage } from 'node:http';
import type { Agent } from 'node:http';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { ConnectTarget, Connector, Transport } from '@kramahq/runner-link';
import { WebSocket } from 'ws';
import { parseProxyUrl, proxyFor, stripCredentials } from './proxy.js';
import { certificateAuthorities, type CaOptions } from './tls.js';
import { webSocketTransport, type WebSocketTransportOptions } from './transport.js';

/** Why a connection could not be made, in words a person can act on. */
export class WebSocketConnectError extends Error {
  override name = 'WebSocketConnectError';
  constructor(
    message: string,
    readonly details: {
      /** The HTTP status the server (or the proxy) answered the upgrade with. */
      status?: number;
      /** Waiting before another attempt is pointless until this long has passed (`Retry-After`). */
      retryAfterMs?: number;
      /** The system error code (`ECONNREFUSED`, `CERT_HAS_EXPIRED`, ...). */
      code?: string;
      /** Where the attempt went: the proxy when there is one. */
      via?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
  }
  get status(): number | undefined {
    return this.details.status;
  }
  /**
   * False when trying again cannot help without a change by a person: the credential was refused, the address does not
   * exist or the certificate is not trusted.
   */
  get retryable(): boolean {
    const s = this.details.status;
    if (s !== undefined && [400, 401, 403, 404, 405, 426].includes(s)) return false;
    const c = this.details.code ?? '';
    return !/^(CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT|HOSTNAME_MISMATCH|ERR_SSL)/.test(
      c,
    );
  }
}

export interface WebSocketConnectorOptions extends CaOptions {
  /** `wss://host/path`. `ws://` is accepted only for a loopback host (development) unless `allowInsecure`. */
  url: string | URL;
  /**
   * Request headers for each attempt (`Authorization`, ...), or a function that makes them, so a credential that expires
   * is made again for each connection. The function is told the address of this attempt (a proof names it).
   */
  headers?:
    | Record<string, string>
    | ((target: {
        url: URL;
        method: 'GET';
      }) => Record<string, string> | Promise<Record<string, string>>);
  /**
   * The proxy for this connection: an `http://` or `https://` address (HTTP CONNECT), or `false` for none. Default: from
   * `HTTPS_PROXY` (`HTTP_PROXY` for `ws:`), `ALL_PROXY` and `NO_PROXY` in `env`.
   */
  proxy?: string | false;
  env?: NodeJS.ProcessEnv;
  /** Allow `ws://` to a host that is not loopback. Off by default: a runner's token must not cross a network in clear. */
  allowInsecure?: boolean;
  /** How long to wait for the connection, the proxy tunnel, TLS and the upgrade together. Default 15 s. */
  connectTimeoutMs?: number;
  /** Largest message accepted from the control plane, in bytes. Default 1 MiB plus headroom for the frame envelope. */
  maxPayloadBytes?: number;
  keepAlive?: WebSocketTransportOptions['keepAlive'];
  /** Told why each attempt failed (the link retries by itself, so this is for showing the person what is wrong). */
  onError?: (error: WebSocketConnectError) => void;
  /** Sent as `User-Agent`. */
  userAgent?: string;
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
/** The link's frame limit (1 MiB) and room for the WebSocket message around one frame. */
export const DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024 + 64 * 1024;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * The runner's connector (ADR-0035): each call opens a new outbound WebSocket and resolves with it as a `Transport` once
 * the upgrade succeeded. It rejects with a `WebSocketConnectError` when it cannot; the runner link retries with backoff
 * and resumes its session. Nothing here listens for connections.
 *
 * Certificates are always checked: there is no option to turn that off. A private authority is added with `ca` or
 * `caFile`, or by Node's own `NODE_EXTRA_CA_CERTS`.
 */
export function webSocketConnector(options: WebSocketConnectorOptions): Connector {
  const url = new URL(options.url);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:')
    throw new Error(`The server address must start with wss:// (got ${url.protocol}//)`);
  if (url.protocol === 'ws:' && !options.allowInsecure && !LOOPBACK.has(url.hostname))
    throw new Error(
      `Refusing ws:// to ${url.hostname}: use wss://, or allow it explicitly for a test network`,
    );

  const env = options.env ?? process.env;
  const home = route(url);

  /** The proxy, authorities and agent for one address. */
  function route(u: URL) {
    const proxyUrl =
      options.proxy === false
        ? undefined
        : options.proxy
          ? parseProxyUrl(options.proxy)
          : proxyFor(u, env);
    const ca = u.protocol === 'wss:' ? certificateAuthorities(options, env) : undefined;
    return {
      url: u,
      proxyUrl,
      ca,
      via: proxyUrl ? `proxy ${stripCredentials(proxyUrl.href)}` : undefined,
      agent: proxyUrl
        ? (new HttpsProxyAgent(proxyUrl, ca ? { ca } : {}) as unknown as Agent)
        : undefined,
    };
  }

  return async (target?: ConnectTarget): Promise<Transport> => {
    // Another address of the same service (a rescue `retry_at` the link accepted): held to the same rules as the first.
    let r = home;
    if (target && target.url.href !== url.href) {
      const t = new URL(target.url);
      if (t.protocol === 'https:') t.protocol = 'wss:';
      if (t.protocol === 'http:') t.protocol = 'ws:';
      if (
        (t.protocol !== 'wss:' && t.protocol !== 'ws:') ||
        (url.protocol === 'wss:' && t.protocol !== 'wss:') ||
        (t.protocol === 'ws:' && !options.allowInsecure && !LOOPBACK.has(t.hostname))
      )
        throw new WebSocketConnectError(`Refusing to connect to ${t.host}: not a secure address`);
      r = route(t);
    }
    const { proxyUrl, ca, via, agent } = r;
    const extra =
      typeof options.headers === 'function'
        ? await options.headers({ url: r.url, method: 'GET' })
        : options.headers;
    try {
      return await open();
    } catch (e) {
      const error = e instanceof WebSocketConnectError ? e : fail(e);
      options.onError?.(error);
      throw error;
    }

    function open(): Promise<Transport> {
      return new Promise<Transport>((resolve, reject) => {
        const ws = new WebSocket(r.url, {
          headers: {
            ...(options.userAgent ? { 'user-agent': options.userAgent } : {}),
            ...(extra ?? {}),
          },
          handshakeTimeout: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
          maxPayload: options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
          ...(agent ? { agent } : {}),
          ...(ca ? { ca } : {}),
        });
        let settled = false;
        const settle = (f: () => void) => {
          if (settled) return;
          settled = true;
          f();
        };
        ws.once('open', () =>
          settle(() => resolve(webSocketTransport(ws, { keepAlive: options.keepAlive }))),
        );
        // Answered without an upgrade: refused, not found, rate limited, or a proxy that said no.
        ws.once('unexpected-response', (req: ClientRequest, res: IncomingMessage) => {
          const retryAfter = Number(res.headers['retry-after']);
          const status = res.statusCode ?? 0;
          settle(() =>
            reject(
              new WebSocketConnectError(
                `${proxyUrl && status === 407 ? 'The proxy' : 'The server'} refused the connection: ${status} ${res.statusMessage ?? ''}`.trim(),
                {
                  status,
                  ...(Number.isFinite(retryAfter) ? { retryAfterMs: retryAfter * 1000 } : {}),
                  ...(via ? { via } : {}),
                },
              ),
            ),
          );
          res.resume();
          req.destroy();
        });
        ws.once('error', (e) => settle(() => reject(fail(e))));
        ws.once('close', () => settle(() => reject(fail(new Error('closed before it opened')))));
      });
    }

    function fail(e: unknown): WebSocketConnectError {
      return failure(e, r);
    }
  };

  function failure(e: unknown, r: ReturnType<typeof route>): WebSocketConnectError {
    const { via, url } = r;
    const err = e as NodeJS.ErrnoException;
    const code = err.code;
    const to = via ?? url.host;
    let message: string;
    if (code === 'ECONNREFUSED') message = `Cannot connect to ${to}: connection refused`;
    else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
      message = `Cannot find ${to}: the name does not resolve`;
    else if (code === 'ETIMEDOUT' || /timed out/i.test(err.message ?? ''))
      message = `Cannot connect to ${to}: timed out`;
    else if (code && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME/.test(code))
      message = `The certificate of ${url.host} is not trusted (${code}). Give the runner your organisation's CA file.`;
    else message = `Cannot connect to ${to}: ${err.message ?? String(e)}`;
    return new WebSocketConnectError(message, {
      ...(code ? { code } : {}),
      ...(via ? { via } : {}),
      cause: e,
    });
  }
}
