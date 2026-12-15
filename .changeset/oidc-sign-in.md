---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/server': minor
'@kramahq/sdk': minor
'kramahq': minor
---

Sign-in with an organisation's own identity provider (ADR-0038) and the six roles per organisation (ADR-0014). `orgRole` is the ladder `viewer`, `requester`, `approver`, `author`, `operator`, `admin`, and memberships hold it; the server ranks route requirements against the contract's ladder. The server is an OpenID Connect relying party for any standard provider by configuration (Discovery, authorization code with PKCE, `state`, `nonce`, the `iss` response parameter, ID tokens checked against the provider's JWKS, one exact redirect URI, RP-initiated logout), built on `openid-client` and `jose`. A browser gets only an `HttpOnly`, `Secure`, `SameSite=Lax` session cookie; tokens stay on the server, and requests that change something with the cookie need the session's CSRF token. Each organisation connects providers (issuer, client, `client_secret_basic` or `private_key_jwt`, scopes, allowed email domains, a default role for just-in-time membership, optional claim to role mapping) through the admin API or a self-hosted `identity.json`; people pick an organisation per request with `X-Krama-Org`. The engine has an `IdentityDirectory` port with a contract suite; the server keeps it in memory for now. The static local token works as before.
