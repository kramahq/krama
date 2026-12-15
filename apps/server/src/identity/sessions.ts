import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ConnectionId, OrgId } from '@kramahq/contract';

/** 256 bits from the system's secure generator, as base64url. */
export const randomToken = (): string => randomBytes(32).toString('base64url');

/** Sessions and sign-in attempts are kept under the digest of their cookie value, never the value itself. */
const keyOf = (value: string): string => createHash('sha256').update(value).digest('base64url');

/** Compares two strings in constant time for equal lengths. */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A person signed in through a provider. The browser holds only the cookie that names it. */
export interface Session {
  userId: string;
  /** The connection and organisation the person signed in through. */
  connectionId: ConnectionId;
  orgId: OrgId;
  /** Sent back by the web app in `X-Krama-CSRF` on every request that changes something. */
  csrfToken: string;
  /** The provider's ID token, kept on the server as the `id_token_hint` of RP-initiated logout. */
  idToken?: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
}

export interface SessionTimes {
  /** Longest a session lasts (ms). */
  maxAgeMs: number;
  /** A session unused this long ends (ms). */
  idleMs: number;
}

export const DEFAULT_SESSION_TIMES: SessionTimes = {
  maxAgeMs: 12 * 60 * 60 * 1000,
  idleMs: 2 * 60 * 60 * 1000,
};

/**
 * Sign-in sessions, in memory: a restart signs everyone out, and one process serves them. Expired sessions are dropped
 * when touched and swept on creation.
 */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();

  constructor(
    readonly times: SessionTimes = DEFAULT_SESSION_TIMES,
    private readonly now: () => number = Date.now,
  ) {}

  /** Starts a session and returns its cookie value (shown once, never stored). */
  create(s: Omit<Session, 'csrfToken' | 'createdAt' | 'expiresAt' | 'lastSeenAt'>): {
    cookie: string;
    session: Session;
  } {
    this.sweep();
    const t = this.now();
    const cookie = randomToken();
    const session: Session = {
      ...s,
      csrfToken: randomToken(),
      createdAt: t,
      expiresAt: t + this.times.maxAgeMs,
      lastSeenAt: t,
    };
    this.sessions.set(keyOf(cookie), session);
    return { cookie, session };
  }

  /** The live session a cookie value names, marked as used now; `undefined` when there is none or it has ended. */
  get(cookie: string | undefined): Session | undefined {
    if (!cookie) return undefined;
    const key = keyOf(cookie);
    const s = this.sessions.get(key);
    if (!s) return undefined;
    const t = this.now();
    if (t >= s.expiresAt || t - s.lastSeenAt >= this.times.idleMs) {
      this.sessions.delete(key);
      return undefined;
    }
    s.lastSeenAt = t;
    return s;
  }

  /** Ends the session a cookie value names. */
  delete(cookie: string | undefined): void {
    if (cookie) this.sessions.delete(keyOf(cookie));
  }

  /** Ends every session of a person (their membership was revoked, say). */
  deleteForUser(userId: string): void {
    for (const [k, s] of this.sessions) if (s.userId === userId) this.sessions.delete(k);
  }

  get size(): number {
    return this.sessions.size;
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, s] of this.sessions)
      if (t >= s.expiresAt || t - s.lastSeenAt >= this.times.idleMs) this.sessions.delete(k);
  }
}

/** A sign-in in progress: what the provider's answer is checked against. */
export interface SignInAttempt {
  connectionId: ConnectionId;
  orgId: OrgId;
  state: string;
  nonce: string;
  codeVerifier: string;
  /** A path in this app to go to afterwards. */
  returnTo: string;
  expiresAt: number;
}

/** How long a person has to finish signing in at the provider. */
export const SIGN_IN_TTL_MS = 10 * 60 * 1000;

/**
 * Sign-in attempts, each tied to the browser that started it by a cookie and used once. Bounded, because anyone may start
 * one.
 */
export class SignInAttempts {
  private readonly attempts = new Map<string, SignInAttempt>();

  constructor(
    private readonly max = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Keeps an attempt and returns the cookie value that names it; `undefined` when too many are open. */
  start(a: Omit<SignInAttempt, 'expiresAt'>): string | undefined {
    const t = this.now();
    for (const [k, v] of this.attempts) if (t >= v.expiresAt) this.attempts.delete(k);
    if (this.attempts.size >= this.max) return undefined;
    const cookie = randomToken();
    this.attempts.set(keyOf(cookie), { ...a, expiresAt: t + SIGN_IN_TTL_MS });
    return cookie;
  }

  /** Takes the attempt a cookie value names, once. */
  take(cookie: string | undefined): SignInAttempt | undefined {
    if (!cookie) return undefined;
    const key = keyOf(cookie);
    const a = this.attempts.get(key);
    this.attempts.delete(key);
    return a && this.now() < a.expiresAt ? a : undefined;
  }
}

/** The cookies of a request, by name. The first of a repeated name wins. */
export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    if (!name || out.has(name)) continue;
    let value = part.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out.set(name, decodeURIComponent(value));
    } catch {
      out.set(name, value);
    }
  }
  return out;
}

export interface CookieOptions {
  secure: boolean;
  /** Seconds; `0` deletes the cookie. Absent: a browser-session cookie. */
  maxAge?: number;
}

/** A `Set-Cookie` value: always `HttpOnly`, `SameSite=Lax` and `Path=/`; `Secure` unless on plain-http loopback. */
export function serializeCookie(name: string, value: string, o: CookieOptions): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (o.secure) parts.push('Secure');
  if (o.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(o.maxAge))}`);
    if (o.maxAge <= 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  }
  return parts.join('; ');
}
