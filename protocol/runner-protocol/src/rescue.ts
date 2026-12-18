import { z } from 'zod';

import { humanMessage, releaseVersion, runnerSessionId, seqPosition } from './common.js';

/**
 * The rescue channel (feature `rescue`, `PROTOCOL.md` section 8.7). A WebSocket is sometimes blocked, stripped or broken
 * by a proxy, an inspection device or a captive network. A runner that cannot establish or keep one makes a small HTTPS
 * long poll to the same service instead, says why, and gets back one directive that helps it onto the WebSocket again.
 *
 * It is not a second transport. A poll carries no frame, no stream, no address and no credential in its body: it is
 * authenticated like the connection request (in the headers) and says only where the runner's session stood and why
 * the WebSocket fails. Carrying frames over polls would be a later feature with rules of its own.
 */

/** Offered by a runner in `hello` and turned on by the control plane in `welcome`. */
export const RESCUE_FEATURE = 'rescue' as const;

/** Where the poll goes, relative to the API base path, beside `RUNNER_CONNECT_PATH`. */
export const RUNNER_RESCUE_PATH = '/runners/rescue' as const;

/** How long the control plane holds a poll before it answers, at most (a recommendation; the answer says its own). */
export const RESCUE_HOLD_MS = 50_000;

/** Why the WebSocket fails, as the runner saw it. A closed list: a new reason is added behind a feature. */
export const RESCUE_REASONS = [
  /** The server or a proxy answered the upgrade with something other than a WebSocket, or refused the connection. */
  'ws_refused',
  /** The connection or the upgrade did not complete in time. */
  'ws_timeout',
  /** The socket opened and was closed before the session settled, or did not stay up. */
  'ws_closed',
  /** TLS failed: an unknown authority, often an inspecting proxy that presents its own certificate. */
  'tls_failed',
  /** The configured proxy refused or failed the tunnel. */
  'proxy_error',
  'unknown',
] as const;
export const rescueReason = z.enum(RESCUE_REASONS);
export type RescueReason = z.infer<typeof rescueReason>;

/** What a runner sends: `POST` to `RUNNER_RESCUE_PATH`, JSON, authenticated like the connection request. */
export const rescuePoll = z.strictObject({
  /** The session it would resume, when it has one. */
  sessionId: runnerSessionId.optional(),
  /** The highest sequence number it received in order in that session. */
  lastReceivedSeq: seqPosition.optional(),
  reason: rescueReason,
  /** Attempts to use the WebSocket that failed in a row. */
  attempts: z.int().nonnegative().max(1_000_000),
  /**
   * The version of the runner program, as `hello` says it, so the control plane can answer `update` to a runner too old
   * to connect. A statement, like `hello`'s.
   */
  runnerVersion: z
    .string()
    .regex(/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/)
    .optional(),
});
export type RescuePoll = z.infer<typeof rescuePoll>;

const delayMs = z
  .int()
  .nonnegative()
  .max(24 * 60 * 60_000);

/**
 * Another address of the same service for the WebSocket (`retry_at`). No credentials, no query and no fragment: nothing
 * in it may carry a secret. The runner uses it only when its origin is the service's own or one its local settings
 * allow; a control plane cannot point a runner at an arbitrary host.
 */
export const rescueTargetUrl = z
  .string()
  .max(2048)
  .refine(
    (s) => {
      try {
        const u = new URL(s);
        return (
          ['wss:', 'https:', 'ws:', 'http:'].includes(u.protocol) &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash
        );
      } catch {
        return false;
      }
    },
    { message: 'must be a ws(s) or http(s) address without credentials, query or fragment' },
  );

/** Why a runner is told to stop: a subset of the close codes, each of which needs a change before trying again. */
export const RESCUE_STOP_REASONS = [
  'revoked',
  'unauthorized',
  'runner_kind_not_allowed',
  'version_unsupported',
] as const;

/** What the runner does next. Exactly one. A closed list: a new directive is added behind a feature. */
export const rescueDirective = z.discriminatedUnion('do', [
  /** Try the WebSocket again after `afterMs` (0: now; the control plane has work, or the block may be gone). */
  z.strictObject({ do: z.literal('retry'), afterMs: delayMs }),
  /** Try the WebSocket at another address of the same service, after `afterMs`. */
  z.strictObject({ do: z.literal('retry_at'), url: rescueTargetUrl, afterMs: delayMs }),
  /** Do not try the WebSocket for `afterMs`, then poll again (the service is busy or draining). */
  z.strictObject({ do: z.literal('wait'), afterMs: delayMs }),
  /** Update to `version` through the runner's own update flow (section 8.1, `update.available`): a version only. */
  z.strictObject({ do: z.literal('update'), version: releaseVersion }),
  /** Stop trying: the runner is not allowed to connect until something changes. */
  z.strictObject({
    do: z.literal('stop'),
    reason: z.enum(RESCUE_STOP_REASONS),
    message: humanMessage.optional(),
  }),
  /** Nothing to say: poll again, and keep trying the WebSocket on the runner's own schedule. */
  z.strictObject({ do: z.literal('none') }),
]);
export type RescueDirective = z.infer<typeof rescueDirective>;
export const RESCUE_DIRECTIVES = rescueDirective.options.map((o) => o.shape.do.value);

/** What the control plane answers a poll with: `200`, JSON. */
export const rescueAnswer = z.strictObject({
  directive: rescueDirective,
  /** How long this control plane holds a poll, so the runner can tell a held poll from a lost one. */
  holdMs: z.int().positive().max(120_000).optional(),
});
export type RescueAnswer = z.infer<typeof rescueAnswer>;

// ---- The gate ----------------------------------------------------------------

/** A rescue message is small by construction. */
export const MAX_RESCUE_BODY_BYTES = 4096;

export type RescueRule =
  | 'schema'
  | 'too_large'
  /** A frame, a stream or a request of the link in the body: the channel carries none in this version. */
  | 'no_frame_in_rescue'
  /** A host, a port or an address beside the one `retry_at` may name. */
  | 'no_arbitrary_target'
  /** A credential in the body: authentication is in the headers, as for the connection request. */
  | 'no_credential_in_rescue';

export interface RescueViolation {
  rule: RescueRule;
  path: string;
  message: string;
}

export type RescueMessageKind = 'poll' | 'answer';
export type RescueCheck<K extends RescueMessageKind> =
  | { ok: true; message: K extends 'poll' ? RescuePoll : RescueAnswer }
  | { ok: false; violations: RescueViolation[] };

const norm = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Keys of the link's frames and HTTP exchanges. */
const FRAME_KEYS = new Set([
  't',
  'seq',
  'ack',
  'stream',
  'streams',
  'frame',
  'frames',
  'method',
  'params',
  'result',
  'event',
  'headers',
  'body',
  'data',
  'requestid',
]);
const TARGET_KEYS = new Set([
  'host',
  'hostname',
  'port',
  'address',
  'url',
  'uri',
  'href',
  'target',
  'endpoint',
  'proxy',
  'origin',
]);
const CREDENTIAL_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'jointoken',
  'bearer',
  'dpop',
  'cookie',
  'setcookie',
  'secret',
  'secretvalue',
  'password',
  'passphrase',
  'credential',
  'credentials',
  'apikey',
  'clientsecret',
  'assertion',
  'clientassertion',
  'privatekey',
]);

/** The one place a URL may appear: the address of a `retry_at` directive. */
const RETRY_AT_URL = 'directive.url';

function scan(value: unknown, kind: RescueMessageKind): RescueViolation[] {
  const out: RescueViolation[] = [];
  const retryAt =
    kind === 'answer' &&
    (value as { directive?: { do?: unknown } } | null)?.directive?.do === 'retry_at';
  const visit = (v: unknown, path: string): void => {
    if (Array.isArray(v)) return v.forEach((item, i) => visit(item, `${path}[${i}]`));
    if (!v || typeof v !== 'object') return;
    for (const [k, child] of Object.entries(v)) {
      const here = path ? `${path}.${k}` : k;
      const n = norm(k);
      if (CREDENTIAL_KEYS.has(n))
        out.push({
          rule: 'no_credential_in_rescue',
          path: here,
          message: 'A rescue message carries no credential: authentication is in the headers',
        });
      else if (FRAME_KEYS.has(n))
        out.push({
          rule: 'no_frame_in_rescue',
          path: here,
          message: 'The rescue channel carries no frame, stream or request of the link',
        });
      else if (TARGET_KEYS.has(n) && !(retryAt && here === RETRY_AT_URL))
        out.push({
          rule: 'no_arbitrary_target',
          path: here,
          message: 'A rescue message names no host, port or address',
        });
      visit(child, here);
    }
  };
  visit(value, '');
  if (retryAt) {
    const url = (value as { directive: { url?: unknown } }).directive.url;
    if (typeof url === 'string') {
      try {
        const u = new URL(url);
        if (u.username || u.password || u.search || u.hash)
          out.push({
            rule: 'no_credential_in_rescue',
            path: RETRY_AT_URL,
            message: 'The address of retry_at carries no credentials, query or fragment',
          });
      } catch {
        // The schema says it is not an address.
      }
    }
  }
  return out;
}

/**
 * The one gate for the rescue channel, like `checkFrame` for frames: the runner passes its poll and the control plane's
 * answer through it, and the control plane the poll it received and the answer it sends. Unknown fields are refused, not
 * dropped: a body is small, and anything beside the listed fields may be an attempt to carry what the channel must not.
 */
export function checkRescueMessage<K extends RescueMessageKind>(
  kind: K,
  raw: unknown,
): RescueCheck<K> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return {
      ok: false,
      violations: [{ rule: 'schema', path: '', message: 'A rescue message is a JSON object' }],
    };
  let size: number;
  try {
    size = new TextEncoder().encode(JSON.stringify(raw)).length;
  } catch {
    size = Infinity;
  }
  const violations = scan(raw, kind);
  if (size > MAX_RESCUE_BODY_BYTES)
    violations.push({
      rule: 'too_large',
      path: '',
      message: `A rescue message is at most ${MAX_RESCUE_BODY_BYTES} bytes`,
    });
  const parsed = (kind === 'poll' ? rescuePoll : rescueAnswer).safeParse(raw);
  if (!parsed.success)
    for (const issue of parsed.error.issues)
      violations.push({
        rule: 'schema',
        path: issue.path.map(String).join('.'),
        message: issue.message,
      });
  if (violations.length > 0 || !parsed.success) return { ok: false, violations };
  return { ok: true, message: parsed.data as never };
}

/**
 * Whether a `retry_at` address may be used: its origin is the service's own (`home`, the runner connect address) or one
 * the runner's local settings allow, and it does not go from TLS to clear text. The answer is the address to dial (a
 * `wss:`/`ws:` URL), or `undefined` when it must be ignored.
 */
export function acceptRetryAt(
  url: string,
  home: string | URL,
  allowedOrigins: readonly string[] = [],
): URL | undefined {
  if (!rescueTargetUrl.safeParse(url).success) return undefined;
  const asWs = (u: URL): URL => {
    const c = new URL(u);
    if (c.protocol === 'https:') c.protocol = 'wss:';
    if (c.protocol === 'http:') c.protocol = 'ws:';
    return c;
  };
  let target: URL;
  let base: URL;
  try {
    target = asWs(new URL(url));
    base = asWs(new URL(home));
  } catch {
    return undefined;
  }
  if (base.protocol === 'wss:' && target.protocol !== 'wss:') return undefined;
  const allowed = new Set(
    [base.origin, ...allowedOrigins].flatMap((o) => {
      try {
        return [asWs(new URL(o)).origin];
      } catch {
        return [];
      }
    }),
  );
  return allowed.has(target.origin) ? target : undefined;
}

/**
 * The rescue address that goes with a runner connect address: `.../runners/connect` becomes `.../runners/rescue`, over
 * `https:` (`http:` for a `ws:` development address). Any other connect path gets `/rescue` after it.
 */
export function rescueUrlFor(connectUrl: string | URL): URL {
  const u = new URL(connectUrl);
  if (u.protocol === 'wss:') u.protocol = 'https:';
  if (u.protocol === 'ws:') u.protocol = 'http:';
  u.pathname = /\/runners\/connect\/?$/.test(u.pathname)
    ? u.pathname.replace(/\/runners\/connect\/?$/, RUNNER_RESCUE_PATH)
    : `${u.pathname.replace(/\/+$/, '')}/rescue`;
  u.search = '';
  u.hash = '';
  return u;
}
