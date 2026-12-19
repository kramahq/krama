import type {
  ClientAuthMethod,
  ConnectionId,
  OrgId,
  OrgMembership,
  OrgRole,
  RoleMapping,
} from '@kramahq/contract';

// ---- Identity (ADR-0038) ---------------------------------------------------------
//
// People, their memberships and the identity providers each organisation connects. Krama never stores a password: a
// person is the provider's subject at the provider's issuer.

/** A person who signed in through a provider. The pair (`issuer`, `subject`) is who they are; the email is not. */
export interface IdentityUser {
  /** `usr_` and a ULID. */
  id: string;
  issuer: string;
  subject: string;
  name: string;
  email?: string;
  createdAt: string;
  lastSignInAt?: string;
}

/**
 * An organisation's connection to an OpenID Connect provider, with its credential. The credential is held for talking to
 * the provider's token endpoint and is never returned by the API, logged or put in an event.
 */
export interface StoredConnection {
  id: ConnectionId;
  orgId: OrgId;
  name: string;
  issuer: string;
  clientId: string;
  clientAuth: ClientAuthMethod;
  /** For `client_secret_basic`. */
  clientSecret?: string;
  /** For `private_key_jwt`: a private JWK with its `alg`. */
  privateKeyJwk?: Record<string, unknown>;
  scopes: string[];
  allowedDomains: string[];
  defaultRole?: OrgRole;
  roleMapping?: RoleMapping;
  /** Let in people whose provider does not say whether their address is verified. Absent: false. */
  trustUnverifiedEmail?: boolean;
  /**
   * Where the credential lives when Krama does not hold it itself: an environment variable or a file named in the identity
   * file of a self-hosted install. Storage then keeps only this reference and reads the credential through it; a
   * credential without a reference is kept encrypted.
   */
  credentialRef?: CredentialRef;
  enabled: boolean;
  source: 'api' | 'config';
  createdAt: string;
  updatedAt: string;
}

/** A reference to a credential outside Krama: the name of an environment variable, or the path of a file. */
export type CredentialRef = { env: string; file?: never } | { file: string; env?: never };

/** One organisation's connections. A connection of another organisation is neither seen nor changed through it. */
export interface ConnectionRepository {
  /** Oldest first. */
  list(): Promise<StoredConnection[]>;
  get(id: ConnectionId): Promise<StoredConnection | undefined>;
  /** Creates or replaces. Throws when the id belongs to another organisation. */
  put(connection: StoredConnection): Promise<void>;
  /** Whether there was one to remove. */
  delete(id: ConnectionId): Promise<boolean>;
}

/**
 * Where people, memberships and provider connections live. Sign-in reads across organisations only to find which
 * connections take an email domain; everything else about a connection is reached through one organisation.
 */
export interface IdentityDirectory {
  /** The connections of one organisation. Throws for something that is not an organisation id. */
  connections(orgId: OrgId): ConnectionRepository;
  /** Enabled connections, of any organisation, that let in addresses of this domain. Oldest first. */
  connectionsForDomain(domain: string): Promise<StoredConnection[]>;
  /** Whether any organisation has an enabled connection: sign-in is offered only then. */
  hasConnections(): Promise<boolean>;

  getUser(id: string): Promise<IdentityUser | undefined>;
  findUser(issuer: string, subject: string): Promise<IdentityUser | undefined>;
  /** Creates or replaces by `id`. Throws when another user already has the same issuer and subject. */
  putUser(user: IdentityUser): Promise<void>;

  /** The organisations a person belongs to, in the order they joined. */
  memberships(userId: string): Promise<OrgMembership[]>;
  /** Sets a person's roles in an organisation; no roles removes the membership. */
  setMembership(userId: string, orgId: OrgId, roles: readonly OrgRole[]): Promise<void>;
  /** The people of one organisation with their roles, in the order they joined. A person without a record is left out. */
  members(orgId: OrgId): Promise<OrgMember[]>;
}

/** A person's place in one organisation. */
export interface OrgMember {
  user: IdentityUser;
  roles: OrgRole[];
}

// ---- Sessions and sign-in attempts -------------------------------------------------
//
// Both are kept under the digest of the cookie value that names them, never the value itself, so that whoever reads the
// storage cannot act as anyone. Database-backed storage lets every replica of the server see the same sessions.

/** A sign-in session as storage keeps it. */
export interface StoredSession {
  /** The digest of the session cookie's value. */
  key: string;
  userId: string;
  /** The connection and organisation the person signed in through. */
  connectionId: ConnectionId;
  orgId: OrgId;
  /** The provider's ID token, for RP-initiated logout. Storage keeps it encrypted. */
  idToken?: string;
  /** Epoch milliseconds. */
  createdAt: number;
  /** When it ends whatever happens (epoch ms). */
  expiresAt: number;
  /** When it was last used (epoch ms). */
  lastSeenAt: number;
  /** It ends once unused this long (ms). */
  idleMs: number;
}

/** Whether a session has ended at `now`: past its longest life, or unused for its idle time. */
export const sessionEnded = (
  s: Pick<StoredSession, 'expiresAt' | 'lastSeenAt' | 'idleMs'>,
  now: number,
): boolean => now >= s.expiresAt || now - s.lastSeenAt >= s.idleMs;

/** Where sessions live. */
export interface SessionStorage {
  create(s: StoredSession): Promise<void>;
  /**
   * The session under `key` if it has not ended at `now`, with its use recorded (`lastSeenAt` may be written only when
   * it moved by a small part of the idle time, to spare writes). A session that has ended is removed and not returned.
   */
  use(key: string, now: number): Promise<StoredSession | undefined>;
  /**
   * `use`, and the person the session is for with their memberships, in one go: what every request made with a session
   * cookie needs. Optional: a storage without it is asked `use`, then the directory (issue #91). `user` is absent when
   * the person no longer exists.
   */
  useWithPerson?(
    key: string,
    now: number,
  ): Promise<
    { session: StoredSession; user?: IdentityUser; memberships: OrgMembership[] } | undefined
  >;
  delete(key: string): Promise<void>;
  /** Ends every session of a person. */
  deleteForUser(userId: string): Promise<void>;
  /** Removes every session that has ended at `now`; how many went. */
  sweep(now: number): Promise<number>;
}

/** A sign-in in progress: what the provider's answer is checked against. */
export interface StoredSignInAttempt {
  connectionId: ConnectionId;
  orgId: OrgId;
  state: string;
  nonce: string;
  codeVerifier: string;
  /** A path in this app to go to afterwards. */
  returnTo: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** Where sign-in attempts live, each used once. Storage keeps what an attempt holds encrypted. */
export interface SignInAttemptStorage {
  /** Keeps an attempt under `key` unless `max` attempts that have not expired at `now` are open; whether it was kept. */
  put(key: string, attempt: StoredSignInAttempt, now: number, max: number): Promise<boolean>;
  /** Takes the attempt under `key` once: whoever takes it next, on any server, finds nothing. Expired: `undefined`. */
  take(key: string, now: number): Promise<StoredSignInAttempt | undefined>;
  /** Removes expired attempts; how many went. */
  sweep(now: number): Promise<number>;
}
