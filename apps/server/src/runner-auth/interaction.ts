import { API_BASE_PATH, isOrgId, type OrgId, type Principal } from '@kramahq/contract';
import { ATTACH_CLIENT_ID, AUTH_PATHS, SCOPE_REGISTER } from '@kramahq/runner-protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IdentityService } from '../identity/service.js';
import type { RunnerAuthority } from './authority.js';
import { PENDING_TTL_MS, RunnerError, type RunnerService } from './service.js';
import {
  PAGE_HEADERS,
  approvalPage,
  cleanLabel,
  messagePage,
  refusedPage,
  signInPage,
} from './views.js';

export interface InteractionDeps {
  authority: RunnerAuthority;
  identity: IdentityService;
  service: RunnerService;
  /** The display name of an organisation. */
  orgName: (orgId: OrgId) => Promise<string>;
  onError?: (e: unknown, where: string) => void;
}

const send = (reply: FastifyReply, status: number, html: string) =>
  reply.code(status).headers(PAGE_HEADERS).send(html);

/**
 * The approval step of attaching a runner (ADR-0038): the library sends the person's browser here after the runner's
 * authorization request (or after they typed a device code). They sign in to Krama as they always do (the OpenID Connect
 * sign-in of M13.0e), see "Attach <machine> to <org>?", and approve or cancel. Approving needs the role the organisation
 * requires (`operator` by default); the approval is recorded as a pending runner that the runner's own registration, with
 * its public key, then completes.
 */
export function registerInteraction(app: FastifyInstance, d: InteractionDeps): void {
  const { authority, identity, service } = d;
  const base = new URL(authority.issuer).pathname.replace(/\/+$/, '');
  const here = (uid: string) => `${base}/oauth/interaction/${encodeURIComponent(uid)}`;

  const parse = (body: unknown): { csrf?: string; decision?: string } => {
    const b = (body ?? {}) as Record<string, unknown>;
    return {
      ...(typeof b['csrf'] === 'string' ? { csrf: b['csrf'] } : {}),
      ...(typeof b['decision'] === 'string' ? { decision: b['decision'] } : {}),
    };
  };

  /** The interaction the browser's cookie names, or why there is none. */
  const load = async (req: FastifyRequest, reply: FastifyReply, uid: string) => {
    try {
      const details = await authority.provider.interactionDetails(req.raw, reply.raw);
      if (details.uid !== uid) return undefined;
      return details;
    } catch {
      return undefined;
    }
  };

  const expired = (reply: FastifyReply) =>
    send(
      reply,
      400,
      messagePage(
        'This request has expired',
        'Go back to your computer and start again. It takes a minute.',
      ),
    );

  /** The organisation this approval is for: the one the request named, if they belong to it; else the one they signed in to. */
  const orgOf = (p: Principal, sessionOrg: OrgId, asked: unknown): OrgId | undefined => {
    if (typeof asked === 'string' && asked) {
      if (!isOrgId(asked)) return undefined;
      return p.memberships.some((m) => m.orgId === asked) ? asked : undefined;
    }
    return sessionOrg;
  };

  const context = async (req: FastifyRequest, reply: FastifyReply, uid: string) => {
    const details = await load(req, reply, uid);
    if (!details) return { fail: expired(reply) } as const;
    const params = details.params as Record<string, unknown>;
    if (params['client_id'] !== ATTACH_CLIENT_ID) return { fail: expired(reply) } as const;
    const machineName = cleanLabel(params['machine_name']);
    const os = cleanLabel(params['os'], 16);
    const via = String(details.returnTo).includes(AUTH_PATHS.deviceVerification)
      ? ('device' as const)
      : ('browser' as const);
    const found = await identity.sessionFor(req.headers.cookie);
    if (!found) {
      const asked = typeof params['krama_org'] === 'string' ? params['krama_org'] : undefined;
      if (asked && isOrgId(asked))
        return {
          fail: reply
            .code(303)
            .header('cache-control', 'no-store')
            .header(
              'location',
              `${base}${API_BASE_PATH}/orgs/${asked}/sign-in?returnTo=${encodeURIComponent(here(uid))}`,
            )
            .send(),
        } as const;
      return {
        fail: send(
          reply,
          200,
          signInPage({
            action: `${base}${API_BASE_PATH}/auth/sign-in`,
            machineName,
            returnTo: here(uid),
          }),
        ),
      } as const;
    }
    const principal = await identity.principalOf(found.session);
    if (!principal) return { fail: expired(reply) } as const;
    const orgId = orgOf(principal, found.session.orgId, params['krama_org']);
    if (!orgId)
      return {
        fail: send(
          reply,
          403,
          messagePage(
            'You do not belong to that organisation',
            'The computer asked to be attached to an organisation your account is not a member of.',
          ),
        ),
      } as const;
    return {
      details,
      params,
      machineName,
      os,
      via,
      principal,
      orgId,
      session: found.session,
    } as const;
  };

  app.get<{ Params: { uid: string } }>('/oauth/interaction/:uid', async (req, reply) => {
    const c = await context(req, reply, req.params.uid);
    if ('fail' in c) return c.fail;
    const { allowed, required, held } = await service.mayAttach(c.principal, c.orgId);
    const orgName = await d.orgName(c.orgId);
    const action = here(req.params.uid);
    if (!allowed)
      return send(
        reply,
        403,
        refusedPage({
          orgName,
          machineName: c.machineName,
          required,
          held,
          action,
          csrf: c.session.csrfToken,
        }),
      );
    return send(
      reply,
      200,
      approvalPage({
        machineName: c.machineName,
        orgName,
        orgId: c.orgId,
        person: c.principal.name,
        email: c.principal.email,
        role: held ?? 'none',
        via: c.via,
        os: c.os || undefined,
        keyThumbprint:
          typeof c.params['dpop_jkt'] === 'string' ? (c.params['dpop_jkt'] as string) : undefined,
        scopes: SCOPE_REGISTER,
        clientId: ATTACH_CLIENT_ID,
        csrf: c.session.csrfToken,
        action,
        validMinutes: PENDING_TTL_MS / 60_000,
      }),
    );
  });

  app.post<{ Params: { uid: string } }>('/oauth/interaction/:uid', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== new URL(authority.issuer).origin)
      return send(reply, 403, messagePage('Not allowed', 'This request comes from another site.'));
    const c = await context(req, reply, req.params.uid);
    if ('fail' in c) return c.fail;
    const form = parse(req.body);
    if (!identity.csrfMatches(c.session, form.csrf))
      return send(
        reply,
        403,
        messagePage(
          'Not allowed',
          'This page is out of date. Go back to your computer and start again.',
        ),
      );
    const finish = async (result: Record<string, unknown>) => {
      reply.hijack();
      try {
        await authority.provider.interactionFinished(req.raw, reply.raw, result, {
          mergeWithLastSubmission: false,
        });
      } catch (e) {
        // The request lapsed between the page and the answer: say so, never leave the browser waiting.
        d.onError?.(e, 'runner-auth');
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(400, PAGE_HEADERS);
          reply.raw.end(
            messagePage('This request has expired', 'Go back to your computer and start again.'),
          );
        }
      }
    };
    if (form.decision !== 'approve')
      return finish({ error: 'access_denied', error_description: 'The person did not approve' });

    const provider = authority.provider;
    const grant = new provider.Grant({ accountId: c.principal.id, clientId: ATTACH_CLIENT_ID });
    // The request's scope is named once as an OpenID scope and once for the resource it is for (the library asks for both).
    grant.addOIDCScope(SCOPE_REGISTER);
    grant.addResourceScope(authority.registerUrl, SCOPE_REGISTER);
    const grantId = await grant.save();
    try {
      await service.approveAttach({
        orgId: c.orgId,
        owner: c.principal,
        grantId,
        machineName: c.machineName || 'Unnamed computer',
        os: c.os || undefined,
        via: c.via,
      });
    } catch (e) {
      await provider.Grant.find(grantId).then((g) => g?.destroy());
      if (e instanceof RunnerError && e.code === 'forbidden')
        return finish({
          error: 'access_denied',
          error_description: 'Your role does not allow this',
        });
      throw e;
    }
    return finish({
      login: { accountId: c.principal.id, remember: false },
      consent: { grantId },
    });
  });
}
