import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ConnectionId, OrgId, OrgMembership } from '@kramahq/contract';
import {
  sessionEnded,
  type IdentityUser,
  type SessionStorage,
  type SignInAttemptStorage,
  type StoredSession,
  type StoredSignInAttempt,
} from '@kramahq/engine';

/** 256 bits from the system's secure generator, as base64url. */
export const randomToken = (): string => randomBytes(32).toString('base64url');

/** Sessions and sign-in attempts are kept under the digest of their cookie value, never the value itself. */
export const keyOf = (value: string): string =>
  createHash('sha256').update(value).digest('base64url');

/**
 * The CSRF token of a session, derived from its cookie value: the server can give it back on every request without
 * storing it, and it says nothing about the cookie.
 */
const csrfOf = (cookie: string): string =>
  createHmac('sha256', cookie).update('krama-csrf').digest('base64url');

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

/** A session use moves `lastSeenAt` only once it is this far behind: a tenth of the idle time, at most 30 seconds. */
const touchAfter = (idleMs: number) => Math.min(30_000, Math.floor(idleMs / 10));

/** Sessions held in this process: what a test or an embedding host without a database uses. */
export class MemorySessionStorage implements SessionStorage {
  private readonly sessions = new Map<string, StoredSession>();

  async create(s: StoredSession): Promise<void> {
    this.sessions.set(s.key, { ...s });
  }

  async use(key: string, now: number): Promise<StoredSession | undefined> {
    const s = this.sessions.get(key);
    if (!s) return undefined;
    if (sessionEnded(s, now)) {
      this.sessions.delete(key);
      return undefined;
    }
    if (now - s.lastSeenAt >= touchAfter(s.idleMs)) s.lastSeenAt = now;
    return { ...s };
  }

  async delete(key: string): Promise<void> {
    this.sessions.delete(key);
  }

  async deleteForUser(userId: string): Promise<void> {
    for (const [k, s] of this.sessions) if (s.userId === userId) this.sessions.delete(k);
  }

  async sweep(now: number): Promise<number> {
    let n = 0;
    for (const [k, s] of this.sessions)
      if (sessionEnded(s, now)) {
        this.sessions.delete(k);
        n++;
      }
    return n;
  }
}

/** Sign-in attempts held in this process. */
export class MemorySignInAttemptStorage implements SignInAttemptStorage {
  private readonly attempts = new Map<string, StoredSignInAttempt>();

  async put(key: string, a: StoredSignInAttempt, now: number, max: number): Promise<boolean> {
    let open = 0;
    for (const v of this.attempts.values()) if (now < v.expiresAt) open++;
    if (open >= max) return false;
    this.attempts.set(key, { ...a });
    return true;
  }

  async take(key: string, now: number): Promise<StoredSignInAttempt | undefined> {
    const a = this.attempts.get(key);
    this.attempts.delete(key);
    return a && now < a.expiresAt ? { ...a } : undefined;
  }

  async sweep(now: number): Promise<number> {
    let n = 0;
    for (const [k, v] of this.attempts)
      if (now >= v.expiresAt) {
        this.attempts.delete(k);
        n++;
      }
    return n;
  }
}

/** How often, at most, ended sessions and expired attempts are swept on the way (ms). */
const SWEEP_EVERY_MS = 60_000;

/**
 * Sign-in sessions over a storage: in memory for one process, or the database, which every replica of the server shares
 * and which outlives a restart. The cookie value is handed out once and never stored.
 */
export class SessionStore {
  private lastSweep = Number.NEGATIVE_INFINITY;

  constructor(
    readonly times: SessionTimes = DEFAULT_SESSION_TIMES,
    private readonly now: () => number = Date.now,
    readonly storage: SessionStorage = new MemorySessionStorage(),
  ) {}

  /** Starts a session and returns its cookie value (shown once, never stored). */
  async create(s: Pick<Session, 'userId' | 'connectionId' | 'orgId' | 'idToken'>): Promise<{
    cookie: string;
    session: Session;
  }> {
    const t = this.now();
    await this.sweep(false);
    const cookie = randomToken();
    const stored: StoredSession = {
      key: keyOf(cookie),
      userId: s.userId,
      connectionId: s.connectionId,
      orgId: s.orgId,
      ...(s.idToken ? { idToken: s.idToken } : {}),
      createdAt: t,
      expiresAt: t + this.times.maxAgeMs,
      lastSeenAt: t,
      idleMs: this.times.idleMs,
    };
    await this.storage.create(stored);
    return { cookie, session: toSession(stored, cookie) };
  }

  /** The live session a cookie value names, marked as used now; `undefined` when there is none or it has ended. */
  async get(cookie: string | undefined): Promise<Session | undefined> {
    if (!cookie) return undefined;
    const s = await this.storage.use(keyOf(cookie), this.now());
    return s && toSession(s, cookie);
  }

  /**
   * `get`, with the session's person and memberships when the storage can read them in the same go (the database can);
   * `person` is absent when it cannot, and the caller asks the directory.
   */
  async getWithPerson(cookie: string | undefined): Promise<
    | {
        session: Session;
        person?: { user: IdentityUser | undefined; memberships: OrgMembership[] };
      }
    | undefined
  > {
    if (!cookie) return undefined;
    if (!this.storage.useWithPerson) {
      const session = await this.get(cookie);
      return session && { session };
    }
    const r = await this.storage.useWithPerson(keyOf(cookie), this.now());
    return (
      r && {
        session: toSession(r.session, cookie),
        person: { user: r.user, memberships: r.memberships },
      }
    );
  }

  /** Ends the session a cookie value names. */
  async delete(cookie: string | undefined): Promise<void> {
    if (cookie) await this.storage.delete(keyOf(cookie));
  }

  /** Ends every session of a person (their membership was revoked, say). */
  deleteForUser(userId: string): Promise<void> {
    return this.storage.deleteForUser(userId);
  }

  /** Removes ended sessions: always when `force`, else at most once a minute. */
  async sweep(force = true): Promise<number> {
    const t = this.now();
    if (!force && t - this.lastSweep < SWEEP_EVERY_MS) return 0;
    this.lastSweep = t;
    return this.storage.sweep(t);
  }
}

const toSession = (s: StoredSession, cookie: string): Session => ({
  userId: s.userId,
  connectionId: s.connectionId,
  orgId: s.orgId,
  csrfToken: csrfOf(cookie),
  ...(s.idToken ? { idToken: s.idToken } : {}),
  createdAt: s.createdAt,
  expiresAt: s.expiresAt,
  lastSeenAt: s.lastSeenAt,
});

/** A sign-in in progress: what the provider's answer is checked against. */
export type SignInAttempt = StoredSignInAttempt;

/** How long a person has to finish signing in at the provider. */
export const SIGN_IN_TTL_MS = 10 * 60 * 1000;

/**
 * Sign-in attempts, each tied to the browser that started it by a cookie and used once, on whichever server the
 * provider's answer arrives at. Bounded, because anyone may start one.
 */
export class SignInAttempts {
  private lastSweep = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly max = 10_000,
    private readonly now: () => number = Date.now,
    readonly storage: SignInAttemptStorage = new MemorySignInAttemptStorage(),
  ) {}

  /** Keeps an attempt and returns the cookie value that names it; `undefined` when too many are open. */
  async start(a: Omit<SignInAttempt, 'expiresAt'>): Promise<string | undefined> {
    const t = this.now();
    await this.sweep(false);
    const cookie = randomToken();
    const kept = await this.storage.put(
      keyOf(cookie),
      { ...a, expiresAt: t + SIGN_IN_TTL_MS },
      t,
      this.max,
    );
    return kept ? cookie : undefined;
  }

  /** Takes the attempt a cookie value names, once. */
  async take(cookie: string | undefined): Promise<SignInAttempt | undefined> {
    if (!cookie) return undefined;
    return this.storage.take(keyOf(cookie), this.now());
  }

  /** Removes expired attempts: always when `force`, else at most once a minute. */
  async sweep(force = true): Promise<number> {
    const t = this.now();
    if (!force && t - this.lastSweep < SWEEP_EVERY_MS) return 0;
    this.lastSweep = t;
    return this.storage.sweep(t);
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
