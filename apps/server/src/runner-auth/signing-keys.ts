import type { SigningKeyStorage, StoredSigningKey } from '@kramahq/engine';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, type JWK } from 'jose';

const DAY = 24 * 60 * 60 * 1000;

export interface SigningKeyOptions {
  /** A key older than this is replaced at the next check. Default 30 days. */
  rotateAfterMs?: number;
  /**
   * How long a replaced key is still published after it was replaced, so tokens it signed stay verifiable. Default one
   * day, far more than an access token lives (15 minutes).
   */
  retireAfterMs?: number;
  now?: () => number;
}

const publicOf = (jwk: Record<string, unknown>): JWK => {
  const { d, p, q, dp, dq, qi, k, oth, ...pub } = jwk;
  void [d, p, q, dp, dq, qi, k, oth];
  return pub as JWK;
};

/**
 * The authorization server's signing keys (ADR-0038): ES256, generated here, the private half kept encrypted by the
 * storage under the identity key. There is always one current key (the newest); a replaced key stays published for a
 * while so that what it signed still verifies, then is removed. Replicas of a server that share a database read the same
 * keys; `refresh` picks up a rotation another replica made.
 */
export class SigningKeys {
  private keys: StoredSigningKey[] = [];
  private readonly now: () => number;
  private readonly rotateAfterMs: number;
  private readonly retireAfterMs: number;

  constructor(
    private readonly storage: SigningKeyStorage,
    o: SigningKeyOptions = {},
  ) {
    this.now = o.now ?? Date.now;
    this.rotateAfterMs = o.rotateAfterMs ?? 30 * DAY;
    this.retireAfterMs = o.retireAfterMs ?? DAY;
  }

  /** Reads the keys; makes the first one, or a new one when the newest is old. Returns whether the set changed. */
  async refresh(): Promise<boolean> {
    const before = this.fingerprint();
    const at = this.now();
    let all = await this.storage.list();
    for (const k of all)
      if (k.retireAt !== undefined && k.retireAt <= at) await this.storage.remove(k.kid);
    all = all.filter((k) => k.retireAt === undefined || k.retireAt > at);
    const live = all.filter((k) => k.retireAt === undefined);
    const current = live.at(-1);
    // Two replicas starting together may each have made a key: the newest signs, the others are retired like any replaced key.
    for (const k of live.slice(0, -1)) {
      await this.storage.retire(k.kid, at + this.retireAfterMs);
      k.retireAt = at + this.retireAfterMs;
    }
    if (!current || at - current.createdAt >= this.rotateAfterMs) {
      const made = await this.generate(at);
      await this.storage.add(made);
      for (const k of all)
        if (k.retireAt === undefined) await this.storage.retire(k.kid, at + this.retireAfterMs);
      all = await this.storage.list();
    }
    this.keys = all;
    return this.fingerprint() !== before;
  }

  /** Replaces the current key now (a suspected leak, or on a schedule). The old one is published for a while longer. */
  async rotate(): Promise<StoredSigningKey> {
    const at = this.now();
    const made = await this.generate(at);
    await this.storage.add(made);
    for (const k of await this.storage.list())
      if (k.kid !== made.kid && k.retireAt === undefined)
        await this.storage.retire(k.kid, at + this.retireAfterMs);
    await this.refresh();
    return made;
  }

  private async generate(at: number): Promise<StoredSigningKey> {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const jwk = await exportJWK(privateKey);
    const kid = await calculateJwkThumbprint(publicOf(jwk as Record<string, unknown>));
    return {
      kid,
      alg: 'ES256',
      privateJwk: { ...jwk, kid, alg: 'ES256', use: 'sig' },
      createdAt: at,
    };
  }

  private fingerprint(): string {
    return this.keys.map((k) => `${k.kid}:${k.retireAt ?? ''}`).join(',');
  }

  /** The key that signs: the newest not retiring. */
  get current(): StoredSigningKey {
    const k = this.keys.filter((x) => x.retireAt === undefined).at(-1);
    if (!k) throw new Error('The signing keys are not loaded');
    return k;
  }

  /** Private keys, newest first (the library signs with the first of an algorithm). Never leaves the server. */
  privateJwks(): { keys: JWK[] } {
    return { keys: [...this.keys].reverse().map((k) => k.privateJwk as JWK) };
  }

  /** The public keys, published at the JWKS URI and used to verify access tokens. */
  publicJwks(): { keys: JWK[] } {
    return { keys: [...this.keys].reverse().map((k) => publicOf(k.privateJwk)) };
  }
}
