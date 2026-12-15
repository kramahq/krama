import type { Transport } from '@kramahq/runner-link';
import type { RawData, WebSocket } from 'ws';

export interface WebSocketTransportOptions {
  /**
   * Keep-alive: a WebSocket ping every `intervalMs`, and the socket is cut when nothing (a message or a pong) arrived for
   * `timeoutMs`. Pings keep idle connections open through proxies and load balancers and find dead ones sooner than TCP
   * does. `false` turns it off. Default 20 s and 60 s.
   */
  keepAlive?: { intervalMs?: number; timeoutMs?: number } | false;
  /** After `close`, how long to wait for the peer's close before dropping the socket. Default 5 s. */
  closeTimeoutMs?: number;
}

export const DEFAULT_PING_INTERVAL_MS = 20_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/** WebSocket close reasons are at most 123 bytes. */
const clip = (text: string): string => {
  const bytes = Buffer.from(text, 'utf8');
  return bytes.length <= 123
    ? text
    : bytes
        .subarray(0, 120)
        .toString('utf8')
        .replace(/\uFFFD$/, '') + '...';
};

const CODE_TEXT: Record<number, string> = {
  1000: 'closed',
  1001: 'going away',
  1002: 'protocol error',
  1003: 'unsupported data',
  1005: 'closed without a status',
  1006: 'connection lost',
  1008: 'policy violation',
  1009: 'message too big',
  1011: 'server error',
  1012: 'server restarting',
  1013: 'try again later',
};

/** Why a socket ended, in words: the peer's reason when it gave one, else the close code. */
export function describeClose(code: number, reason: string, error?: Error): string {
  const text = reason || CODE_TEXT[code] || `code ${code}`;
  const detail = error && error.message !== text ? `: ${error.message}` : '';
  return code === 1000 && !error ? text : `${text} (${code})${detail}`;
}

/**
 * An open `ws` socket as a link `Transport`: text frames only, one link frame per message.
 *
 * - A message that arrives before a listener is added is kept and delivered to the first listener.
 * - A binary message is a protocol violation: the socket is closed with 1003.
 * - Close and error both end in one `onClose` call, with a reason that says which (including the peer's close reason).
 * - `close` is graceful (a WebSocket close handshake); the socket is dropped if the peer does not answer.
 * - A listener that throws does not stop the others or the socket: the error is rethrown asynchronously.
 */
export function webSocketTransport(
  ws: WebSocket,
  options: WebSocketTransportOptions = {},
): Transport {
  const messages = new Set<(text: string) => void>();
  const closes = new Set<(reason: string | undefined) => void>();
  const early: string[] = [];
  let finished: string | undefined;
  let closing = false;
  let lastError: Error | undefined;
  let lastSeen = Date.now();
  let closeTimer: NodeJS.Timeout | undefined;
  let pingTimer: NodeJS.Timeout | undefined;

  const safely = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      queueMicrotask(() => {
        throw e;
      });
    }
  };

  const keep = options.keepAlive === false ? undefined : (options.keepAlive ?? {});
  if (keep) {
    const interval = keep.intervalMs ?? DEFAULT_PING_INTERVAL_MS;
    const timeout = keep.timeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    pingTimer = setInterval(() => {
      if (Date.now() - lastSeen > timeout) {
        lastError = new Error('no answer to keep-alive pings');
        ws.terminate();
      } else if (ws.readyState === ws.OPEN) ws.ping();
    }, interval);
    pingTimer.unref();
  }
  ws.on('pong', () => (lastSeen = Date.now()));
  ws.on('ping', () => (lastSeen = Date.now()));

  const deliver = (text: string) => {
    for (const fn of [...messages]) safely(() => fn(text));
  };

  ws.on('message', (data: RawData, isBinary: boolean) => {
    lastSeen = Date.now();
    if (isBinary) {
      closeWith(1003, 'only text messages are supported');
      return;
    }
    const text = Array.isArray(data)
      ? Buffer.concat(data).toString('utf8')
      : Buffer.from(data as ArrayBuffer).toString('utf8');
    if (messages.size === 0) early.push(text);
    else deliver(text);
  });
  ws.on('error', (e: Error) => {
    lastError = e;
  });
  ws.on('close', (code: number, reason: Buffer) => {
    if (pingTimer) clearInterval(pingTimer);
    if (closeTimer) clearTimeout(closeTimer);
    finished = describeClose(code, reason.toString('utf8'), lastError);
    for (const fn of [...closes]) safely(() => fn(finished));
  });

  function closeWith(code: number, reason: string): void {
    if (closing || ws.readyState >= ws.CLOSING) return;
    closing = true;
    try {
      ws.close(code, clip(reason));
    } catch {
      ws.terminate();
      return;
    }
    closeTimer = setTimeout(() => ws.terminate(), options.closeTimeoutMs ?? 5000);
    closeTimer.unref();
  }

  return {
    get open() {
      return !closing && ws.readyState === ws.OPEN;
    },
    send(text: string) {
      if (closing || ws.readyState !== ws.OPEN) return;
      // A failed send means the socket is gone; its close event follows and ends the link's connection.
      ws.send(text, (err) => {
        if (err) {
          lastError = err;
          ws.terminate();
        }
      });
    },
    close(reason?: string) {
      closeWith(1000, reason ?? 'closed');
    },
    onMessage(listener) {
      messages.add(listener);
      if (early.length) {
        const queued = early.splice(0);
        queueMicrotask(() => {
          for (const t of queued) safely(() => listener(t));
        });
      }
      return () => messages.delete(listener);
    },
    onClose(listener) {
      closes.add(listener);
      if (finished !== undefined) queueMicrotask(() => safely(() => listener(finished)));
      return () => closes.delete(listener);
    },
  };
}
