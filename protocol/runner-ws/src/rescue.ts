import * as http from 'node:http';
import * as https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { RescuePoller, RescueResponse } from '@kramahq/runner-link';
import { RESCUE_HOLD_MS, type RescueReason } from '@kramahq/runner-protocol';
import { WebSocketConnectError } from './connector.js';
import { parseProxyUrl, proxyFor } from './proxy.js';
import { certificateAuthorities, type CaOptions } from './tls.js';

/**
 * The runner's side of the rescue channel over HTTPS (feature `rescue`, PROTOCOL.md section 8.7): one `POST` of the poll
 * to the rescue address, held by the control plane for up to 50 s. It goes the way the WebSocket would (the same proxy
 * and certificate authorities) and is authenticated like the connection request, with headers made for this request.
 */
export interface RescuePollerOptions extends CaOptions {
  /** The rescue address (`rescueUrlFor(connectUrl)`): `https://host/api/v1/runners/rescue`. */
  url: string | URL;
  /**
   * The credential for one request: the runner's `Authorization` and a DPoP proof for `POST` to this address (a proof is
   * single use, so they are made for every poll), or a hosted sandbox's join token.
   */
  headers: (target: {
    url: URL;
    method: 'POST';
  }) => Record<string, string> | Promise<Record<string, string>>;
  /** As for the connector: an `http(s)://` proxy, `false` for none, default from the environment. */
  proxy?: string | false;
  env?: NodeJS.ProcessEnv;
  /** Allow `http://` to a host that is not loopback. Off: a runner's token must not cross a network in clear. */
  allowInsecure?: boolean;
  /** Gives up on one poll after this long. Default the hold plus 15 s. */
  timeoutMs?: number;
  userAgent?: string;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const MAX_ANSWER_BYTES = 16 * 1024;

export function rescuePoller(options: RescuePollerOptions): RescuePoller {
  const url = new URL(options.url);
  if (url.protocol === 'wss:') url.protocol = 'https:';
  if (url.protocol === 'ws:') url.protocol = 'http:';
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error(`The rescue address must start with https:// (got ${url.protocol}//)`);
  if (url.protocol === 'http:' && !options.allowInsecure && !LOOPBACK.has(url.hostname))
    throw new Error(`Refusing http:// to ${url.hostname}: use https://`);
  const env = options.env ?? process.env;
  const proxyUrl =
    options.proxy === false
      ? undefined
      : options.proxy
        ? parseProxyUrl(options.proxy)
        : proxyFor(url, env);
  const ca = url.protocol === 'https:' ? certificateAuthorities(options, env) : undefined;
  const agent = proxyUrl
    ? (new HttpsProxyAgent(proxyUrl, ca ? { ca } : {}) as unknown as http.Agent)
    : undefined;
  const timeoutMs = options.timeoutMs ?? RESCUE_HOLD_MS + 15_000;

  return async (poll, { signal }) => {
    const extra = await options.headers({ url, method: 'POST' });
    const body = JSON.stringify(poll);
    return new Promise<RescueResponse>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).request(
        url,
        {
          method: 'POST',
          headers: {
            ...(options.userAgent ? { 'user-agent': options.userAgent } : {}),
            ...extra,
            'content-type': 'application/json',
            accept: 'application/json',
            'content-length': String(Buffer.byteLength(body)),
          },
          ...(agent ? { agent } : {}),
          ...(ca ? { ca } : {}),
          signal,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > MAX_ANSWER_BYTES) request.destroy(new Error('the answer is too large'));
            else chunks.push(c);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown;
            try {
              parsed = text ? JSON.parse(text) : undefined;
            } catch {
              parsed = undefined;
            }
            resolve({
              status: res.statusCode ?? 0,
              ...(parsed !== undefined ? { body: parsed } : {}),
            });
          });
          res.on('error', reject);
        },
      );
      request.on('timeout', () => request.destroy(new Error('the rescue poll timed out')));
      request.on('error', reject);
      request.end(body);
    });
  };
}

/**
 * Why an attempt to open the WebSocket failed, in the closed list of the rescue channel. Read from what the connector
 * says (`WebSocketConnectError`): a proxy that refused or failed, a certificate that is not trusted (often an inspecting
 * proxy), a refused or answered-without-upgrade request, a timeout, or a socket that closed before it opened.
 */
export function rescueReason(error: unknown): RescueReason {
  if (!(error instanceof WebSocketConnectError)) return 'unknown';
  const { status, code, via } = error.details;
  if (status === 407) return 'proxy_error';
  if (code && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME|ERR_TLS|ERR_SSL|DEPTH_ZERO/.test(code))
    return 'tls_failed';
  if (via && code && /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH/.test(code))
    return 'proxy_error';
  if (status !== undefined) return 'ws_refused';
  if (code === 'ETIMEDOUT' || /timed out/i.test(error.message)) return 'ws_timeout';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return 'ws_refused';
  if (/closed before it opened/i.test(error.message)) return 'ws_closed';
  return 'unknown';
}
