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
  enabled: boolean;
  source: 'api' | 'config';
  createdAt: string;
  updatedAt: string;
}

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
}
