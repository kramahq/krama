import {
  API_BASE_PATH,
  CSRF_HEADER,
  highestRole,
  createIdentityConnection as createConnectionBody,
  isConnectionId,
  signInQuery,
  type AuthSession,
  type IdentityConnection,
  type OrgId,
  type OrgMember,
  type UpdateMember,
  type SignOutResult,
  type UpdateIdentityConnection,
} from '@kramahq/contract';
import type {
  IdGenerator,
  IdentityUser,
  StoredConnection,
  OrgMember as StoredMember,
} from '@kramahq/engine';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  checkPrivateJwk,
  publicJwkOf,
  SignInError,
  type IdentityService,
} from '../identity/service.js';
import type { TokenAuth } from './auth.js';
import type { ApiRequest, Handlers } from './context.js';
import { ApiProblem, notFound, validationProblem } from './problems.js';
import { actorOf } from './work.js';

/** The API shape of a connection: no credential, only whether one is held (and the public key to register). */
export function toApiConnection(c: StoredConnection): IdentityConnection {
  return {
    id: c.id,
    orgId: c.orgId,
    name: c.name,
    issuer: c.issuer,
    clientId: c.clientId,
    clientAuth: c.clientAuth,
    credentialSet: c.clientAuth === 'client_secret_basic' ? !!c.clientSecret : !!c.privateKeyJwk,
    ...(c.clientAuth === 'private_key_jwt' && c.privateKeyJwk
      ? { publicJwk: publicJwkOf(c.privateKeyJwk) }
      : {}),
    scopes: c.scopes,
    allowedDomains: c.allowedDomains,
    ...(c.defaultRole ? { defaultRole: c.defaultRole } : {}),
    ...(c.roleMapping ? { roleMapping: c.roleMapping } : {}),
    trustUnverifiedEmail: c.trustUnverifiedEmail === true,
    enabled: c.enabled,
    source: c.source,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

/** The API shape of a person of an organisation. */
export function toApiMember(m: StoredMember, callerId: string | undefined): OrgMember {
  const u: IdentityUser = m.user;
  return {
    userId: u.id,
    name: u.name,
    ...(u.email ? { email: u.email } : {}),
    role: highestRole(m.roles) ?? 'viewer',
    roles: m.roles,
    createdAt: u.createdAt,
    ...(u.lastSignInAt ? { lastSignInAt: u.lastSignInAt } : {}),
    you: u.id === callerId,
  };
}

/** Where the browser goes when a sign-in step fails: the app, told why in a code and nothing more. */
const failed = (code: string) => `/?signInError=${encodeURIComponent(code)}`;

const noStore = (reply: FastifyReply) =>
  reply.header('cache-control', 'no-store').header('pragma', 'no-cache');

/**
 * The browser steps of signing in, which answer with redirects rather than JSON: start (by email domain or at an
 * organisation's own address) and the provider's answer at the one redirect URI.
 */
export function registerSignIn(app: FastifyInstance, identity: IdentityService): void {
  const start = async (
    req: FastifyRequest,
    reply: FastifyReply,
    org: string | undefined,
  ): Promise<FastifyReply> => {
    const parsed = signInQuery.safeParse({ ...(req.query as object), ...(org ? { org } : {}) });
    if (!parsed.success) throw validationProblem('query', parsed.error);
    const q = parsed.data;
    if (!q.email && !q.org)
      throw new ApiProblem('validation_failed', 'Give an email address or an organisation', {
        errors: [{ field: 'email', message: 'An email address or an organisation is required' }],
      });
    noStore(reply);
    try {
      const { location, attemptCookie } = await identity.startSignIn(q);
      return reply
        .header('set-cookie', identity.attemptCookie(attemptCookie))
        .redirect(location, 303);
    } catch (e) {
      if (e instanceof SignInError) return reply.redirect(failed(e.code), 303);
      throw e;
    }
  };

  app.get(`${API_BASE_PATH}/auth/sign-in`, (req, reply) => start(req, reply, undefined));
  app.get<{ Params: { orgId: string } }>(`${API_BASE_PATH}/orgs/:orgId/sign-in`, (req, reply) =>
    start(req, reply, req.params.orgId),
  );

  app.get(`${API_BASE_PATH}/auth/callback`, async (req, reply) => {
    noStore(reply);
    const raw = req.raw.url ?? '';
    const search = raw.includes('?') ? raw.slice(raw.indexOf('?')) : '';
    // The attempt cookie is spent whatever the outcome.
    const cookies = [identity.clearCookie(identity.cookies.attempt)];
    try {
      const done = await identity.completeSignIn(
        search,
        identity.attemptCookieOf(req.headers.cookie),
      );
      cookies.push(
        identity.sessionCookie(done.sessionCookie, done.session.expiresAt - done.session.createdAt),
      );
      return reply.header('set-cookie', cookies).redirect(done.returnTo, 303);
    } catch (e) {
      if (e instanceof SignInError)
        return reply.header('set-cookie', cookies).redirect(failed(e.code), 303);
      throw e;
    }
  });
}

const connectionIdParam = (id: string | undefined) => {
  if (!isConnectionId(id)) throw notFound('Identity connection', id);
  return id;
};

/** Handlers for the JSON identity routes: the session, signing out, and an organisation's provider connections. */
export function identityHandlers(o: {
  identity: IdentityService;
  tokenAuth: TokenAuth;
  ids: IdGenerator;
  now?: () => Date;
}): Handlers {
  /** What a person changed about who may do what here, on the organisation's control chain. Never a credential. */
  const record = (
    req: ApiRequest,
    kind: string,
    subject: { type: string; id: string },
    detail: Record<string, unknown>,
  ) => req.ctx.krama.control(req.orgId)(kind, actorOf(req.principal, req.orgId), subject, detail);
  const connectionOf = (c: StoredConnection) => ({ type: 'identity_connection', id: c.id });
  const { identity } = o;
  const now = () => (o.now ?? (() => new Date()))().toISOString();

  const credentialFor = async (
    method: StoredConnection['clientAuth'],
    secret: string | undefined,
    jwk: Record<string, unknown> | undefined,
    held?: StoredConnection,
  ): Promise<Pick<StoredConnection, 'clientSecret' | 'privateKeyJwk'>> => {
    if (method === 'client_secret_basic') {
      const s = secret ?? (held?.clientAuth === method ? held.clientSecret : undefined);
      if (!s)
        throw new ApiProblem('validation_failed', 'client_secret_basic needs a clientSecret', {
          errors: [{ field: 'clientSecret', message: 'Required for client_secret_basic' }],
        });
      return { clientSecret: s };
    }
    const k = jwk ?? (held?.clientAuth === method ? held.privateKeyJwk : undefined);
    if (!k)
      throw new ApiProblem('validation_failed', 'private_key_jwt needs a privateKeyJwk', {
        errors: [{ field: 'privateKeyJwk', message: 'Required for private_key_jwt' }],
      });
    try {
      await checkPrivateJwk(k);
    } catch (e) {
      throw new ApiProblem('validation_failed', (e as Error).message, {
        errors: [{ field: 'privateKeyJwk', message: (e as Error).message }],
      });
    }
    return { privateKeyJwk: k };
  };

  /** An issuer Krama would never call (a literal private or metadata address) is refused when it is saved. */
  const callableIssuer = (issuer: string) => {
    const why = identity.issuerRefusal(issuer);
    if (why)
      throw new ApiProblem('validation_failed', 'Krama does not call this issuer', {
        errors: [{ field: 'issuer', message: why }],
      });
  };

  const editable = async (orgId: OrgId, id: string | undefined) => {
    const c = await identity.directory.connections(orgId).get(connectionIdParam(id));
    if (!c) throw notFound('Identity connection', id);
    if (c.source === 'config')
      throw new ApiProblem(
        'conflict',
        'This connection comes from the identity file of the server; change it there',
      );
    return c;
  };

  return {
    getSession: async (req): Promise<AuthSession> => {
      const signInAvailable = await identity.available();
      const authz = req.headers['authorization'];
      if (typeof authz === 'string') {
        return o.tokenAuth.authenticate(authz)
          ? { authenticated: true, method: 'token', signInAvailable }
          : { authenticated: false, signInAvailable };
      }
      const found = await identity.sessionFor(req.headers['cookie'] as string | undefined);
      if (found && (await identity.principalOf(found.session)))
        return {
          authenticated: true,
          method: 'session',
          csrfToken: found.session.csrfToken,
          expiresAt: new Date(found.session.expiresAt).toISOString(),
          signInAvailable,
        };
      return { authenticated: false, signInAvailable };
    },

    signOut: async (req, reply): Promise<SignOutResult> => {
      const found = await identity.sessionFor(req.headers['cookie'] as string | undefined);
      reply.header('set-cookie', identity.clearCookie(identity.cookies.session));
      reply.header('cache-control', 'no-store');
      if (!found) return {};
      if (!identity.csrfMatches(found.session, req.headers[CSRF_HEADER]))
        throw new ApiProblem('forbidden', `Signing out needs the ${CSRF_HEADER} header`);
      const redirectTo = await identity.signOut(found.cookie);
      return redirectTo ? { redirectTo } : {};
    },

    listIdentityConnections: async (req) => ({
      items: (await identity.directory.connections(req.orgId).list()).map(toApiConnection),
    }),

    getIdentityConnection: async (req) => {
      const c = await identity.directory
        .connections(req.orgId)
        .get(connectionIdParam(req.params['id']));
      if (!c) throw notFound('Identity connection', req.params['id']);
      return toApiConnection(c);
    },

    createIdentityConnection: async (req) => {
      const b = req.body as z.output<typeof createConnectionBody>;
      callableIssuer(b.issuer);
      const at = now();
      const c: StoredConnection = {
        id: o.ids.next('idp'),
        orgId: req.orgId,
        name: b.name,
        issuer: b.issuer,
        clientId: b.clientId,
        clientAuth: b.clientAuth,
        ...(await credentialFor(b.clientAuth, b.clientSecret, b.privateKeyJwk)),
        scopes: b.scopes,
        allowedDomains: b.allowedDomains,
        ...(b.defaultRole ? { defaultRole: b.defaultRole } : {}),
        ...(b.roleMapping ? { roleMapping: b.roleMapping } : {}),
        ...(b.trustUnverifiedEmail ? { trustUnverifiedEmail: true } : {}),
        enabled: b.enabled,
        source: 'api',
        createdAt: at,
        updatedAt: at,
      };
      await identity.directory.connections(req.orgId).put(c);
      await record(req, 'identity_connection.created', connectionOf(c), {
        name: c.name,
        issuer: c.issuer,
        enabled: c.enabled,
        ...(c.defaultRole ? { defaultRole: c.defaultRole } : {}),
        ...(c.roleMapping ? { roleMapping: c.roleMapping } : {}),
      });
      return toApiConnection(c);
    },

    updateIdentityConnection: async (req) => {
      const held = await editable(req.orgId, req.params['id']);
      const b = req.body as UpdateIdentityConnection;
      if (b.issuer !== undefined) callableIssuer(b.issuer);
      const clientAuth = b.clientAuth ?? held.clientAuth;
      const next: StoredConnection = {
        ...held,
        ...(b.name !== undefined ? { name: b.name } : {}),
        ...(b.issuer !== undefined ? { issuer: b.issuer } : {}),
        ...(b.clientId !== undefined ? { clientId: b.clientId } : {}),
        ...(b.scopes !== undefined ? { scopes: b.scopes } : {}),
        ...(b.allowedDomains !== undefined ? { allowedDomains: b.allowedDomains } : {}),
        ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
        ...(b.trustUnverifiedEmail !== undefined
          ? { trustUnverifiedEmail: b.trustUnverifiedEmail }
          : {}),
        clientAuth,
        updatedAt: now(),
      };
      delete next.clientSecret;
      delete next.privateKeyJwk;
      Object.assign(
        next,
        await credentialFor(
          clientAuth,
          b.clientSecret,
          b.privateKeyJwk as Record<string, unknown> | undefined,
          held,
        ),
      );
      if (b.defaultRole === null) delete next.defaultRole;
      else if (b.defaultRole) next.defaultRole = b.defaultRole;
      if (b.roleMapping === null) delete next.roleMapping;
      else if (b.roleMapping) next.roleMapping = b.roleMapping;
      await identity.directory.connections(req.orgId).put(next);
      identity.forget(next.id);
      await record(req, 'identity_connection.updated', connectionOf(next), {
        name: next.name,
        issuer: next.issuer,
        enabled: next.enabled,
        // The names of what was sent, so a new client secret shows as changed and its value nowhere.
        changed: Object.keys(b).sort(),
        ...(next.defaultRole ? { defaultRole: next.defaultRole } : {}),
        ...(next.roleMapping ? { roleMapping: next.roleMapping } : {}),
      });
      return toApiConnection(next);
    },

    listMembers: async (req) => ({
      items: (await identity.directory.members(req.orgId)).map((m) =>
        toApiMember(m, req.principal.id),
      ),
    }),

    updateMember: async (req) => {
      const userId = req.params['userId'] ?? '';
      const { role } = req.body as UpdateMember;
      const all = await identity.directory.members(req.orgId);
      const held = all.find((m) => m.user.id === userId);
      if (!held) throw notFound('Person', userId);
      const wasAdmin = held.roles.includes('admin');
      if (wasAdmin && role !== 'admin' && !all.some((m) => m !== held && m.roles.includes('admin')))
        throw new ApiProblem(
          'conflict',
          'This is the last administrator. Make someone else an administrator first',
        );
      await identity.directory.setMembership(userId, req.orgId, [role]);
      await record(
        req,
        'member.role_changed',
        { type: 'user', id: userId },
        { name: held.user.name, from: held.roles, to: [role] },
      );
      return toApiMember({ user: held.user, roles: [role] }, req.principal.id);
    },

    deleteIdentityConnection: async (req) => {
      const held = await editable(req.orgId, req.params['id']);
      await identity.directory.connections(req.orgId).delete(held.id);
      identity.forget(held.id);
      await record(req, 'identity_connection.deleted', connectionOf(held), {
        name: held.name,
        issuer: held.issuer,
      });
      return undefined;
    },
  };
}
