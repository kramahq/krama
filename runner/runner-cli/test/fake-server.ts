import type { RegistrationResponse } from '@kramahq/runner-protocol';

export const ISSUER = 'https://krama.example';
const META = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth/authorize`,
  token_endpoint: `${ISSUER}/oauth/token`,
  device_authorization_endpoint: `${ISSUER}/oauth/device/auth`,
  registration_endpoint: `${ISSUER}/oauth/register`,
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

/** A Krama authorization server in a `fetch`: metadata, token (code and device), registration. */
export function fakeAuthServer(opts: { devicePolls?: number; rejectEnrolment?: boolean } = {}) {
  const seen: { url: string; auth?: string | null; body?: string }[] = [];
  let polls = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const headers = new Headers(init?.headers);
    seen.push({ url, auth: headers.get('authorization'), ...(body ? { body } : {}) });
    if (url.includes('.well-known')) return json(META);
    if (url === META.device_authorization_endpoint)
      return json({
        device_code: 'dev-code',
        user_code: 'ABCD-EFGH',
        verification_uri: `${ISSUER}/device`,
        expires_in: 600,
        interval: 1,
      });
    if (url === META.token_endpoint) {
      const p = new URLSearchParams(body);
      if (
        p.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code' &&
        polls++ < (opts.devicePolls ?? 1)
      )
        return json({ error: 'authorization_pending' }, 400);
      return json({ access_token: 'registration-token', token_type: 'DPoP', expires_in: 60 });
    }
    if (url === META.registration_endpoint) {
      if (opts.rejectEnrolment)
        return json({ error: 'invalid_token', error_description: 'used' }, 401);
      const req = JSON.parse(body ?? '{}') as {
        client_name: string;
        jwks: RegistrationResponse['jwks'];
        token_endpoint_auth_signing_alg: 'EdDSA';
      };
      const reg: RegistrationResponse = {
        client_id: 'rnr_test_box',
        client_id_issued_at: 1,
        client_name: req.client_name,
        token_endpoint_auth_method: 'private_key_jwt',
        token_endpoint_auth_signing_alg: req.token_endpoint_auth_signing_alg,
        grant_types: ['client_credentials'],
        scope: 'runner:connect',
        dpop_bound_access_tokens: true,
        jwks: req.jwks,
        krama_org_id: 'org_acme',
        krama_resource: `${ISSUER}/api/v1/runners/connect`,
        krama_kind: 'client',
      };
      return json(reg, 201);
    }
    return json({ error: 'not_found' }, 404);
  };
  return { fetch: fetchFn, seen };
}
