import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { JoinTokenMinter } from '@kramahq/engine';

/**
 * TEMPORARY join credential for hosted runners (M13.4a). The control plane's provisioner mints one for a sandbox it is
 * about to start; the sandbox presents it when it dials in; the hub checks it and learns which organisation, run and
 * runner it is for. It is replaced by the runner identity of M13.3b (OAuth: the sandbox is issued a workload identity the
 * same way a user's machine is issued a device key) and must not grow features: it is signed, scoped to one organisation,
 * run and runner, short-lived and used once, and that is all.
 *
 * Format: `krj1.<payload>.<mac>`, both base64url. The payload is JSON (`org`, `run`, `rnr`, `exp`, `jti`); the mac is
 * HMAC-SHA256 over `krj1.<payload>` with a key only the control plane holds. The token is a secret: it is never put in a
 * label, a log line or an error message, and `JoinTokenError` messages never contain it.
 */

const PREFIX = 'krj1';

export interface JoinScope {
  orgId: string;
  runId: string;
  runnerId: string;
}

export type JoinTokenFailure = 'malformed' | 'bad_signature' | 'expired' | 'used';

export class JoinTokenError extends Error {
  override name = 'JoinTokenError';
  constructor(readonly code: JoinTokenFailure) {
    super(`Join token refused: ${code}`);
  }
}

export interface JoinTokensOptions {
  /** At least 32 bytes. Default: random for this process (tokens do not survive a restart, which is what is wanted). */
  key?: Uint8Array;
  /** How many connections one token may open. Default 1. */
  maxUses?: number;
  /** Milliseconds. Default the wall clock. */
  now?: () => number;
}

const b64 = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

export class JoinTokens implements JoinTokenMinter {
  private readonly key: Buffer;
  private readonly used = new Map<string, { uses: number; exp: number }>();
  private readonly maxUses: number;

  constructor(private readonly o: JoinTokensOptions = {}) {
    if (o.key && o.key.length < 32) throw new Error('The join token key must be at least 32 bytes');
    this.key = Buffer.from(o.key ?? randomBytes(32));
    this.maxUses = Math.max(1, o.maxUses ?? 1);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private mac(text: string): Buffer {
    return createHmac('sha256', this.key).update(text).digest();
  }

  mint(scope: JoinScope, ttlMs: number): string {
    const payload = b64(
      JSON.stringify({
        org: scope.orgId,
        run: scope.runId,
        rnr: scope.runnerId,
        exp: this.now() + ttlMs,
        jti: randomBytes(12).toString('base64url'),
      }),
    );
    return `${PREFIX}.${payload}.${b64(this.mac(`${PREFIX}.${payload}`))}`;
  }

  /** Checks a token and uses it up. Throws `JoinTokenError`; never says why beyond the code. */
  redeem(token: string): JoinScope {
    return this.check(token, true);
  }

  /** Checks a token without using it up, so a refusal can be answered before a connection is upgraded. */
  peek(token: string): JoinScope {
    return this.check(token, false);
  }

  private check(token: string, consume: boolean): JoinScope {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== PREFIX) throw new JoinTokenError('malformed');
    const [, payload, mac] = parts as [string, string, string];
    const given = Buffer.from(mac, 'base64url');
    const want = this.mac(`${PREFIX}.${payload}`);
    if (given.length !== want.length || !timingSafeEqual(given, want))
      throw new JoinTokenError('bad_signature');
    let claims: { org?: unknown; run?: unknown; rnr?: unknown; exp?: unknown; jti?: unknown };
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw new JoinTokenError('malformed');
    }
    const { org, run, rnr, exp, jti } = claims;
    if (
      typeof org !== 'string' ||
      typeof run !== 'string' ||
      typeof rnr !== 'string' ||
      typeof exp !== 'number' ||
      typeof jti !== 'string'
    )
      throw new JoinTokenError('malformed');
    const now = this.now();
    if (now >= exp) throw new JoinTokenError('expired');
    this.prune(now);
    const seen = this.used.get(jti) ?? { uses: 0, exp };
    if (seen.uses >= this.maxUses) throw new JoinTokenError('used');
    if (consume) {
      seen.uses += 1;
      this.used.set(jti, seen);
    }
    return { orgId: org, runId: run, runnerId: rnr };
  }

  private prune(now: number): void {
    for (const [jti, u] of this.used) if (now >= u.exp) this.used.delete(jti);
  }
}
