import { readFileSync } from 'node:fs';
import {
  emailDomain,
  isConnectionId,
  issuerUrl,
  orgId as orgIdSchema,
  orgRole,
  privateJwk,
  roleMapping,
  type ConnectionId,
  type OrgId,
  type OrgMembership,
  type OrgRole,
} from '@kramahq/contract';
import {
  requireOrgId,
  type ConnectionRepository,
  type IdentityDirectory,
  type IdentityUser,
  type OrgMember,
  type StoredConnection,
} from '@kramahq/engine';
import { z } from 'zod';

const clone = <T>(v: T): T => structuredClone(v);

/**
 * The identity directory held in memory, optionally seeded from the server's identity file, for tests and embedding
 * hosts. The server itself keeps identity in its database (`PgIdentityDirectory`).
 */
export class MemoryIdentityDirectory implements IdentityDirectory {
  private readonly byId = new Map<ConnectionId, StoredConnection>();
  private readonly users = new Map<string, IdentityUser>();
  private readonly byUser = new Map<string, OrgMembership[]>();

  constructor(seed: { connections?: StoredConnection[] } = {}) {
    for (const c of seed.connections ?? []) this.byId.set(c.id, clone(c));
  }

  connections(orgId: OrgId): ConnectionRepository {
    const org = requireOrgId(orgId);
    const mine = () => [...this.byId.values()].filter((c) => c.orgId === org);
    return {
      list: async () => mine().map(clone),
      get: async (id) => {
        const c = this.byId.get(id);
        return c && c.orgId === org ? clone(c) : undefined;
      },
      put: async (c) => {
        if (c.orgId !== org) throw new Error(`Connection ${c.id} is not of organisation ${org}`);
        if (!isConnectionId(c.id)) throw new Error(`Not a connection id: ${c.id}`);
        const held = this.byId.get(c.id);
        if (held && held.orgId !== org) throw new Error(`Connection ${c.id} is taken`);
        this.byId.set(c.id, clone(c));
      },
      delete: async (id) => {
        const c = this.byId.get(id);
        if (!c || c.orgId !== org) return false;
        return this.byId.delete(id);
      },
    };
  }

  async connectionsForDomain(domain: string): Promise<StoredConnection[]> {
    const d = domain.toLowerCase();
    return [...this.byId.values()]
      .filter((c) => c.enabled && c.allowedDomains.includes(d))
      .map(clone);
  }

  async hasConnections(): Promise<boolean> {
    return [...this.byId.values()].some((c) => c.enabled);
  }

  async getUser(id: string): Promise<IdentityUser | undefined> {
    const u = this.users.get(id);
    return u && clone(u);
  }

  async findUser(issuer: string, subject: string): Promise<IdentityUser | undefined> {
    for (const u of this.users.values())
      if (u.issuer === issuer && u.subject === subject) return clone(u);
    return undefined;
  }

  async putUser(user: IdentityUser): Promise<void> {
    for (const u of this.users.values())
      if (u.id !== user.id && u.issuer === user.issuer && u.subject === user.subject)
        throw new Error('Another user has this issuer and subject');
    this.users.set(user.id, clone(user));
  }

  async memberships(userId: string): Promise<OrgMembership[]> {
    return clone(this.byUser.get(userId) ?? []);
  }

  async setMembership(userId: string, orgId: OrgId, roles: readonly OrgRole[]): Promise<void> {
    const org = requireOrgId(orgId);
    const list = this.byUser.get(userId) ?? [];
    const i = list.findIndex((m) => m.orgId === org);
    if (!roles.length) {
      if (i >= 0) list.splice(i, 1);
    } else if (i >= 0) list[i] = { orgId: org, roles: [...roles] };
    else list.push({ orgId: org, roles: [...roles] });
    this.byUser.set(userId, list);
  }

  async members(orgId: OrgId): Promise<OrgMember[]> {
    const org = requireOrgId(orgId);
    const found: OrgMember[] = [];
    for (const [userId, list] of this.byUser) {
      const m = list.find((x) => x.orgId === org);
      const user = this.users.get(userId);
      if (m && user) found.push({ user: clone(user), roles: [...m.roles] });
    }
    return found;
  }
}

// ---- The identity file ------------------------------------------------------------

/**
 * A credential named in the identity file. The file never holds a secret itself: it names an environment variable, or a
 * file holding a private JWK.
 */
const fileConnection = z
  .object({
    id: z.string().refine(isConnectionId, { message: 'An id such as idp_main' }),
    orgId: orgIdSchema,
    name: z.string().min(1),
    issuer: issuerUrl,
    clientId: z.string().min(1),
    clientAuth: z.enum(['client_secret_basic', 'private_key_jwt']),
    /** For `client_secret_basic`: the environment variable holding the secret. */
    clientSecretEnv: z.string().min(1).optional(),
    /** For `private_key_jwt`: a file holding the private JWK, or an environment variable holding it as JSON. */
    privateKeyFile: z.string().min(1).optional(),
    privateKeyEnv: z.string().min(1).optional(),
    scopes: z.array(z.string()).default(['openid', 'email', 'profile']),
    allowedDomains: z.array(emailDomain).min(1),
    defaultRole: orgRole.optional(),
    roleMapping: roleMapping.optional(),
    /** Let in people whose provider does not say whether their address is verified (default false). */
    trustUnverifiedEmail: z.boolean().default(false),
    enabled: z.boolean().default(true),
  })
  .strict();

export const identityFile = z
  .object({
    connections: z.array(fileConnection).default([]),
    session: z
      .object({
        /** Longest a session lasts, in minutes (default 720). */
        maxAgeMinutes: z.number().int().min(5).max(43200).optional(),
        /** A session unused this long ends (default 120). */
        idleMinutes: z.number().int().min(5).max(43200).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type IdentityFile = z.infer<typeof identityFile>;

export class IdentityFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdentityFileError';
  }
}

/**
 * Reads the identity file (`identity.json`) of a self-hosted install: its provider connections, each with its credential
 * from the environment or a key file. A missing credential is an error at start, not at the first sign-in. Error messages
 * name variables and fields, never their values.
 */
export function readIdentityFile(
  path: string,
  env: NodeJS.ProcessEnv,
  now: string = new Date().toISOString(),
): { connections: StoredConnection[]; session: IdentityFile['session'] } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new IdentityFileError(`Cannot read the identity file ${path}: ${(e as Error).message}`);
  }
  const parsed = identityFile.safeParse(raw);
  if (!parsed.success)
    throw new IdentityFileError(
      `Invalid identity file ${path}: ` +
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  const seen = new Set<string>();
  const connections = parsed.data.connections.map((c): StoredConnection => {
    if (seen.has(c.id)) throw new IdentityFileError(`Connection ${c.id} is named twice`);
    seen.add(c.id);
    const base: StoredConnection = {
      id: c.id as ConnectionId,
      orgId: c.orgId,
      name: c.name,
      issuer: c.issuer,
      clientId: c.clientId,
      clientAuth: c.clientAuth,
      scopes: c.scopes,
      allowedDomains: c.allowedDomains,
      ...(c.defaultRole ? { defaultRole: c.defaultRole } : {}),
      ...(c.roleMapping ? { roleMapping: c.roleMapping } : {}),
      ...(c.trustUnverifiedEmail ? { trustUnverifiedEmail: true } : {}),
      enabled: c.enabled,
      source: 'config',
      createdAt: now,
      updatedAt: now,
    };
    if (c.clientAuth === 'client_secret_basic') {
      const secret = c.clientSecretEnv ? env[c.clientSecretEnv] : undefined;
      if (!secret)
        throw new IdentityFileError(
          `Connection ${c.id} needs clientSecretEnv naming a set environment variable`,
        );
      return { ...base, clientSecret: secret, credentialRef: { env: c.clientSecretEnv! } };
    }
    let jwkText: string | undefined;
    if (c.privateKeyFile) {
      try {
        jwkText = readFileSync(c.privateKeyFile, 'utf8');
      } catch {
        throw new IdentityFileError(`Connection ${c.id}: cannot read privateKeyFile`);
      }
    } else if (c.privateKeyEnv) jwkText = env[c.privateKeyEnv];
    if (!jwkText)
      throw new IdentityFileError(
        `Connection ${c.id} needs privateKeyFile or privateKeyEnv for private_key_jwt`,
      );
    let jwk: unknown;
    try {
      jwk = JSON.parse(jwkText);
    } catch {
      throw new IdentityFileError(`Connection ${c.id}: the private key is not a JSON Web Key`);
    }
    const ok = privateJwk.safeParse(jwk);
    if (!ok.success)
      throw new IdentityFileError(
        `Connection ${c.id}: the private key must be a JWK with kty, alg and d`,
      );
    // Storage keeps only where the key is; the value read here is what this process signs with.
    const credentialRef = c.privateKeyFile ? { file: c.privateKeyFile } : { env: c.privateKeyEnv! };
    return { ...base, privateKeyJwk: ok.data, credentialRef };
  });
  return { connections, session: parsed.data.session };
}
