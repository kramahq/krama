---
'@kramahq/server': minor
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/runner-hub': minor
'@kramahq/sdk': minor
---

Krama is now the OAuth authorization server for its runners (ADR-0038), built on `oidc-provider`: RFC 8414 metadata and a JWKS with rotating signing keys (encrypted at rest under the identity key), authorization code with PKCE (S256 only) and loopback redirects (RFC 8252), the device grant (RFC 8628), `client_credentials` with `private_key_jwt`, revocation, and registration of a runner's own key (RFC 7591) only with an approved attach or a one-time enrolment token. Access tokens are 15-minute JWTs (RFC 9068) for the runner connect endpoint, bound to the runner's key with DPoP (RFC 9449; proofs checked for method, address, age, replay and token hash). `RunnerAuth.verifyRunnerAccess(request)` is what the connect endpoint calls. An approval page asks the signed-in person "Attach this computer to this organisation?" (role `operator` or higher by default, set per organisation). Runners are principals of an organisation, owned by the person who attached them, stored under row-level security (migration 0006); the API lists them (`/runners`: administrators see all, anyone else their own), revokes them (the live link is closed through `RunnerHub.revoke`) and manages the organisation's runner settings and single-use, hour-long enrolment tokens (off by default). Attach, enrolment, token failures, key rotation and revocation are on the organisation's audit chain.
